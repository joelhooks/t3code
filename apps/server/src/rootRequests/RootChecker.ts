// Speaks to rat-sudo, the root-owned checker on this machine, over its local socket.
// T3 Code is only its messenger: the checker writes each request, decides and runs it.
// The wire format is PROTOCOL.md in the rat-sudo repository.
import * as NodeNet from "node:net";

import type { RootCheckerIdentity, RootCommand } from "@t3tools/contracts/rootRequest";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

const SOCKET_PATH = "/run/rat-sudo/sock";
const MAX_MESSAGE_BYTES = 70_000;
/** Everything but a person's answer and the command itself comes back at once. */
const ANSWER_WAIT = "20 seconds";

/** The connection failed, closed early, or said something PROTOCOL.md doesn't have. */
export class RootCheckerConnectionError extends Schema.TaggedError<RootCheckerConnectionError>()(
  "RootCheckerConnectionError",
  { detail: Schema.String },
) {
  override get message(): string {
    return `The root checker ${this.detail}.`;
  }
}

export interface RootRefusal {
  readonly type: "refused";
  readonly code: string;
  readonly why: string;
}
export interface RootDone {
  readonly type: "done";
  /** Null when a signal ended the command. */
  readonly exitCode: number | null;
  readonly signal: number | null;
  readonly timedOut: boolean;
  /** Bytes missing at the start of `output`. */
  readonly cutBytes: number;
  readonly output: string;
}

export interface RootAsk {
  /** The bytes to sign, exactly as the checker wrote them. */
  readonly request: Uint8Array;
  readonly sign: (signature: Uint8Array) => Effect.Effect<void>;
  readonly decline: Effect.Effect<void>;
  /** How it ended, once the checker says so. Fails when the connection is lost first. */
  readonly outcome: Effect.Effect<RootDone | RootRefusal, RootCheckerConnectionError>;
}

export class RootChecker extends Context.Service<
  RootChecker,
  {
    readonly isInstalled: Effect.Effect<boolean>;
    readonly identity: Effect.Effect<RootCheckerIdentity, RootCheckerConnectionError>;
    /** The request is dead once the scope closes, unless it was signed before. */
    readonly ask: (
      command: RootCommand & { readonly thread: string },
    ) => Effect.Effect<RootAsk | RootRefusal, RootCheckerConnectionError, Scope.Scope>;
  }
>()("t3/rootRequests/RootChecker") {}

type Field = readonly [name: string, value: string | Uint8Array];
type Message = ReadonlyArray<readonly [name: string, value: Buffer]>;

export const encodeMessage = (fields: ReadonlyArray<Field>): Buffer => {
  const body = Buffer.concat(
    fields.flatMap(([name, value]) => {
      const bytes = typeof value === "string" ? Buffer.from(value) : value;
      return [Buffer.from(`${name} ${bytes.length}\n`), bytes, Buffer.from("\n")];
    }),
  );
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
};

/** Null for anything but whole, well-formed fields. */
export const decodeFields = (body: Buffer): Message | null => {
  const fields: Array<readonly [string, Buffer]> = [];
  let at = 0;
  while (at < body.length) {
    const lineEnd = body.indexOf(10, at);
    if (lineEnd === -1) return null;
    const match = /^([a-z-]+) (0|[1-9]\d{0,5})$/.exec(body.toString("latin1", at, lineEnd));
    if (match === null) return null;
    const end = lineEnd + 1 + Number(match[2]);
    if (body[end] !== 10) return null;
    fields.push([match[1]!, body.subarray(lineEnd + 1, end)]);
    at = end + 1;
  }
  return fields;
};

const malformed = new RootCheckerConnectionError({ detail: "sent something unreadable" });
const closed = new RootCheckerConnectionError({ detail: "closed the connection" });

/** The values of a message that has exactly these fields in this order. */
const read = Effect.fnUntraced(function* <const Names extends ReadonlyArray<string>>(
  message: Message,
  names: Names,
) {
  if (message.length !== names.length || message.some(([name], index) => name !== names[index]))
    return yield* malformed;
  return Object.fromEntries(message) as { readonly [Name in Names[number]]: Buffer };
});

const optionalInt = (value: Buffer) => {
  const text = value.toString();
  if (text === "") return Effect.succeed(null);
  return /^\d{1,9}$/.test(text) ? Effect.succeed(Number(text)) : Effect.fail(malformed);
};

const typeOf = (message: Message) => (message[0]?.[0] === "type" ? message[0][1].toString() : "");

const readRefusal = (message: Message) =>
  read(message, ["type", "code", "why"]).pipe(
    Effect.map((fields): RootRefusal => ({
      type: "refused",
      code: fields.code.toString(),
      why: fields.why.toString(),
    })),
  );

const readDone = Effect.fnUntraced(function* (message: Message) {
  const fields = yield* read(message, ["type", "exit", "signal", "timed-out", "cut", "output"]);
  const exitCode = yield* optionalInt(fields.exit);
  const signal = yield* optionalInt(fields.signal);
  const cutBytes = yield* optionalInt(fields.cut);
  const timedOut = fields["timed-out"].toString();
  // One of the two says how it ended. Without either, success must not be assumed.
  if (cutBytes === null || (exitCode === null) === (signal === null)) return yield* malformed;
  if (timedOut !== "yes" && timedOut !== "no") return yield* malformed;
  return {
    type: "done",
    exitCode,
    signal,
    timedOut: timedOut === "yes",
    cutBytes,
    output: fields.output.toString("utf8"),
  } satisfies RootDone;
});

/** One connection: `send` writes a message, `receive` waits for the next one. */
const connect = Effect.fnUntraced(function* (path: string) {
  const messages = yield* Queue.unbounded<Message, RootCheckerConnectionError>();
  let pending = Buffer.alloc(0);
  const fail = (error: RootCheckerConnectionError) =>
    Queue.failCauseUnsafe(messages, Cause.fail(error));
  const socket = yield* Effect.acquireRelease(
    Effect.sync(() => NodeNet.createConnection(path)),
    (socket) => Effect.sync(() => socket.destroy()),
  );
  socket.on("error", (error: NodeJS.ErrnoException) =>
    fail(new RootCheckerConnectionError({ detail: `could not be reached (${error.code})` })),
  );
  socket.on("close", () => fail(closed));
  socket.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 4) {
      const length = pending.readUInt32BE(0);
      if (length > MAX_MESSAGE_BYTES) {
        fail(malformed);
        socket.destroy();
        return;
      }
      if (pending.length < 4 + length) return;
      const message = decodeFields(pending.subarray(4, 4 + length));
      pending = pending.subarray(4 + length);
      if (message === null) {
        fail(malformed);
        socket.destroy();
        return;
      }
      Queue.offerUnsafe(messages, message);
    }
  });
  return {
    send: (fields: ReadonlyArray<Field>) =>
      Effect.sync(() => {
        socket.write(encodeMessage(fields));
      }),
    receive: Queue.take(messages),
  };
});

const answeredSoon = Effect.timeoutOrElse({
  duration: ANSWER_WAIT,
  orElse: () => Effect.fail(new RootCheckerConnectionError({ detail: "did not answer" })),
});

export const make = Effect.fn("RootChecker.make")(function* (path: string) {
  const fileSystem = yield* FileSystem.FileSystem;

  const identity: RootChecker["Service"]["identity"] = Effect.gen(function* () {
    const connection = yield* connect(path);
    yield* connection.send([["type", "who"]]);
    const message = yield* connection.receive;
    if (typeOf(message) !== "identity") return yield* malformed;
    const fields = yield* read(message, ["type", "machine-id", "machine", "fingerprint"]);
    return {
      machineId: fields["machine-id"].toString(),
      machine: fields.machine.toString(),
      fingerprint: fields.fingerprint.toString(),
    };
  }).pipe(Effect.scoped, answeredSoon, Effect.withSpan("RootChecker.identity"));

  const ask: RootChecker["Service"]["ask"] = Effect.fn("RootChecker.ask")(function* (command) {
    const connection = yield* connect(path);
    yield* connection.send([
      ["type", "ask"],
      ["program", command.program],
      ...command.args.map((arg) => ["arg", arg] as const),
      ["thread", command.thread],
      ["reason", command.reason],
    ]);
    const message = yield* connection.receive.pipe(answeredSoon);
    if (typeOf(message) === "refused") return yield* readRefusal(message);
    if (typeOf(message) !== "request") return yield* malformed;
    const { request } = yield* read(message, ["type", "request"]);
    return {
      request: new Uint8Array(request),
      sign: (signature) =>
        connection.send([
          ["type", "signature"],
          ["signature", signature],
        ]),
      decline: connection.send([["type", "declined"]]),
      outcome: connection.receive.pipe(
        Effect.flatMap(
          (answer): Effect.Effect<RootDone | RootRefusal, RootCheckerConnectionError> =>
            typeOf(answer) === "refused"
              ? readRefusal(answer)
              : typeOf(answer) === "done"
                ? readDone(answer)
                : Effect.fail(malformed),
        ),
      ),
    } satisfies RootAsk;
  });

  return RootChecker.of({
    isInstalled: fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false)),
    identity,
    ask,
  });
});

/** Another path only moves where T3 Code asks, never who decides, so tests may set it. */
const socketPath = Config.String("T3CODE_ROOT_CHECKER_SOCKET").pipe(
  Config.withDefault(SOCKET_PATH),
);

export const layer = Layer.effect(RootChecker, Effect.flatMap(Effect.orDie(socketPath), make));
