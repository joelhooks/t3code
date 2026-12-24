import { UsageReadError } from "@t3tools/contracts/usage";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

type Methods<M> = {
  readonly [K in keyof M]: (input: never) => Effect.Effect<unknown, UsageReadError>;
};

type PeerMessage =
  | {
      readonly type: "call";
      readonly id: number;
      readonly method: string;
      readonly input: unknown;
    }
  | { readonly type: "value"; readonly id: number; readonly value: unknown }
  | {
      readonly type: "error";
      readonly id: number;
      readonly reason: UsageReadError["reason"];
      readonly detail: string;
      /** For the log on this side, when the other side failed in a way it does not report. */
      readonly unexpected?: string;
    };

/**
 * One end of the channel between the server and its usage scan process. Each side calls the
 * other's methods; inputs and results are copied by the structured clone of Node's IPC.
 */
export function makeScanPeer<Remote extends Methods<Remote>, Local extends Methods<Local>>(input: {
  readonly post: (message: PeerMessage) => void;
  readonly local: Local;
  readonly run: (effect: Effect.Effect<void>) => void;
}) {
  const { post, local, run } = input;
  const waiting = new Map<number, (reply: Effect.Effect<unknown, UsageReadError>) => void>();
  let nextId = 0;

  const call = (method: string, argument: unknown) =>
    Effect.callback<unknown, UsageReadError>((resume) => {
      const id = nextId++;
      waiting.set(id, resume);
      post({ type: "call", id, method, input: argument });
      return Effect.sync(() => waiting.delete(id));
    });

  const answer = (id: number, method: string, argument: unknown) =>
    Effect.suspend(() => local[method as keyof Local](argument as never)).pipe(
      Effect.flatMap((value) => Effect.sync(() => post({ type: "value", id, value }))),
      Effect.catchCause((cause) => {
        const error = Option.getOrUndefined(Cause.findErrorOption(cause));
        return Effect.sync(() =>
          post({
            type: "error",
            id,
            reason: error?.reason ?? "scanFailed",
            detail: error?.detail ?? "Usage could not be read.",
            ...(error === undefined ? { unexpected: Cause.pretty(cause) } : {}),
          }),
        );
      }),
    );

  return {
    remote: new Proxy({} as Remote, {
      get: (_target, method) => (argument: unknown) => call(String(method), argument),
    }),
    receive: (message: PeerMessage) => {
      if (message.type === "call") {
        run(answer(message.id, message.method, message.input));
        return;
      }
      if (message.type === "error" && message.unexpected !== undefined) {
        run(Effect.logWarning("A usage scan call failed", { cause: message.unexpected }));
      }
      const resume = waiting.get(message.id);
      waiting.delete(message.id);
      resume?.(
        message.type === "value"
          ? Effect.succeed(message.value)
          : Effect.fail(new UsageReadError({ reason: message.reason, detail: message.detail })),
      );
    },
    /** The other side is gone: nothing still waiting will be answered. */
    fail: (error: UsageReadError) => {
      const resumes = [...waiting.values()];
      waiting.clear();
      for (const resume of resumes) resume(Effect.fail(error));
    },
  };
}
