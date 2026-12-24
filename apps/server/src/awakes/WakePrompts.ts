import type { MessageId, RunAttemptId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import type { ProjectionRuntimeRecoveryState } from "../orchestration-v2/ProjectionStore.ts";
import * as AwakesStore from "./AwakesStore.ts";
import { holdPoint, killPoint } from "./faultInjection.ts";
import { isAwakesEnabled } from "./gate.ts";
import { isPromptRefused } from "./promptRefusal.ts";
import { isWakeMessageId } from "./wakeMessage.ts";

/** The start of one wake's turn, as the run execution service has it. */
interface WakeTurn {
  readonly message: { readonly messageId: MessageId };
  readonly attemptId: RunAttemptId;
  readonly run: { readonly id: RunId; readonly threadId: ThreadId };
  readonly providerThread: Pick<OrchestrationV2ProviderThread, "id">;
  readonly session: Pick<
    ProviderAdapter.ProviderAdapterSessionRuntime,
    "driver" | "reportsPromptHandover"
  >;
}

/** What startup recovery should make of a thread's wakes that the last server was starting. */
interface CutWakes {
  /** The thread as those wakes leave it: no turn that only says a prompt was about to go. */
  readonly projection: ProjectionRuntimeRecoveryState;
  /** Attempts whose recorded turn does not show that the agent has the prompt. */
  readonly unproven: ReadonlySet<RunAttemptId>;
  /** Attempts the agent took, whether or not their turn was recorded in time. */
  readonly taken: ReadonlyArray<{ readonly runAttemptId: RunAttemptId }>;
  /** Runs whose prompt was on its way, so neither sending it again nor dropping it is safe. */
  readonly unconfirmed: ReadonlySet<RunId>;
  /** The turns taken out of the projection, which still have to end. */
  readonly turns: ReadonlyArray<OrchestrationV2ProviderTurn & { readonly runId: RunId }>;
}

/**
 * Follows each wake's prompt to the agent, on record from before its turn starts. A provider turn
 * alone does not show that the agent has the prompt: most adapters announce one first.
 *
 * A wake without a record was started by a server from before there were any. Its provider turn then
 * counts as it did on that server, or the first start after an update would send old wakes again.
 */
export class WakePrompts extends Context.Service<
  WakePrompts,
  {
    /** Hooks for a turn's start. A message no watch sent gets none, and starts as it always did. */
    readonly follow: (turn: WakeTurn) => {
      readonly hooks: Pick<
        ProviderAdapter.ProviderAdapterTurnInput,
        "onPromptOffer" | "promptHandover" | "onPromptRefused"
      >;
      readonly track: <A, E, R>(
        start: Effect.Effect<A, E, R>,
      ) => Effect.Effect<A, E | ProviderAdapter.ProviderAdapterTurnStartError, R>;
    };
    /** Every attempt's note. */
    readonly read: (
      messageId: MessageId,
    ) => Effect.Effect<ReadonlyArray<AwakesStore.WakePrompt>, AwakesStore.AwakesStoreError>;
    /**
     * For an attempt the thread lost, whose id its next run can get. The note of an attempt still on
     * record must stay: it is all that says whether that attempt's prompt landed.
     */
    readonly forget: (
      prompt: AwakesStore.WakePrompt,
    ) => Effect.Effect<void, AwakesStore.AwakesStoreError>;
    readonly prune: (
      before: number,
      owed: ReadonlySet<string>,
    ) => Effect.Effect<void, AwakesStore.AwakesStoreError>;
    readonly cutWakes: (stored: ProjectionRuntimeRecoveryState) => Effect.Effect<CutWakes>;
    /** Threads whose agent just showed that it has a wake's prompt. */
    readonly takenIn: Stream.Stream<ThreadId>;
  }
>()("t3/awakes/WakePrompts") {}

const make = Effect.gen(function* () {
  const store = yield* AwakesStore.AwakesStore;
  const takenIn = yield* PubSub.sliding<ThreadId>(256);
  /** Taken prompts the file could not note, which this server still knows of. */
  const unsaved = new Map<string, AwakesStore.WakePrompt>();
  const keyOf = ({
    messageId,
    attemptId,
  }: Pick<AwakesStore.WakePrompt, "messageId" | "attemptId">) => `${messageId} ${attemptId}`;

  const follow: WakePrompts["Service"]["follow"] = (turn) => {
    const { messageId } = turn.message;
    if (!isWakeMessageId(messageId)) return { hooks: {}, track: (start) => start };
    let state: AwakesStore.WakePrompt["state"] = "unsent";
    const save = Effect.fnUntraced(function* (next: typeof state) {
      const at = yield* Clock.currentTimeMillis;
      const prompt = { messageId, attemptId: turn.attemptId, state: next, at };
      yield* store.savePrompt(prompt).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            if (next === "taken") unsaved.set(keyOf(prompt), prompt);
          }),
        ),
      );
    });
    // Sent without this on record, a restart could send it twice; refused, it is tried again.
    const saveFirst = (next: typeof state) =>
      save(next).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: turn.session.driver,
              threadId: turn.run.threadId,
              providerThreadId: turn.providerThread.id,
              runId: turn.run.id,
              refusedBeforePrompt: true,
              cause,
            }),
        ),
        Effect.tap(() =>
          Effect.sync(() => {
            state = next;
          }),
        ),
      );
    const sending = Effect.andThen(holdPoint("before_prompt_leaves"), saveFirst("sending"));
    // Adapters report every sign, down to each chunk of a reply.
    const taken = Effect.suspend(() => {
      if (state !== "sending") return Effect.void;
      state = "taken";
      return holdPoint("before_prompt_recorded").pipe(
        Effect.andThen(save("taken")),
        Effect.catch((cause) =>
          Effect.logWarning("Could not note that a wake reached the agent", { messageId, cause }),
        ),
        Effect.andThen(PubSub.publish(takenIn, turn.run.threadId)),
        Effect.asVoid,
      );
    });
    // If this cannot be saved, the prompt still reads as on its way, and waits for a person. Set
    // first, since a start that then succeeds must not count as taken.
    const refused = Effect.suspend(() => {
      if (state !== "sending") return Effect.void;
      state = "unsent";
      return save("unsent").pipe(Effect.ignore({ log: "Warn" }));
    });
    const reports = turn.session.reportsPromptHandover === true;
    return {
      hooks: {
        onPromptRefused: refused,
        ...(reports ? { promptHandover: { sending, taken } } : { onPromptOffer: sending }),
      },
      track: (start) =>
        killPoint("after_send_before_provider_prompt").pipe(
          Effect.andThen(
            Effect.sync(() => unsaved.delete(keyOf({ messageId, attemptId: turn.attemptId }))),
          ),
          Effect.andThen(saveFirst("unsent")),
          Effect.andThen(
            start.pipe(
              Effect.tapError((error) => (isPromptRefused(error) ? refused : Effect.void)),
            ),
          ),
          Effect.tap(() => (reports ? Effect.void : taken)),
        ),
    };
  };

  const read: WakePrompts["Service"]["read"] = Effect.fn("WakePrompts.read")(function* (messageId) {
    const saved = yield* store.loadPrompts([messageId]);
    return saved.map((prompt) => unsaved.get(keyOf(prompt)) ?? prompt);
  });

  const cutWakes: WakePrompts["Service"]["cutWakes"] = Effect.fn("WakePrompts.cutWakes")(
    function* (stored) {
      const { thread } = stored;
      const wakes = stored.runs.filter(
        (run) =>
          (run.status === "starting" || run.status === "running") &&
          isWakeMessageId(run.userMessageId),
      );
      const kept = isAwakesEnabled() && thread.archivedAt === null && thread.deletedAt === null;
      const prompts =
        !kept || wakes.length === 0
          ? []
          : yield* store.loadPrompts(wakes.map((run) => run.userMessageId)).pipe(
              // A file that cannot be read holds no watch to wait for either.
              Effect.catch((cause) =>
                Effect.logWarning("Could not read how far wakes had got", { cause }).pipe(
                  Effect.as([]),
                ),
              ),
            );
      const attempts = new Map(
        wakes.flatMap((run) => {
          const prompt = prompts.find(
            ({ messageId, attemptId }) =>
              messageId === run.userMessageId && attemptId === run.activeAttemptId,
          );
          return prompt === undefined || run.activeAttemptId === null
            ? []
            : [[run.activeAttemptId, { runId: run.id, state: prompt.state }] as const];
        }),
      );
      const attemptOf = (id: RunAttemptId | null) => (id === null ? undefined : attempts.get(id));
      const isUnproven = (id: RunAttemptId | null) => {
        const attempt = attemptOf(id);
        return attempt !== undefined && attempt.state !== "taken";
      };
      return {
        projection: {
          ...stored,
          // A power cut can lose the run's start and keep this note, and the agent still has it.
          runs: stored.runs.map((run) =>
            attemptOf(run.activeAttemptId)?.state === "taken" && run.startedAt === null
              ? { ...run, status: "running" as const, startedAt: run.requestedAt }
              : run,
          ),
          providerTurns: stored.providerTurns.filter((turn) => !isUnproven(turn.runAttemptId)),
        },
        unproven: new Set([...attempts.keys()].filter(isUnproven)),
        taken: [...attempts].flatMap(([runAttemptId, { state }]) =>
          state === "taken" ? [{ runAttemptId }] : [],
        ),
        unconfirmed: new Set(
          [...attempts.values()].flatMap(({ runId, state }) =>
            state === "sending" ? [runId] : [],
          ),
        ),
        turns: stored.providerTurns.flatMap((turn) => {
          const attempt = attemptOf(turn.runAttemptId);
          if (attempt === undefined || attempt.state === "taken") return [];
          return [
            {
              ...turn,
              runId: attempt.runId,
              status: "cancelled" as const,
              ...(attempt.state === "unsent" ? { promptDropped: true as const } : {}),
            },
          ];
        }),
      };
    },
  );

  return WakePrompts.of({
    follow,
    read,
    forget: Effect.fn("WakePrompts.forget")(function* (prompt) {
      unsaved.delete(keyOf(prompt));
      yield* store.removePrompt(prompt);
    }),
    prune: store.prunePrompts,
    cutWakes,
    takenIn: Stream.fromPubSub(takenIn),
  });
});

/** What the service answers, or that no wake was cut where recovery runs without watches. */
export const cutWakes = (
  wakePrompts: Option.Option<WakePrompts["Service"]>,
  stored: ProjectionRuntimeRecoveryState,
): Effect.Effect<CutWakes> =>
  Option.match(wakePrompts, {
    onNone: () =>
      Effect.succeed({
        projection: stored,
        unproven: new Set(),
        taken: [],
        unconfirmed: new Set(),
        turns: [],
      }),
    onSome: (service) => service.cutWakes(stored),
  });

/** Without its store, so a test can keep it in memory. */
export const layerWithoutStore = Layer.effect(WakePrompts, make);

export const layer = layerWithoutStore.pipe(Layer.provide(AwakesStore.layer));
