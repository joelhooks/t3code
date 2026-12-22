import {
  AWAKES_LIMITS,
  type AwakesArmInput,
  type AwakesListResponse,
  type AwakesWatchRecord,
  AwakesWatchNotActiveError,
  AwakesWatchNotFoundError,
  CommandId,
  MessageId,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import { forkParked, withoutParentSpan } from "../serverActivation.ts";
import * as AwakesStore from "./AwakesStore.ts";
import { isAwakesActionAllowed, isAwakesAllowedForThread, isAwakesEnabled } from "./gate.ts";
import { machineProblem } from "./machineWatch.ts";
import {
  applyEvent,
  type CheckResult,
  createWatch,
  type Delivery,
  dueChecks,
  runsCommands,
  type SensorCheck,
  settleDelivery,
  type StoredWatch,
  toRecord,
  wakeAt,
  type WatchDefinition,
  type WatchEvent,
} from "./watchState.ts";

/** Gets each watch event as one JSON line on stdin, so an outside bus can follow along. */
const BridgeCommand = Config.String("T3CODE_AWAKES_BRIDGE_COMMAND").pipe(Config.option);
const BRIDGE_TIMEOUT = "10 seconds";
const BRIDGE_QUEUE = 256;

const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_CHECK_TIMEOUT_MS = 30_000;
/** Checks across all watches that may run at once; the rest wait their turn. */
const CHECK_CONCURRENCY = 8;
/** Sleeps are cut into steps this long, so a host that slept notices an overdue watch soon after. */
const MAX_SLEEP_MS = 60_000;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
/** Consecutive failures to run a check before the watch fails: about a quarter of an hour. */
const MAX_CHECK_ATTEMPTS = 8;
/** An owed message outlasts a provider outage: about a day of tries before it is dropped. */
const MAX_DELIVERY_ATTEMPTS = 290;
const RETAIN_ENDED_MS = 7 * 24 * 60 * 60 * 1_000;

export class AwakesArmRejectedError extends Schema.TaggedError<AwakesArmRejectedError>()(
  "AwakesArmRejectedError",
  { threadId: Schema.String, problem: Schema.String },
) {
  override get message(): string {
    return this.problem;
  }
}

export class AwakesThreadUnavailableError extends Schema.TaggedError<AwakesThreadUnavailableError>()(
  "AwakesThreadUnavailableError",
  { threadId: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Could not read thread ${this.threadId} for its watch.`;
  }
}

type AwakesMutationError =
  | AwakesWatchNotFoundError
  | AwakesWatchNotActiveError
  | AwakesStore.AwakesStoreError;

/**
 * Durable watches that wake the thread that armed them. Each unfinished watch has one fiber, which
 * alone runs its checks and sends its messages.
 */
export class AwakesService extends Context.Service<
  AwakesService,
  {
    readonly arm: (
      threadId: ThreadId,
      input: AwakesArmInput,
    ) => Effect.Effect<
      AwakesWatchRecord,
      AwakesArmRejectedError | AwakesThreadUnavailableError | AwakesStore.AwakesStoreError
    >;
    readonly list: (input: {
      readonly threadId?: ThreadId | undefined;
      readonly includeCompleted?: boolean | undefined;
    }) => Effect.Effect<AwakesListResponse>;
    readonly get: (watchId: string) => Effect.Effect<AwakesWatchRecord, AwakesWatchNotFoundError>;
    readonly complete: (watchId: string) => Effect.Effect<AwakesWatchRecord, AwakesMutationError>;
    readonly cancel: (watchId: string) => Effect.Effect<AwakesWatchRecord, AwakesMutationError>;
  }
>()("t3/awakes/AwakesService") {}

type BridgeEvent = "armed" | "fired" | "completed" | "cancelled" | "expired";

/** The bus hears `completed` for every ending without its own event; `watch.status` says which. */
const endingEvent = (status: StoredWatch["status"]): BridgeEvent =>
  status === "cancelled" || status === "expired" ? status : "completed";

const isUnfinished = (watch: StoredWatch) =>
  watch.status === "active" || watch.facts.pending.length > 0;

const messageIdPrefix = (watchId: string) => `message:awakes:${watchId}:`;

const retryDelayMs = (attempt: number) => Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_MAX_MS);

const make = Effect.gen(function* () {
  const store = yield* AwakesStore.AwakesStore;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const shell = (yield* HostProcess.isWindows) ? "cmd.exe" : "/bin/sh";

  const watches = new Map<string, StoredWatch>();
  const fibers = yield* FiberMap.make<string>();
  const checkSlots = yield* Semaphore.make(CHECK_CONCURRENCY);
  // One ending at a time, so two callers cannot both end the same watch.
  const endingLock = yield* Semaphore.make(1);

  const bridgeEvents = yield* Queue.sliding<{
    readonly event: BridgeEvent;
    readonly watch: AwakesWatchRecord;
  }>(BRIDGE_QUEUE);
  const bridgeCommand = Option.getOrUndefined(yield* BridgeCommand)?.trim() || undefined;
  if (bridgeCommand !== undefined) {
    yield* Queue.take(bridgeEvents).pipe(
      Effect.flatMap((event) =>
        processRunner.run({
          command: shell,
          args: [bridgeCommand],
          shell: true,
          stdin: `${JSON.stringify(event)}\n`,
          timeout: BRIDGE_TIMEOUT,
          maxOutputBytes: 4_096,
          outputMode: "truncate",
        }),
      ),
      Effect.tap(({ code }) =>
        code === 0 ? Effect.void : Effect.logWarning("Watch bridge command failed", { code }),
      ),
      Effect.catch((cause) => Effect.logWarning("Watch bridge command could not run", { cause })),
      Effect.forever,
      withoutParentSpan,
      Effect.forkScoped,
    );
  }
  const announce = (event: BridgeEvent, watch: StoredWatch) =>
    bridgeCommand === undefined
      ? Effect.void
      : Queue.offer(bridgeEvents, { event, watch: toRecord(watch) }).pipe(Effect.asVoid);

  /** Saves before it is visible, and never half of either: a restart resumes from what was saved. */
  const commit = Effect.fnUntraced(function* (next: StoredWatch, event?: "armed" | "fired") {
    yield* store.save(next);
    watches.set(next.id, next);
    if (event !== undefined) yield* announce(event, next);
    // An ending is announced after the last message it owed, so `fired` never follows it.
    if (!isUnfinished(next)) yield* announce(endingEvent(next.status), next);
  }, Effect.uninterruptible);

  const prune = Effect.fn("AwakesService.prune")(function* () {
    const before = (yield* Clock.currentTimeMillis) - RETAIN_ENDED_MS;
    const stale = [...watches.values()].filter(
      (watch) => !isUnfinished(watch) && watch.updatedAt < before,
    );
    yield* store.remove(stale.map(({ id }) => id));
    for (const { id } of stale) watches.delete(id);
  });

  const runCheck = Effect.fn("AwakesService.runCheck")(function* (
    check: SensorCheck,
    remainingMs: number,
  ) {
    const output = yield* processRunner
      .run({
        command: shell,
        args: [check.command],
        shell: true,
        cwd: check.cwd,
        timeout: Math.max(1, Math.min(check.timeoutMs, remainingMs)),
        timeoutBehavior: "timedOutResult",
        maxOutputBytes: 4_096,
        outputMode: "truncate",
      })
      .pipe(checkSlots.withPermits(1));
    return { name: check.name, exitCode: output.code } satisfies CheckResult;
  });

  const readThread = (threadId: ThreadId) =>
    threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new AwakesThreadUnavailableError({ threadId, cause })));

  /** Why a watch may not go on, when its thread is gone or no longer allowed to run its commands. */
  const stopEvent = (
    watch: StoredWatch,
    thread: OrchestrationV2ThreadShell | null,
    at: number,
  ): WatchEvent | undefined => {
    if (thread === null || thread.deletedAt !== null) {
      return { type: "CANCEL", at, reason: "Its thread was deleted." };
    }
    if (thread.archivedAt !== null) {
      return { type: "CANCEL", at, reason: "Its thread was archived." };
    }
    return runsCommands(watch.definition) && thread.runtimeMode !== "full-access"
      ? {
          type: "FAIL",
          at,
          message: "its thread no longer has full access, which running its commands needs.",
        }
      : undefined;
  };

  /** A busy thread would otherwise collect one message per tick. */
  const lastTickStillQueued = (watch: StoredWatch) =>
    watch.definition.kind !== "repeat"
      ? Effect.succeed(false)
      : threads.getThreadRecords(watch.threadId, ["runs"], { runStatuses: ["queued"] }).pipe(
          Effect.map(({ runs }) =>
            runs.some(
              (run) =>
                run.status === "queued" && run.userMessageId.startsWith(messageIdPrefix(watch.id)),
            ),
          ),
          Effect.orElseSucceed(() => false),
        );

  const send = Effect.fn("AwakesService.send")(function* (watch: StoredWatch, delivery: Delivery) {
    const commandId = CommandId.make(`server:awakes:${watch.id}:${delivery.key}`);
    // Sent before a restart that lost the note of it.
    if (yield* threads.hasAcceptedReceipt(commandId)) return "sent" as const;
    if (yield* lastTickStillQueued(watch)) return "skipped" as const;
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId,
      threadId: watch.threadId,
      messageId: MessageId.make(`${messageIdPrefix(watch.id)}${delivery.key}`),
      text: delivery.text,
      notification: {
        source: { kind: "monitor" },
        outcome: delivery.outcome,
        summary: delivery.summary,
      },
      attachments: [],
      // Starts an idle thread's turn, and waits for a busy one.
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
    return "sent" as const;
  });

  const deliver = Effect.fn("AwakesService.deliver")(function* (
    watch: StoredWatch,
    delivery: Delivery,
  ) {
    const thread = yield* readThread(watch.threadId);
    const now = yield* Clock.currentTimeMillis;
    if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) {
      const stop = stopEvent(watch, thread, now);
      const stopped = stop === undefined ? watch : applyEvent(watch, stop);
      return yield* commit({ ...stopped, facts: { ...stopped.facts, pending: [] } });
    }
    const outcome = yield* send(watch, delivery);
    const settled = settleDelivery(watch, yield* Clock.currentTimeMillis, outcome);
    yield* commit(settled, outcome === "sent" ? "fired" : undefined);
  });

  const tick = Effect.fn("AwakesService.tick")(function* (watch: StoredWatch, now: number) {
    const { expiresAt } = watch.definition;
    if (expiresAt !== null && expiresAt <= now) {
      return yield* commit(applyEvent(watch, { type: "EXPIRE", at: now }));
    }
    const checks = dueChecks(watch, now);
    if (checks.length > 0) {
      const stop = stopEvent(watch, yield* readThread(watch.threadId), now);
      if (stop !== undefined) return yield* commit(applyEvent(watch, stop));
    }
    const remainingMs = expiresAt === null ? Number.POSITIVE_INFINITY : expiresAt - now;
    const results = yield* Effect.forEach(checks, (check) => runCheck(check, remainingMs), {
      concurrency: "unbounded",
    });
    yield* commit(applyEvent(watch, { type: "TICK", at: yield* Clock.currentTimeMillis, results }));
  });

  /** Gives up on what keeps failing: the message when one is owed, otherwise the watch. */
  const giveUp = Effect.fn("AwakesService.giveUp")(function* (watch: StoredWatch) {
    const now = yield* Clock.currentTimeMillis;
    if (watch.facts.pending.length === 0) {
      const message = `its check could not run ${MAX_CHECK_ATTEMPTS} times in a row. Check that its folder still exists.`;
      return yield* commit(applyEvent(watch, { type: "FAIL", at: now, message }));
    }
    const skipped = settleDelivery(watch, now, "skipped");
    yield* commit({
      ...skipped,
      facts: { ...skipped.facts, failure: "A message could not be delivered to its thread." },
    });
  });

  /** One step: send the oldest message owed, or run what is due. Both name their own spans. */
  const advance = Effect.fnUntraced(function* (watch: StoredWatch) {
    const [owed] = watch.facts.pending;
    if (owed !== undefined) return yield* deliver(watch, owed);
    return yield* tick(watch, yield* Clock.currentTimeMillis);
  });

  // One fiber lives as long as its watch, so a span here would never end; its steps have their own.
  const runWatch = Effect.fnUntraced(function* (watchId: string) {
    let attempts = 0;
    while (true) {
      const watch = watches.get(watchId);
      if (watch === undefined || !isUnfinished(watch)) return;
      if (watch.facts.pending.length === 0) {
        const now = yield* Clock.currentTimeMillis;
        const waitMs = wakeAt(watch) - now;
        if (waitMs > 0) {
          yield* Effect.sleep(Math.min(waitMs, MAX_SLEEP_MS));
          continue;
        }
      }
      const noteFailure = (cause: unknown) =>
        Effect.logWarning("Watch step failed", { watchId, attempts, cause }).pipe(Effect.as(true));
      const failed = yield* advance(watch).pipe(
        Effect.as(false),
        Effect.catch(noteFailure),
        // A defect must not end the fiber: the watch would look active and never run again.
        Effect.catchDefect(noteFailure),
      );
      if (!failed) {
        attempts = 0;
        continue;
      }
      attempts += 1;
      const limit = watch.facts.pending.length > 0 ? MAX_DELIVERY_ATTEMPTS : MAX_CHECK_ATTEMPTS;
      if (attempts >= limit) {
        attempts = 0;
        yield* giveUp(watch).pipe(Effect.ignore({ log: "Warn" }));
      }
      yield* Effect.sleep(retryDelayMs(attempts));
    }
  });

  const startFiber = (watchId: string) =>
    FiberMap.run(fibers, watchId, withoutParentSpan(runWatch(watchId)), { onlyIfMissing: true });

  const resolveCwd = Effect.fn("AwakesService.resolveCwd")(function* (
    thread: OrchestrationV2ThreadShell,
    requested: string | undefined,
  ) {
    const reject = (problem: string) =>
      new AwakesArmRejectedError({ threadId: thread.id, problem });
    const base =
      thread.worktreePath ??
      (yield* projects.get(thread.projectId).pipe(
        Effect.map(Option.map(({ workspaceRoot }) => workspaceRoot)),
        Effect.map(Option.getOrUndefined),
        Effect.mapError(
          (cause) => new AwakesThreadUnavailableError({ threadId: thread.id, cause }),
        ),
      ));
    if (base === undefined && (requested === undefined || !path.isAbsolute(requested))) {
      return yield* reject("This thread has no folder. Pass an absolute `cwd`.");
    }
    const cwd = path.resolve(base ?? "", requested ?? "");
    const isFolder = yield* fileSystem.stat(cwd).pipe(
      Effect.map(({ type }) => type === "Directory"),
      Effect.orElseSucceed(() => false),
    );
    return isFolder ? cwd : yield* reject(`\`cwd\` is not a folder: ${cwd}`);
  });

  const define = Effect.fn("AwakesService.define")(function* (
    thread: OrchestrationV2ThreadShell,
    input: AwakesArmInput,
    now: number,
  ): Effect.fn.Return<WatchDefinition, AwakesArmRejectedError | AwakesThreadUnavailableError> {
    const checkTimeoutMs = input.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
    const expiresAt = input.expiresInMs === undefined ? null : now + input.expiresInMs;
    switch (input.action) {
      case "start":
        return {
          kind: "until",
          command: input.command,
          cwd: yield* resolveCwd(thread, input.cwd),
          checkTimeoutMs,
          intervalMs: input.intervalMs ?? DEFAULT_INTERVAL_MS,
          expiresAt,
          wake: input.wake ?? "agent",
          instruction: input.instruction ?? null,
        };
      case "repeat":
        if (input.intervalMs < AWAKES_LIMITS.minRepeatIntervalMs) {
          return yield* new AwakesArmRejectedError({
            threadId: thread.id,
            problem: `A repeat watch needs \`intervalMs\` of at least ${AWAKES_LIMITS.minRepeatIntervalMs}.`,
          });
        }
        return {
          kind: "repeat",
          gate:
            input.command === undefined
              ? null
              : {
                  command: input.command,
                  cwd: yield* resolveCwd(thread, input.cwd),
                  checkTimeoutMs,
                },
          intervalMs: input.intervalMs,
          expiresAt,
          first: input.first ?? "afterInterval",
          instruction: input.instruction,
        };
      case "machine": {
        const problem = machineProblem(input.machine);
        if (problem !== undefined) {
          return yield* new AwakesArmRejectedError({
            threadId: thread.id,
            problem: `Invalid \`machine\`. ${problem}.`,
          });
        }
        return {
          kind: "machine",
          machine: input.machine,
          cwd:
            Object.keys(input.machine.sensors).length === 0
              ? ""
              : yield* resolveCwd(thread, input.cwd),
          checkTimeoutMs,
          expiresAt,
        };
      }
    }
  });

  const arm: AwakesService["Service"]["arm"] = Effect.fn("AwakesService.arm")(
    function* (threadId, input) {
      if (!isAwakesAllowedForThread(threadId)) {
        return yield* new AwakesArmRejectedError({
          threadId,
          problem: "Awakes is disabled on this server (set T3CODE_AWAKES_ENABLED=1 to enable).",
        });
      }
      if (!isAwakesActionAllowed(input.action)) {
        return yield* new AwakesArmRejectedError({
          threadId,
          problem: `Awakes action "${input.action}" is not allowed on this server.`,
        });
      }
      const thread = yield* readThread(threadId);
      if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) {
        return yield* new AwakesArmRejectedError({
          threadId,
          problem: "A watch needs a live thread to wake.",
        });
      }
      const now = yield* Clock.currentTimeMillis;
      const definition = yield* define(thread, input, now);
      const uuid = yield* random.uuidV4().pipe(Effect.orDie);
      const watch = createWatch(
        {
          id: `awake-${uuid}`,
          threadId,
          projectId: thread.projectId,
          label: input.label,
          definition,
        },
        now,
      );
      yield* prune().pipe(Effect.ignore({ log: "Warn" }));
      yield* commit(watch, "armed");
      yield* startFiber(watch.id);
      return toRecord(watch);
    },
  );

  const list: AwakesService["Service"]["list"] = Effect.fn("AwakesService.list")(function* ({
    threadId,
    includeCompleted,
  }) {
    const observedAt = DateTime.formatIso(yield* DateTime.now);
    if (!isAwakesEnabled()) {
      return { watches: [], activeCount: 0, observedAt };
    }
    const scoped = [...watches.values()].filter(
      (watch) => threadId === undefined || watch.threadId === threadId,
    );
    const active = scoped.filter(({ status }) => status === "active");
    return {
      watches: (includeCompleted === true ? scoped : active)
        .toSorted((left, right) => right.createdAt - left.createdAt)
        .map(toRecord),
      activeCount: active.length,
      observedAt,
    };
  });

  const find = Effect.fnUntraced(function* (watchId: string) {
    const watch = watches.get(watchId);
    return watch ?? (yield* new AwakesWatchNotFoundError({ watchId }));
  });

  const get: AwakesService["Service"]["get"] = Effect.fn("AwakesService.get")(function* (watchId) {
    return toRecord(yield* find(watchId));
  });

  const end = Effect.fn("AwakesService.end")(function* (
    watchId: string,
    type: "COMPLETE" | "CANCEL",
  ) {
    yield* find(watchId);
    // Stops a running check, and waits for a commit under way, before reading what it left.
    const running = yield* FiberMap.get(fibers, watchId);
    if (Option.isSome(running)) yield* Fiber.interrupt(running.value);
    const watch = yield* find(watchId);
    if (watch.status !== "active") {
      return yield* new AwakesWatchNotActiveError({ watchId, status: watch.status });
    }
    const ended = applyEvent(watch, { type, at: yield* Clock.currentTimeMillis });
    yield* commit(ended);
    return toRecord(ended);
  });
  /** A refused or failed ending leaves the watch to its fiber again. */
  const resumeUnfinished = (watchId: string) =>
    Effect.suspend(() => {
      const watch = watches.get(watchId);
      return watch !== undefined && isUnfinished(watch) ? startFiber(watchId) : Effect.void;
    });

  if (isAwakesEnabled()) {
    yield* store.load.pipe(
      Effect.map((saved) => {
        for (const watch of saved) watches.set(watch.id, watch);
      }),
      Effect.andThen(prune()),
      Effect.ignore({ log: "Warn" }),
    );
    // Startup recovery cancels runs that began before it, so a resumed watch waits for it.
    yield* forkParked(
      Effect.suspend(() =>
        Effect.forEach([...watches.values()].filter(isUnfinished), ({ id }) => startFiber(id), {
          discard: true,
        }),
      ),
    );
  }

  return AwakesService.of({
    arm,
    list,
    get,
    complete: Effect.fn("AwakesService.complete")(function* (watchId) {
      return yield* end(watchId, "COMPLETE").pipe(
        Effect.ensuring(resumeUnfinished(watchId)),
        endingLock.withPermits(1),
      );
    }),
    cancel: Effect.fn("AwakesService.cancel")(function* (watchId) {
      return yield* end(watchId, "CANCEL").pipe(
        Effect.ensuring(resumeUnfinished(watchId)),
        endingLock.withPermits(1),
      );
    }),
  });
});

export const layer = Layer.effect(AwakesService, make).pipe(Layer.provide(AwakesStore.layer));
