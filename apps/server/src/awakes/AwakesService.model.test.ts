import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { EventId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2QueueHoldReason } from "@t3tools/contracts/forkOrchestration";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  holdMayEndItself,
  inheritedHold,
  stopHoldsWakes,
  wakeLeavesQueue,
} from "../orchestration-v2/QueueHold.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as AwakesService from "./AwakesService.ts";
import * as AwakesStore from "./AwakesStore.ts";
import * as WakeAlerts from "./WakeAlerts.ts";
import { CHECK_STARTED } from "./checkRunner.ts";
import { WAKE_SET_ASIDE_TITLE } from "./wakeMessage.ts";
import * as WakePrompts from "./WakePrompts.ts";
import type { StoredWatch } from "./watchState.ts";

const previousAwakesEnabled = process.env.T3CODE_AWAKES_ENABLED;
beforeEach(() => {
  process.env.T3CODE_AWAKES_ENABLED = "1";
});
afterEach(() => {
  if (previousAwakesEnabled === undefined) delete process.env.T3CODE_AWAKES_ENABLED;
  else process.env.T3CODE_AWAKES_ENABLED = previousAwakesEnabled;
});

const threadId = ThreadId.make("thread:model");
const START = Date.parse("2026-06-01T12:00:00.000Z");
const MINUTE = 60_000;

interface ModelRun {
  readonly id: string;
  readonly userMessageId: string;
  readonly activeAttemptId: string;
  readonly requestedAt: DateTime.Utc;
  status: "queued" | "starting" | "running" | "completed" | "failed" | "interrupted" | "cancelled";
  queueHeld: boolean;
  queueHoldReason?: OrchestrationV2QueueHoldReason;
  startedAt: DateTime.Utc | null;
  completedAt: DateTime.Utc | null;
  taken: boolean;
  stopped: boolean;
  setAside: boolean;
  resends: number;
}

const isWake = (run: ModelRun) => run.userMessageId.startsWith("message:awakes:");
const isLive = ({ status }: ModelRun) => status === "starting" || status === "running";

/** The thread's rules, without its storage: what it accepts, queues, holds, starts and recovers. */
const makeThread = Effect.gen(function* () {
  const events = yield* PubSub.unbounded<unknown>();
  const runs: Array<ModelRun> = [];
  const runOfMessage = new Map<string, string>();
  const receipts = new Map<string, "accepted" | "rejected">();
  /** How often the provider took each wake's prompt. */
  const prompts = new Map<string, number>();
  const problems: Array<string> = [];
  const thread: { wakeStop?: { stoppedAt: string; resumedAt?: string } } = {};
  const provider = { mode: "take" as "take" | "fail" | "hang" };
  const refuse = { next: "none" as "none" | "recorded" | "thrown" };
  let spokeAt: DateTime.Utc | null = null;
  let lastWakeEndedAt = Number.NEGATIVE_INFINITY;
  const askedFor = new Set<string>();

  const signal = PubSub.publish(events, {
    id: EventId.make("model"),
    type: "run.updated",
    threadId,
  });
  const start = (run: ModelRun, now: DateTime.Utc) => {
    const at = DateTime.toEpochMillis(now);
    run.status = "starting";
    if (provider.mode === "hang") return;
    if (provider.mode === "fail") {
      run.status = "failed";
      run.completedAt = now;
      for (const queued of runs) {
        if (queued.status !== "queued" || queued.queueHeld) continue;
        queued.queueHeld = true;
        queued.queueHoldReason = "provider_failure";
      }
      return;
    }
    run.status = "running";
    run.startedAt = now;
    run.taken = true;
    if (!isWake(run)) return;
    prompts.set(run.userMessageId, (prompts.get(run.userMessageId) ?? 0) + 1);
    // A person who runs a wake does not wait for the gap.
    if (at - lastWakeEndedAt < MINUTE && !askedFor.has(run.userMessageId)) {
      problems.push("two wakes ran less than a minute apart");
    }
  };
  const pump = Effect.gen(function* () {
    const now = yield* DateTime.now;
    while (!runs.some(isLive)) {
      const next = runs.find((run) => run.status === "queued" && !run.queueHeld);
      if (next === undefined) break;
      start(next, now);
    }
    if (runs.filter((run) => isWake(run) && (isLive(run) || run.status === "queued")).length > 1) {
      problems.push("two wakes were in the thread at once");
    }
    yield* signal;
  });

  const send = Effect.fnUntraced(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>,
  ) {
    const now = yield* DateTime.now;
    const fail = (cause: string) =>
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause,
      });
    const receipt = receipts.get(command.commandId);
    if (receipt === "accepted") return;
    if (receipt === "rejected") return yield* fail("Previously rejected.");
    const refusal = refuse.next;
    refuse.next = "none";
    if (refusal === "thrown") return yield* fail("The thread was busy.");
    if (refusal === "recorded" || stopHoldsWakes(thread)) {
      receipts.set(command.commandId, "rejected");
      return yield* fail("Refused.");
    }
    receipts.set(command.commandId, "accepted");
    const id = `run:${runs.length + 1}`;
    const queued = runs.some((run) => run.status === "queued" && run.queueHeld);
    const hold = queued && runs.some(isLive) ? inheritedHold(runs as never, true) : undefined;
    runs.push({
      id,
      userMessageId: command.messageId,
      activeAttemptId: `attempt:${id}`,
      requestedAt: now,
      status: "queued",
      queueHeld: hold !== undefined,
      ...(hold?.queueHoldReason === undefined ? {} : { queueHoldReason: hold.queueHoldReason }),
      startedAt: null,
      completedAt: null,
      taken: false,
      stopped: false,
      setAside: false,
      resends: 0,
    });
    runOfMessage.set(command.messageId, id);
    yield* pump;
  });

  /** Another agent's message, which wakes wait behind and must not hold back. */
  const mail = Effect.gen(function* () {
    const id = `run:${runs.length + 1}`;
    const joins =
      runs.some(isLive) && runs.some(({ status, queueHeld }) => status === "queued" && queueHeld);
    const hold = joins ? inheritedHold(runs as never, false) : undefined;
    runs.push({
      id,
      userMessageId: `mail:${id}`,
      activeAttemptId: `attempt:${id}`,
      requestedAt: yield* DateTime.now,
      status: "queued",
      queueHeld: hold !== undefined,
      ...(hold?.queueHoldReason === undefined ? {} : { queueHoldReason: hold.queueHoldReason }),
      startedAt: null,
      completedAt: null,
      taken: false,
      stopped: false,
      setAside: false,
      resends: 0,
    });
    yield* pump;
  });

  const dispatch = Effect.fnUntraced(function* (command: OrchestrationV2ServerCommand) {
    if (command.type === "message.dispatch") yield* send(command);
    if (command.type === "thread.wakes.resume") yield* resumeWakes;
    const run = "runId" in command ? runs.find(({ id }) => id === command.runId) : undefined;
    if (run !== undefined) {
      if (command.type === "queued-run.cancel") run.status = "cancelled";
      if (command.type === "queued-wake.set-aside") {
        if (run.status !== "queued" || !wakeLeavesQueue(run)) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Refused.",
          });
        }
        run.status = "cancelled";
        run.setAside = true;
      }
      if (command.type === "run.interrupt") {
        run.status = "interrupted";
        run.stopped = true;
        run.completedAt = yield* DateTime.now;
      }
      if (command.type === "queued-run.release" && (!run.queueHeld || holdMayEndItself(run))) {
        run.queueHeld = false;
        delete run.queueHoldReason;
      }
      yield* pump;
    }
    return { sequence: 1, storedEvents: [] };
  });

  const endTurn = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const run = runs.find(({ status }) => status === "running");
    if (run === undefined) return;
    run.status = "completed";
    run.completedAt = now;
    if (isWake(run)) lastWakeEndedAt = DateTime.toEpochMillis(now);
    for (const held of runs) {
      if (held.status === "queued" && holdMayEndItself(held)) held.queueHeld = false;
    }
    yield* pump;
  });
  const stop = Effect.gen(function* () {
    const now = yield* DateTime.now;
    thread.wakeStop = { stoppedAt: DateTime.formatIso(now) };
    for (const run of runs) {
      if (run.status === "queued") {
        run.queueHeld = true;
        run.queueHoldReason = "stop";
      } else if (isLive(run)) {
        if (isWake(run) && run.taken) lastWakeEndedAt = DateTime.toEpochMillis(now);
        run.status = "interrupted";
        run.stopped = true;
        run.completedAt = now;
      }
    }
    yield* signal;
  });
  const resumeWakes = Effect.gen(function* () {
    if (thread.wakeStop !== undefined) {
      thread.wakeStop = {
        ...thread.wakeStop,
        resumedAt: DateTime.formatIso(yield* DateTime.now),
      };
    }
    for (const run of runs) {
      if (run.status !== "queued") continue;
      run.queueHeld = false;
      delete run.queueHoldReason;
    }
    yield* pump;
  });
  const resume = Effect.gen(function* () {
    spokeAt = yield* DateTime.now;
    yield* resumeWakes;
  });
  /** What startup recovery does: a prompt that landed is over, one that did not is sent again. */
  const recover = Effect.gen(function* () {
    const now = yield* DateTime.now;
    for (const run of runs.filter(isLive)) {
      if (run.taken) {
        run.status = "cancelled";
        run.completedAt = now;
        if (isWake(run)) lastWakeEndedAt = DateTime.toEpochMillis(now);
      } else if (run.resends >= 3) {
        run.status = "queued";
        run.queueHeld = true;
        run.queueHoldReason = "restart_limit";
      } else {
        run.resends += 1;
        start(run, now);
      }
    }
  });

  const layer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    dispatch,
    hasReceipt: (id: string) => Effect.sync(() => receipts.has(id)),
    hasAcceptedReceipt: (id: string) => Effect.sync(() => receipts.get(id) === "accepted"),
    getThreadShell: () =>
      Effect.sync(() => ({
        ...McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null }),
        worktreePath: import.meta.dirname,
        latestUserAuthoredMessageAt: spokeAt,
      })),
    getMessagesById: (_threadId: string, [id]: ReadonlyArray<string>) =>
      Effect.sync(() => {
        const runId = id === undefined ? undefined : runOfMessage.get(id);
        return new Map(runId === undefined ? [] : [[id, { id, runId, text: "" }]]);
      }),
    getThreadRecords: (
      _threadId: string,
      _fields: unknown,
      filter: {
        readonly runIds?: ReadonlyArray<string>;
        readonly runStatuses?: ReadonlyArray<string>;
        readonly turnItemRunIds?: ReadonlyArray<string>;
        readonly providerTurnAttemptIds?: ReadonlyArray<string>;
      } = {},
    ) =>
      Effect.sync(() => ({
        thread: { ...thread },
        runs: runs
          .filter((run) => filter.runIds?.includes(run.id) ?? true)
          .filter((run) => filter.runStatuses?.includes(run.status) ?? true)
          .map((run) => ({ ...run })),
        attempts: runs.map(({ id, activeAttemptId }) => ({ id: activeAttemptId, runId: id })),
        providerTurns: runs
          .filter((run) => run.taken)
          .filter((run) => filter.providerTurnAttemptIds?.includes(run.activeAttemptId) ?? true)
          .map((run) => ({ runAttemptId: run.activeAttemptId })),
        turnItems: runs.flatMap((run) =>
          !filter.turnItemRunIds?.includes(run.id)
            ? []
            : [
                ...(run.stopped ? [{ id: `stop:${run.id}`, type: "run_interrupt_request" }] : []),
                ...(run.setAside
                  ? [
                      {
                        id: IdAllocator.derive.runSignalTurnItem({
                          runId: RunId.make(run.id),
                          signal: "server-recovery",
                        }),
                        type: "system_notice",
                        title: WAKE_SET_ASIDE_TITLE,
                      },
                    ]
                  : []),
              ],
        ),
      })),
    streamReactorEvents: () => Stream.fromPubSub(events),
  } as never);

  const blocksMail = () =>
    runs.some((run) => isWake(run) && run.status === "queued" && wakeLeavesQueue(run));
  return {
    layer,
    provider,
    refuse,
    prompts,
    problems,
    askedFor,
    blocksMail,
    mail,
    endTurn,
    stop,
    resume,
    recover,
  };
});

/** A small seeded generator, so a failing sequence can be run again by its seed. */
const randomFrom = (seed: number) => {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (state >>> 8) % below;
  };
};

const STEPS = 14;

const runSequence = Effect.fnUntraced(function* (seed: number) {
  yield* TestClock.setTime(START);
  const random = randomFrom(seed);
  const thread = yield* makeThread;
  const saved = new Map<string, StoredWatch>();
  const layerService = AwakesService.layerWithoutStore.pipe(
    Layer.provide(Layer.merge(WakePrompts.layerWithoutStore, WakeAlerts.layerWithoutStore)),
    Layer.provide(
      Layer.mergeAll(
        thread.layer,
        Layer.succeed(AwakesStore.AwakesStore, {
          load: Effect.sync(() => [...saved.values()]),
          save: (watch) => Effect.sync(() => void saved.set(watch.id, watch)),
          remove: (ids) => Effect.sync(() => ids.forEach((id) => saved.delete(id))),
          loadPrompts: () => Effect.succeed([]),
          savePrompt: () => Effect.void,
          removePrompt: () => Effect.void,
          prunePrompts: () => Effect.void,
          loadAlerts: Effect.succeed([]),
          saveAlert: () => Effect.void,
          removeAlert: () => Effect.void,
        }),
        Layer.succeed(ProjectStore.ProjectStoreV2, {} as never),
        Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {} as never),
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: ({ onStdoutChunk }) => {
            onStdoutChunk?.(new TextEncoder().encode(CHECK_STARTED));
            return Effect.succeed({
              stdout: "",
              stderr: "",
              code: ChildProcessSpawner.ExitCode(0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            });
          },
        }),
        NodeCrypto.layer,
        NodeServices.layer,
      ),
    ),
  );
  const boot = Effect.gen(function* () {
    const scope = yield* Scope.make();
    const context = yield* Layer.buildWithScope(Layer.fresh(layerService), scope);
    const awakes = yield* AwakesService.AwakesService.pipe(Effect.provide(context));
    return { scope, awakes };
  }).pipe(Effect.orDie);
  let server = yield* boot;
  const messageOf = (id: string) => `message:awakes:${id}:satisfied`;
  const taken = (id: string) => thread.prompts.get(messageOf(id)) ?? 0;
  const armed: Array<string> = [];
  const cancelled = new Set<string>();
  const log: Array<string> = [];
  /** Wakes taken before a Stop nobody has resumed: until then no other may be, whenever raised. */
  let takenAtStop: ReadonlySet<string> | null = null;
  const check = Effect.gen(function* () {
    const { watches } = yield* server.awakes.list({ threadId });
    const waitForPerson = new Set(
      watches.filter(({ waitingWake }) => waitingWake?.retryAt === null).map(({ id }) => id),
    );
    const stopped = takenAtStop === null ? [] : armed.filter((id) => !takenAtStop?.has(id));
    const broken = [
      ...thread.problems,
      ...(thread.blocksMail() ? ["a held wake stayed in the queue"] : []),
      ...armed.filter((id) => taken(id) > 1).map(() => "a prompt was taken twice"),
      ...stopped.filter((id) => taken(id) > 0).map(() => "a Stop was undone"),
      ...stopped
        .filter((id) => !cancelled.has(id) && !waitForPerson.has(id))
        .map(() => "a stopped wake did not show"),
      ...[...cancelled].filter((id) => taken(id) > 0).map(() => "a cancelled wake ran"),
    ];
    expect(broken, `seed ${seed}: ${log.join(", ")}`).toEqual([]);
  });
  const pass = (ms: number) => TestClock.adjust(ms);

  const steps: ReadonlyArray<readonly [string, Effect.Effect<unknown>]> = [
    [
      "match",
      Effect.suspend(() =>
        server.awakes.arm(threadId, {
          action: "start",
          label: "W",
          condition: "true",
          intervalSeconds: 1,
        }),
      ).pipe(
        Effect.orDie,
        Effect.tap(({ id }) => Effect.sync(() => armed.push(id))),
      ),
    ],
    ["end turn", thread.endTurn],
    ["mail", thread.mail],
    ["pass a minute", pass(MINUTE)],
    ["pass hours", pass(130 * MINUTE)],
    ["provider takes", Effect.sync(() => (thread.provider.mode = "take"))],
    ["provider fails", Effect.sync(() => (thread.provider.mode = "fail"))],
    ["provider hangs", Effect.sync(() => (thread.provider.mode = "hang"))],
    ["refuse on record", Effect.sync(() => (thread.refuse.next = "recorded"))],
    ["refuse", Effect.sync(() => (thread.refuse.next = "thrown"))],
    [
      "stop",
      thread.stop.pipe(
        Effect.andThen(
          Effect.sync(() => (takenAtStop = new Set(armed.filter((id) => taken(id) > 0)))),
        ),
      ),
    ],
    ["resume", Effect.sync(() => (takenAtStop = null)).pipe(Effect.andThen(thread.resume))],
    [
      "run",
      Effect.suspend(() => {
        const id = armed[random(Math.max(1, armed.length))];
        if (id === undefined) return Effect.void;
        thread.askedFor.add(messageOf(id));
        return server.awakes.run(id).pipe(
          Effect.option,
          Effect.map((result) => {
            if (Option.isSome(result)) takenAtStop = null;
          }),
        );
      }),
    ],
    [
      "cancel",
      Effect.suspend(() => {
        const id = armed[random(Math.max(1, armed.length))];
        if (id === undefined) return Effect.void;
        return server.awakes.cancel(id).pipe(
          Effect.option,
          Effect.map((result) => {
            if (Option.isSome(result) && taken(id) === 0) cancelled.add(id);
          }),
        );
      }),
    ],
    [
      "restart",
      Effect.gen(function* () {
        yield* Scope.close(server.scope, Exit.void);
        yield* thread.recover;
        server = yield* boot;
      }),
    ],
  ];

  for (let index = 0; index < STEPS; index += 1) {
    // Matches are the point, so they come up more often than their share.
    const step = random(3) === 0 ? steps[0] : steps[random(steps.length)];
    if (step === undefined) continue;
    log.push(step[0]);
    yield* step[1];
    yield* pass(1);
    yield* check;
  }

  // Once the provider works and a person has acted, every wake still owed arrives.
  takenAtStop = null;
  thread.provider.mode = "take";
  thread.refuse.next = "none";
  yield* Scope.close(server.scope, Exit.void);
  yield* thread.recover;
  server = yield* boot;
  for (let index = 0; index < armed.length * 3 + STEPS; index += 1) {
    yield* thread.resume;
    yield* pass(130 * MINUTE);
    yield* thread.endTurn;
    yield* pass(2 * MINUTE);
    yield* check;
  }
  expect(
    armed.filter((id) => !cancelled.has(id)).map(taken),
    `seed ${seed}: ${log.join(", ")}`,
  ).toEqual(armed.filter((id) => !cancelled.has(id)).map(() => 1));
  yield* Scope.close(server.scope, Exit.void);
});

it.effect.each(Array.from({ length: 8 }, (_, group) => group))(
  "gives the agent each wake exactly once, whatever happens on the way (group %i)",
  (group) =>
    Effect.forEach(
      Array.from({ length: 25 }, (_, index) => group * 1_000 + index + 1),
      (seed) => runSequence(seed),
      { discard: true },
    ),
);
