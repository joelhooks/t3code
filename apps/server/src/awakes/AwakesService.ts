import {
  AWAKES_LIMITS,
  type AwakesArmInput,
  type AwakesListResponse,
  type AwakesWatchRecord,
  AwakesWakeNotWaitingError,
  AwakesWakeRefusedError,
  AwakesWatchNotActiveError,
  AwakesWatchNotFoundError,
} from "@t3tools/contracts/awakes";
import {
  CommandId,
  MessageId,
  type RunAttemptId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  OrchestrationV2ThreadHandoff,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { stopHoldsWakes, threadNotIdle, wakeLeavesQueue } from "../orchestration-v2/QueueHold.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as ProcessRunner from "../processRunner.ts";
import { forkParked, withoutParentSpan } from "../serverActivation.ts";
import * as AwakesStore from "./AwakesStore.ts";
import { makeCheckRunner } from "./checkRunner.ts";
import { killPoint } from "./faultInjection.ts";
import { isAwakesEnabled } from "./gate.ts";
import { machineProblem } from "./machineWatch.ts";
import { commandsBlockedBy, pausedForMs, pauseWatch, resumeWatch } from "./pause.ts";
import { awakesRefusal } from "./refusal.ts";
import { secretRefusal } from "./secretText.ts";
import { dispatchWake } from "./sendFault.ts";
import { delegatedRefusal, mayArmWatches } from "./subagents.ts";
import * as WakeAlerts from "./WakeAlerts.ts";
import {
  isWakeMessageId,
  noticeMessageId,
  wakeMessageId,
  warnsOfRepeat,
  withRepeatWarning,
} from "./wakeMessage.ts";
import * as WakePrompts from "./WakePrompts.ts";
import { idleMsSince, type WakeProgress, wakeProgress } from "./wakeProgress.ts";
import {
  applyEvent,
  type CheckResult,
  createWatch,
  type Delivery,
  dropWake,
  dueChecks,
  endTurn,
  endWatch,
  excuseWake,
  isBehindDeadline,
  isOldNotice,
  isSetAside,
  lastChecks,
  isThreadBroken,
  leaveThread,
  moveReport,
  needsPersonFrom,
  nextWake,
  pauseForMove,
  reopenWake,
  retryNotice,
  type SensorCheck,
  settleDelivery,
  settleNotice,
  showInstead,
  type StoredWatch,
  toRecord,
  updateWake,
  wakeAt,
  type WakeWait,
  wakeWaitOf,
  warnOfOften,
  type WatchDefinition,
  type WatchEvent,
  withoutArmingAgain,
} from "./watchState.ts";

/** Gets each watch event as one JSON line on stdin, so an outside bus can follow along. */
const BridgeCommand = Config.String("T3CODE_AWAKES_BRIDGE_COMMAND").pipe(Config.option);
const BRIDGE_TIMEOUT = "10 seconds";
const BRIDGE_QUEUE = 256;

const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_CHECK_TIMEOUT_MS = 30_000;
/** Sleeps are cut into steps this long, so a host that slept notices an overdue watch soon after. */
const MAX_SLEEP_MS = 60_000;
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
/** Consecutive failures to run a check before the watch fails: about a quarter of an hour. */
const MAX_CHECK_ATTEMPTS = 8;
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** Two quick tries, then a wake goes back to waiting. The last delay repeats for as long as it takes. */
const FAILED_WAKE_DELAYS = [5 * SECOND, 30 * SECOND, 5 * MINUTE, HOUR] as const;
const HELD_QUEUE_DELAYS = [5 * MINUTE, HOUR] as const;
/** The run that just ended normally starts the queue; a restart leaves nothing to do it. */
const IDLE_QUEUE_DELAYS = [5 * SECOND, 5 * MINUTE, HOUR] as const;
/** Other messages to a thread need it idle, so watches must leave it so between their turns. */
const IDLE_BETWEEN_WAKES = MINUTE;
/** T3 Code still counts as busy while it saves the checkpoint of a turn that just ended. */
const SETTLE_AFTER_TURN = 5 * SECOND;
/** Enough to cover every turn since the last wake on a thread that chats in short turns. */
const RECENT_RUNS = 50;
/** More wakes than this in an hour is worth a warning. It is the mail relay's own hourly limit. */
const OFTEN_WAKES = 12;
/** A delivery step's answers that are not a delay: look again at once, or wait for news. */
const STEP_AGAIN = 0;
const NO_WAIT_LIMIT = Number.POSITIVE_INFINITY;
const PROMPT_ON_ITS_WAY = -1;
const RECENT_WAKES_MS = 24 * HOUR;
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
  | AwakesWakeNotWaitingError
  | AwakesStore.AwakesStoreError;

/**
 * Durable watches that wake the thread that armed them. Each active watch has a fiber that runs its
 * checks, and each thread a lane that delivers its watches' wakes one at a time.
 */
export class AwakesService extends Context.Service<
  AwakesService,
  {
    readonly arm: (
      threadId: ThreadId,
      input: AwakesArmInput,
      /** The provider's own session that made the call, where its hook says so. */
      caller?: { readonly nativeSessionId: string | undefined },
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
    /**
     * With `wakeOnly`, drops the waiting wake and keeps the watch, or what it still owes, going. A
     * wake that a person drops also lets the thread's others try again after two got stuck.
     */
    readonly cancel: (
      watchId: string,
      options?: { readonly wakeOnly?: boolean | undefined; readonly byPerson?: boolean },
    ) => Effect.Effect<AwakesWatchRecord, AwakesMutationError>;
    /**
     * Runs a waiting wake for a person, which also ends the thread's Stop for its wakes. Another
     * that waits for a person still does. Agents get no tool for this, or one could undo a Stop.
     */
    readonly run: (
      watchId: string,
    ) => Effect.Effect<
      AwakesWatchRecord,
      | AwakesWatchNotFoundError
      | AwakesWakeNotWaitingError
      | AwakesWakeRefusedError
      | AwakesStore.AwakesStoreError
    >;
    /**
     * Pauses the thread's watches before it moves to `label`, and returns what they waited for, to
     * tell the thread there. It stays true until the move ends, as nothing here fires meanwhile.
     */
    readonly movingOut: (
      threadId: ThreadId,
      label: string,
    ) => Effect.Effect<ReturnType<typeof moveReport>, AwakesStore.AwakesStoreError>;
  }
>()("t3/awakes/AwakesService") {}

type BridgeEvent = "armed" | "fired" | "completed" | "cancelled" | "expired";

/** The bus hears `completed` for every ending without its own event; `watch.status` says which. */
const endingEvent = (status: StoredWatch["status"]): BridgeEvent =>
  status === "cancelled" || status === "expired" ? status : "completed";

/** A wake noted as taken that the thread no longer shows as taken. */
const reopenedBy = (progress: WakeProgress): Pick<Delivery, "accepted" | "mayRepeat"> => ({
  accepted: progress.type !== "missing",
  // One the provider reported as dropped never reached the agent.
  ...(progress.type === "missing" || progress.type === "unconfirmed" ? { mayRepeat: true } : {}),
});

/** The thread has let go of the wake without the agent showing that it got it. */
const hasLeftThread = ({ type }: WakeProgress): boolean =>
  type === "missing" || type === "failed" || type === "stopped" || type === "unconfirmed";

const isUnfinished = (watch: StoredWatch) =>
  watch.status === "active" || watch.facts.pending.length + watch.facts.notices.length > 0;

/** Something of this watch's is still in its thread, or on the way there. */
const owesThread = ({ facts }: StoredWatch) =>
  facts.pending.length + facts.notices.length + facts.withdraw.length > 0 || facts.turn !== null;

const delayAt = (delays: ReadonlyArray<number>, tries: number): number =>
  delays[Math.min(tries, delays.length - 1)] ?? HOUR;

/** Delivers one thread's wakes, one at a time. */
interface Lane {
  readonly threadId: ThreadId;
  readonly signal: Queue.Queue<void>;
  /** Held for each step, so an ending never lands between a send and its note. */
  readonly lock: Semaphore.Semaphore;
  /** Provider turns update often, so they only matter while a wake's prompt is on its way. */
  awaitsPrompt: boolean;
}

/** Agents give times in seconds, and everything that is saved or shown has milliseconds. */
const inMs = (seconds: number | undefined): number | undefined =>
  seconds === undefined ? undefined : Math.round(seconds * 1_000);

const retryDelayMs = (attempt: number) => Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_MAX_MS);

const make = Effect.gen(function* () {
  const store = yield* AwakesStore.AwakesStore;
  const wakePrompts = yield* WakePrompts.WakePrompts;
  const wakeAlerts = yield* WakeAlerts.WakeAlerts;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const shell = (yield* HostProcess.isWindows) ? "cmd.exe" : "/bin/sh";

  const watches = new Map<string, StoredWatch>();
  const lanes = new Map<ThreadId, Lane>();
  const laneFibers = yield* FiberMap.make<ThreadId>();
  const fibers = yield* FiberMap.make<string>();
  const checkRunner = yield* makeCheckRunner;
  // Checks, deliveries and endings all change a watch, each from the state the last one left.
  const writeLock = yield* Semaphore.make(1);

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
  const ownedBy = (threadId: ThreadId) =>
    [...watches.values()].filter((watch) => watch.threadId === threadId);
  const hasWakeSetAside = (threadId: ThreadId) =>
    ownedBy(threadId).some(({ facts }) => facts.pending[0] && isSetAside(facts.pending[0]));
  const recordOf = (watch: StoredWatch) => {
    const owned = ownedBy(watch.threadId);
    return toRecord(watch, wakeWaitOf(watch, owned), isThreadBroken(owned));
  };

  const announce = (event: BridgeEvent, watch: StoredWatch) =>
    bridgeCommand === undefined
      ? Effect.void
      : Queue.offer(bridgeEvents, { event, watch: recordOf(watch) }).pipe(Effect.asVoid);

  /** Saves before it is visible, and never half of either: a restart resumes from what was saved. */
  const commit = Effect.fnUntraced(function* (next: StoredWatch, event?: "armed" | "fired") {
    const previous = watches.get(next.id);
    yield* store.save(next);
    watches.set(next.id, next);
    if (event !== undefined) yield* announce(event, next);
    // An ending is announced after the last message it owed, so `fired` never follows it.
    if (!isUnfinished(next) && (previous === undefined || isUnfinished(previous))) {
      yield* announce(endingEvent(next.status), next);
    }
    if (owesThread(next)) yield* wakeLane(next.threadId);
  }, Effect.uninterruptible);

  /**
   * Changes a watch from its current state. Returning it unchanged saves nothing. It may wait for
   * another watch's save, and is made even if the caller stops meanwhile.
   */
  const update = (
    watchId: string,
    change: (watch: StoredWatch) => StoredWatch,
    event?: "fired",
  ): Effect.Effect<void, AwakesStore.AwakesStoreError> =>
    Effect.suspend(() => {
      const watch = watches.get(watchId);
      const next = watch === undefined ? undefined : change(watch);
      return next === undefined || next === watch ? Effect.void : commit(next, event);
    }).pipe(writeLock.withPermits(1), Effect.uninterruptible);

  /** A wake sent now would call the move off, or be refused, so watches wait for its outcome. */
  const noteMove = Effect.fnUntraced(function* (
    threadId: ThreadId,
    handoff: Pick<OrchestrationV2ThreadHandoff, "label" | "state"> | undefined,
  ) {
    const owned = ownedBy(threadId).filter((watch) => isUnfinished(watch) || owesThread(watch));
    const at = yield* Clock.currentTimeMillis;
    if (handoff?.state === "departed") {
      for (const { id, facts } of owned) {
        const reason =
          facts.movingTo === undefined
            ? `This thread moved to ${handoff.label}, where nobody told it what this watch waited for.`
            : `This thread moved to ${handoff.label}, and was told there what this watch waited for.`;
        yield* update(id, (watch) => leaveThread(watch, { type: "CANCEL", at, reason }));
      }
      return;
    }
    const isMoving = handoff?.state === "pending" || handoff?.state === "departing";
    for (const { id } of owned) {
      yield* update(id, (watch) => pauseForMove(watch, isMoving ? handoff.label : undefined, at));
    }
  });

  const prune = Effect.fn("AwakesService.prune")(function* () {
    const before = (yield* Clock.currentTimeMillis) - RETAIN_ENDED_MS;
    const stale = [...watches.values()].filter(
      (watch) => !isUnfinished(watch) && !owesThread(watch) && watch.updatedAt < before,
    );
    yield* store.remove(stale.map(({ id }) => id));
    for (const { id } of stale) watches.delete(id);
  });

  const readThread = (threadId: ThreadId) =>
    threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError((cause) => new AwakesThreadUnavailableError({ threadId, cause })));

  /** Why a watch may not go on, when its thread is gone. */
  const stopEvent = (
    thread: OrchestrationV2ThreadShell | null,
    at: number,
  ): Extract<WatchEvent, { readonly type: "CANCEL" }> | undefined => {
    if (thread === null || thread.deletedAt !== null) {
      return { type: "CANCEL", at, reason: "Its thread was deleted." };
    }
    if (thread.archivedAt !== null) {
      return { type: "CANCEL", at, reason: "Its thread was archived." };
    }
    return undefined;
  };

  /** What to do to a watch instead of running its check, when its thread does not allow the run. */
  const insteadOfRunning = Effect.fnUntraced(function* (threadId: ThreadId) {
    const thread = yield* readThread(threadId);
    const at = yield* Clock.currentTimeMillis;
    const stop = stopEvent(thread, at);
    if (stop !== undefined) return (watch: StoredWatch) => applyEvent(watch, stop);
    const blocked = thread === null ? undefined : commandsBlockedBy(thread);
    return blocked === undefined ? undefined : pauseWatch(blocked, at);
  });

  /** The last check has no deadline left to keep, and no second try when it cannot run. */
  const runCheck = Effect.fn("AwakesService.runCheck")(
    function* (check: SensorCheck, threadId: ThreadId, expiresAt: number | null, isLast: boolean) {
      // Read only once it is this check's turn: the thread can change while it waits for that.
      const instead = yield* insteadOfRunning(threadId);
      if (instead !== undefined) return { instead };
      const remainingMs =
        (expiresAt ?? Number.POSITIVE_INFINITY) - (yield* Clock.currentTimeMillis);
      const timeoutMs = Math.min(check.timeoutMs, remainingMs);
      // Waiting for its turn can take a check to the deadline. The last check then answers for it,
      // with its full time, or a repeat would lose a tick that was due.
      const leftToLastCheck = { instead: (watch: StoredWatch) => watch };
      if (timeoutMs <= 0) return leftToLastCheck;
      const run = checkRunner
        .run(check, threadId, timeoutMs)
        .pipe(Effect.map((exitCode): CheckResult => ({ name: check.name, exitCode })));
      const result = yield* isLast
        ? run.pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("A watch's last check could not run", { threadId, cause }),
            ),
            Effect.orElseSucceed(() => ({ name: check.name, exitCode: null, couldNotRun: true })),
          )
        : run;
      if (result.exitCode === null && timeoutMs < check.timeoutMs) return leftToLastCheck;
      return { result };
    },
    (run, _check, threadId) => checkRunner.inTurn(threadId)(run),
  );

  const readProgress = Effect.fn("AwakesService.readProgress")(function* (
    threadId: ThreadId,
    messageId: MessageId,
  ): Effect.fn.Return<
    WakeProgress,
    Orchestrator.OrchestratorV2Error | AwakesStore.AwakesStoreError
  > {
    const message = (yield* threads.getMessagesById(threadId, [messageId])).get(messageId);
    if (message === undefined || message.runId === null) return { type: "missing" };
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
      runIds: [message.runId],
    });
    const run = runs.find(({ id }) => id === message.runId);
    // Another message can restart the wake's turn, and the run is then that message's.
    const isOwn = run?.userMessageId === messageId;
    if (run === undefined || run.status === "queued" || (isOwn && run.status === "completed")) {
      return wakeProgress({ messageId, run, providerTurns: [], turnItems: [] });
    }
    const prompts = yield* wakePrompts.read(messageId);
    const turnsOf = (providerTurnAttemptIds: ReadonlyArray<RunAttemptId>) =>
      threads
        .getThreadRecords(threadId, ["providerTurns"], { providerTurnAttemptIds })
        .pipe(Effect.map(({ providerTurns }) => providerTurns));
    const providerTurns = yield* turnsOf(run.activeAttemptId === null ? [] : [run.activeAttemptId]);
    const current = wakeProgress({ messageId, run, providerTurns, turnItems: [], prompts });
    if (isOwn && (current.type === "taken" || current.type === "starting")) return current;
    // It ended without this attempt's prompt landing, which is rare enough to read more.
    const { attempts } = yield* threads.getThreadRecords(threadId, ["attempts"]);
    const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunIds: [run.id],
      turnItemTypes: ["error", "run_interrupt_request", "system_notice"],
    });
    return wakeProgress({
      messageId,
      run,
      providerTurns: yield* turnsOf(
        attempts.filter(({ runId }) => runId === run.id).map(({ id }) => id),
      ),
      turnItems,
      prompts,
    });
  });

  const systemCommandId = (purpose: string) =>
    random.uuidV4().pipe(
      Effect.orDie,
      Effect.map((uuid) => CommandId.make(`server:awakes:${purpose}:${uuid}`)),
    );

  /** Takes a cancelled wake out of the thread. A turn the agent already has goes on. */
  const withdraw = Effect.fn("AwakesService.withdraw")(function* (
    threadId: ThreadId,
    messageId: MessageId,
  ) {
    const progress = yield* readProgress(threadId, messageId);
    if (progress.type === "queued" || progress.type === "held") {
      yield* threads.dispatch({
        type: "queued-run.cancel",
        commandId: yield* systemCommandId("withdraw"),
        threadId,
        runId: progress.runId,
      });
    } else if (progress.type === "starting") {
      yield* threads.dispatch({
        type: "run.interrupt",
        commandId: yield* systemCommandId("withdraw"),
        threadId,
        runId: progress.runId,
        reason: "The watch behind this wake was cancelled.",
      });
    }
  });

  const withdrawCancelled = Effect.fnUntraced(function* (watch: StoredWatch) {
    for (const messageId of watch.facts.withdraw) {
      yield* withdraw(watch.threadId, MessageId.make(messageId));
      yield* update(watch.id, (current) => ({
        ...current,
        facts: {
          ...current.facts,
          withdraw: current.facts.withdraw.filter((id) => id !== messageId),
        },
      }));
    }
  });

  const noteAccepted = (watch: StoredWatch) =>
    updateWake(watch, {
      accepted: true,
      wait: undefined,
      runNow: undefined,
      letGo: undefined,
      unconfirmed: undefined,
    });

  /** So a wake nothing keeps back any more does not read as waiting until the agent has it. */
  const endWait = (watchId: string) =>
    update(watchId, (watch) =>
      watch.facts.pending[0]?.wait === undefined ? watch : updateWake(watch, { wait: undefined }),
    );
  const endStopWaits = Effect.fnUntraced(function* (threadId: ThreadId) {
    for (const { id, facts } of ownedBy(threadId)) {
      if (facts.pending[0]?.wait?.reason === "stop") yield* endWait(id);
    }
  });

  /** A person acted, or a wake arrived, so the thread's wakes are worth trying again. */
  const excuseWakes = Effect.fnUntraced(function* (threadId: ThreadId) {
    for (const { id } of ownedBy(threadId)) yield* update(id, excuseWake);
  });

  /** What the agent may have seen of a wake before, and the notes of runs its thread has lost. */
  const earlierSends = Effect.fn("AwakesService.earlierSends")(function* (
    threadId: ThreadId,
    messageId: MessageId,
  ) {
    const prompts = yield* wakePrompts.read(messageId);
    const message = (yield* threads.getMessagesById(threadId, [messageId])).get(messageId);
    const { runs, attempts } =
      prompts.length === 0
        ? { runs: [], attempts: [] }
        : yield* threads.getThreadRecords(threadId, ["runs", "attempts"]);
    // The run it points at stays its own when another message restarted that run's turn.
    const own = new Set(
      runs
        .filter(({ id, userMessageId }) => userMessageId === messageId || id === message?.runId)
        .map(({ id }) => id),
    );
    const onRecord = new Set<string>(
      attempts.filter(({ runId }) => own.has(runId)).map(({ id }) => id),
    );
    const lost = prompts.filter(({ attemptId }) => !onRecord.has(attemptId));
    return {
      lost,
      // Startup recovery puts the warning on a wake it could not tell about.
      mayRepeat:
        lost.some(({ state }) => state !== "unsent") ||
        (message !== undefined && warnsOfRepeat(message.text)),
    };
  });

  /** Leaves out the advice to arm a watch again where the thread would be refused. */
  const textFor = Effect.fnUntraced(function* (threadId: ThreadId, text: string) {
    const plain = withoutArmingAgain(text);
    if (plain === text) return text;
    const mayArm = yield* Effect.gen(function* () {
      const thread = yield* readThread(threadId);
      if (thread === null) return false;
      const { tools } = yield* (yield* adapters.get(thread.providerInstanceId)).getCapabilities();
      return mayArmWatches(thread, tools);
    }).pipe(Effect.orElseSucceed(() => false));
    return mayArm ? text : plain;
  });

  /** Returns when to look again. */
  const send = Effect.fn("AwakesService.send")(function* (
    watch: StoredWatch,
    delivery: Delivery,
    unconfirmed: boolean,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const attempt = delivery.attempt ?? 0;
    const messageId = wakeMessageId(watch.id, delivery.key);
    const earlier = yield* earlierSends(watch.threadId, messageId);
    const mayRepeat = delivery.mayRepeat === true || unconfirmed || earlier.mayRepeat;
    // Saved before the notes that say so go, since the server can stop anywhere here.
    if (delivery.unsent === true || (mayRepeat && delivery.mayRepeat !== true)) {
      yield* update(watch.id, (current) =>
        updateWake(current, { unsent: undefined, ...(mayRepeat ? { mayRepeat } : {}) }),
      );
    }
    // A check can have added to it since the lane chose it, and from here on none can.
    const owed = watches.get(watch.id)?.facts.pending[0] ?? delivery;
    const { outcome, summary } = owed;
    const text = yield* textFor(watch.threadId, owed.text);
    yield* Effect.forEach(earlier.lost, wakePrompts.forget, { discard: true });
    yield* killPoint("after_match_before_send");
    const commandId = CommandId.make(
      `server:awakes:${watch.id}:${delivery.key}${attempt === 0 ? "" : `:${attempt}`}`,
    );
    const sent = yield* dispatchWake(threads.dispatch, {
      type: "message.dispatch",
      commandId,
      threadId: watch.threadId,
      messageId,
      text: mayRepeat ? withRepeatWarning(text) : text,
      notification: {
        source: { kind: "monitor" },
        outcome,
        summary,
      },
      attachments: [],
      // A schedule's private session gets its own wake; any other is the thread's conversation.
      ...(watch.armedBy === undefined ? {} : { askingProviderThreadId: watch.armedBy }),
      // Starts an idle thread's turn, and waits for a busy one.
      dispatchMode: { type: "queue_after_active" },
      ...(hasWakeSetAside(watch.threadId) ? { requiresIdle: true as const } : {}),
      createdBy: "agent",
      creationSource: "server",
    }).pipe(Effect.result);
    // An accepted send can still report a failure from the work after it.
    if (Result.isSuccess(sent) || (yield* threads.hasAcceptedReceipt(commandId))) {
      yield* update(watch.id, noteAccepted);
      return STEP_AGAIN;
    }
    const refused = yield* threads.hasReceipt(commandId);
    // A turn began since the thread was seen idle. The wake keeps its place and goes after it.
    if (
      sent.failure._tag === "OrchestratorDispatchError" &&
      sent.failure.cause === threadNotIdle(watch.threadId)
    ) {
      yield* update(watch.id, (current) =>
        updateWake(current, { attempt: refused ? attempt + 1 : attempt }),
      );
      return SETTLE_AFTER_TURN;
    }
    yield* Effect.logWarning("A watch's wake was not accepted", {
      watchId: watch.id,
      refused,
      cause: sent.failure,
    });
    const failures = (delivery.failures ?? 0) + 1;
    yield* update(watch.id, (current) =>
      updateWake(current, {
        // The refusal is recorded against this id for good, so the next try needs a new one.
        attempt: refused ? attempt + 1 : attempt,
        failures,
        runNow: undefined,
        wait: {
          reason: "refused",
          since: delivery.wait?.reason === "refused" ? delivery.wait.since : now,
          until: now + delayAt(FAILED_WAKE_DELAYS, failures - 1),
          tries: failures,
        },
      }),
    );
    return STEP_AGAIN;
  });

  /** Records what a wake waits for, once, and returns how long that is from now. */
  const waitFor = Effect.fnUntraced(function* (
    watch: StoredWatch,
    delivery: Delivery,
    wait: Pick<WakeWait, "reason" | "until" | "stoppedBy" | "cause"> &
      Partial<Pick<WakeWait, "since" | "tries">>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const { wait: current } = delivery;
    if (
      current?.reason !== wait.reason ||
      current.until !== wait.until ||
      current.stoppedBy !== wait.stoppedBy ||
      current.cause !== wait.cause
    ) {
      const since = current?.reason === wait.reason ? current.since : now;
      const next = { since, tries: 0, ...wait };
      yield* update(watch.id, (latest) => updateWake(latest, { wait: next, runNow: undefined }));
    }
    return wait.until === null ? NO_WAIT_LIMIT : Math.max(1, wait.until - now);
  });

  /** Starts a queue that is idle or held for a passing reason, now and then until the wake runs. */
  const releaseLater = Effect.fnUntraced(function* (
    watch: StoredWatch,
    delivery: Delivery,
    runId: RunId,
    reason: "held" | "idle",
  ) {
    const delays = reason === "held" ? HELD_QUEUE_DELAYS : IDLE_QUEUE_DELAYS;
    const now = yield* Clock.currentTimeMillis;
    const wait = delivery.wait?.reason === reason ? delivery.wait : undefined;
    const tries = wait?.tries ?? 0;
    const until = wait?.until ?? now + delayAt(delays, 0);
    if (until > now) return yield* waitFor(watch, delivery, { reason, until, tries });
    // Counted first, so a release that keeps failing still backs off.
    const next = yield* waitFor(watch, delivery, {
      reason,
      until: now + delayAt(delays, tries + 1),
      tries: tries + 1,
      since: wait?.since ?? now,
    });
    yield* threads
      .dispatch({
        type: "queued-run.release",
        commandId: yield* systemCommandId("release"),
        threadId: watch.threadId,
        runId,
      })
      .pipe(Effect.ignore({ log: "Warn" }));
    return next;
  });

  /** The provider failed before it took the prompt, so sending the same message repeats nothing. */
  const sendAgainAfterFailure = Effect.fnUntraced(function* (
    watch: StoredWatch,
    delivery: Delivery,
    { endedAt, failure }: Extract<WakeProgress, { readonly type: "failed" }>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const tries = (delivery.failures ?? 0) + 1;
    const nextWait = (): WakeWait => {
      const since = endedAt;
      switch (failure?.class) {
        // These fail the same way however often they start.
        case "permission_error":
        case "validation_error":
          return { reason: "person", since, until: null, tries, cause: "error" };
        case "usage_limit": {
          const resetAt = failure.resetAt == null ? Number.NaN : Date.parse(failure.resetAt);
          const until = resetAt > now ? resetAt : now + HOUR;
          return { reason: "usage_limit", since, until, tries };
        }
        default:
          return {
            reason: "failed",
            since,
            until: now + delayAt(FAILED_WAKE_DELAYS, tries - 1),
            tries,
          };
      }
    };
    const attempt = (delivery.attempt ?? 0) + 1;
    const change = { accepted: false, attempt, failures: tries, wait: nextWait() };
    yield* update(watch.id, (current) => updateWake(current, change));
  });

  /** What a wake waits for while a Stop holds its thread. */
  const stopWait = ({ wakeStop }: Pick<OrchestrationV2AppThread, "wakeStop">) => {
    const stoppedBy = wakeStop?.stoppedBy;
    return {
      reason: "stop" as const,
      until: null,
      ...(stoppedBy === undefined
        ? {}
        : { stoppedBy: stoppedBy === "person" ? ("person" as const) : ("agent" as const) }),
    };
  };

  /** A provider failure held it, which stands for the two quick tries that a failed start gets. */
  const waitForProvider = Effect.fnUntraced(function* (watch: StoredWatch, delivery: Delivery) {
    // Noted by a server that stopped before the wake left the queue.
    if (delivery.wait?.reason === "failed") return;
    const since = yield* Clock.currentTimeMillis;
    const tries = Math.max((delivery.failures ?? 0) + 1, 3);
    const until = since + delayAt(FAILED_WAKE_DELAYS, tries - 1);
    const wait = { reason: "failed", since, until, tries } as const;
    yield* update(watch.id, (current) =>
      updateWake(current, { failures: tries, runNow: undefined, wait }),
    );
  });

  /**
   * Takes a held wake out of the thread's queue, where it would hold back everything behind it. Its
   * wait is saved first, so it never leaves both places at once.
   */
  const setAside = Effect.fn("AwakesService.setAside")(function* (
    watch: StoredWatch,
    delivery: Delivery,
    run: OrchestrationV2Run,
    thread: OrchestrationV2AppThread,
  ) {
    const { threadId } = watch;
    yield* killPoint("before_held_wake_is_noted");
    if (run.queueHoldReason === "provider_failure") yield* waitForProvider(watch, delivery);
    // Taken out for a move, it waits for nothing of its own.
    else if (run.queueHeld === true) {
      const byStop = run.queueHoldReason === "stop" && thread.wakeStop != null;
      yield* waitFor(
        watch,
        delivery,
        byStop
          ? stopWait(thread)
          : {
              reason: "person",
              until: null,
              ...(run.queueHoldReason === "restart_limit" ? { cause: "restart_limit" } : {}),
            },
      );
    }
    yield* killPoint("before_held_wake_leaves_queue");
    // Refused once anyone released it in the meantime, and then the next step looks again.
    yield* threads.dispatch({
      type: "queued-wake.set-aside",
      commandId: yield* systemCommandId("set-aside"),
      threadId,
      runId: run.id,
    });
    yield* killPoint("after_held_wake_left_queue");
    return STEP_AGAIN;
  });

  /** Counted from the thread's own runs, as a watch that ended keeps none of its wakes. */
  const warnWhenOften = Effect.fn("AwakesService.warnWhenOften")(function* (
    watch: StoredWatch,
    now: number,
  ) {
    const { threadId } = watch;
    const since = now - HOUR;
    if (ownedBy(threadId).some(({ facts }) => (facts.warnedAt ?? 0) > since)) return;
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
      latestRunLimit: RECENT_RUNS,
    });
    const wakes = new Set(
      runs.flatMap(({ startedAt, userMessageId }) =>
        isWakeMessageId(userMessageId) &&
        startedAt !== null &&
        DateTime.toEpochMillis(startedAt) > since
          ? [userMessageId]
          : [],
      ),
    );
    if (wakes.size <= OFTEN_WAKES) return;
    yield* update(watch.id, (current) => warnOfOften(current, now, wakes.size));
  });

  /** Follows a wake the thread accepted until the agent has it. */
  const follow = Effect.fn("AwakesService.follow")(function* (
    watch: StoredWatch,
    delivery: Delivery,
  ) {
    const { threadId } = watch;
    const progress = yield* readProgress(threadId, wakeMessageId(watch.id, delivery.key));
    const now = yield* Clock.currentTimeMillis;
    const sendAgain = {
      accepted: false,
      attempt: (delivery.attempt ?? 0) + 1,
      runNow: undefined,
      letGo: undefined,
      unconfirmed: undefined,
    };
    switch (progress.type) {
      case "taken":
        yield* update(watch.id, (current) => settleDelivery(current, now, "taken"), "fired");
        yield* excuseWakes(threadId);
        yield* warnWhenOften(watch, now).pipe(Effect.ignore({ log: "Warn" }));
        return STEP_AGAIN;
      case "dropped":
        yield* update(watch.id, (current) => settleDelivery(current, now, "dropped"));
        return STEP_AGAIN;
      case "missing":
        yield* update(watch.id, (current) => updateWake(current, sendAgain));
        return STEP_AGAIN;
      case "failed":
        yield* sendAgainAfterFailure(watch, delivery, progress);
        return STEP_AGAIN;
      case "stopped": {
        const { thread } = yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [] });
        // A Stop leaves its mark on the thread and so does resuming it. An agent's interrupt does not.
        const markedByStop =
          thread.wakeStop != null && Date.parse(thread.wakeStop.stoppedAt) >= progress.requestedAt;
        const wait = { reason: "person", since: progress.endedAt, until: null, tries: 0 } as const;
        yield* update(watch.id, (current) =>
          updateWake(current, { ...sendAgain, wait: markedByStop ? undefined : wait }),
        );
        return STEP_AGAIN;
      }
      case "unconfirmed": {
        const wait = {
          reason: "person",
          since: progress.endedAt,
          until: null,
          tries: 0,
          cause: "unconfirmed",
        } as const;
        yield* update(watch.id, (current) =>
          updateWake(current, { ...sendAgain, unconfirmed: true, wait }),
        );
        return STEP_AGAIN;
      }
      case "starting":
        yield* endWait(watch.id);
        return PROMPT_ON_ITS_WAY;
      case "replaced":
        yield* endWait(watch.id);
        return NO_WAIT_LIMIT;
      case "held": {
        const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
          runIds: [progress.runId],
        });
        const [run] = runs;
        return run !== undefined && (wakeLeavesQueue(run) || watch.facts.movingTo !== undefined)
          ? yield* setAside(watch, delivery, run, thread)
          : yield* releaseLater(watch, delivery, progress.runId, "held");
      }
      case "queued": {
        if (watch.facts.movingTo !== undefined) {
          const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
            runIds: [progress.runId],
          });
          // A move waits for the turn to end, and a message queued behind it calls the move off.
          return runs[0] === undefined
            ? NO_WAIT_LIMIT
            : yield* setAside(watch, delivery, runs[0], thread);
        }
        const { runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
          runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
        });
        if (runs.length === 0) {
          return yield* releaseLater(watch, delivery, progress.runId, "idle");
        }
        yield* endWait(watch.id);
        return NO_WAIT_LIMIT;
      }
    }
  });

  /** Sends the wake, or returns how long something still keeps it back. */
  const sendWhenDue = Effect.fn("AwakesService.sendWhenDue")(function* (
    watch: StoredWatch,
    delivery: Delivery,
  ) {
    const { threadId } = watch;
    const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"], {
      latestRunLimit: RECENT_RUNS,
    });
    const progress = yield* readProgress(threadId, wakeMessageId(watch.id, delivery.key));
    // Sent before a restart that lost the note of it. Sending again would start a second turn.
    if (!hasLeftThread(progress)) {
      yield* update(watch.id, noteAccepted);
      return STEP_AGAIN;
    }
    const { wait } = delivery;
    // Noted here for one that a server stopped, or was replaced, before it could note as much.
    if (progress.type === "unconfirmed" && !delivery.unconfirmed && !delivery.letGo) {
      yield* waitFor(watch, delivery, { reason: "person", until: null, cause: "unconfirmed" });
      yield* update(watch.id, (current) => updateWake(current, { unconfirmed: true }));
      return STEP_AGAIN;
    }
    // Before any Stop, so that an agent that lifts its own does not send this one.
    if (isSetAside(delivery)) return NO_WAIT_LIMIT;
    if (isThreadBroken(ownedBy(threadId))) {
      return yield* waitFor(watch, delivery, {
        reason: "person",
        until: null,
        cause: "broken_thread",
      });
    }
    if (wait?.cause === "broken_thread") {
      yield* endWait(watch.id);
      return STEP_AGAIN;
    }
    if (stopHoldsWakes(thread)) return yield* waitFor(watch, delivery, stopWait(thread));
    yield* endStopWaits(threadId);
    const now = yield* Clock.currentTimeMillis;
    if (wait?.until != null && wait.until > now) return wait.until - now;
    // The turn of a wake set aside may have run until that was noted.
    const lastTurnEndedAt = Math.max(
      ...ownedBy(threadId).flatMap(({ facts: { lastTurnEndedAt: endedAt, pending } }) => [
        endedAt ?? Number.NEGATIVE_INFINITY,
        ...(pending[0]?.wait !== undefined && isSetAside(pending[0])
          ? [pending[0].wait.since]
          : []),
      ]),
    );
    if (Number.isFinite(lastTurnEndedAt) && delivery.runNow !== true) {
      const idleMs = idleMsSince(runs, lastTurnEndedAt, now);
      if (idleMs < IDLE_BETWEEN_WAKES) return IDLE_BETWEEN_WAKES - idleMs;
    }
    if (hasWakeSetAside(threadId)) {
      const { runs: open } = yield* threads.getThreadRecords(threadId, ["runs"], {
        runStatuses: [...ThreadManagementService.ACTIVE_RUN_STATUSES, "queued"],
      });
      if (open.some((run) => run.status !== "queued" || run.queueHeld !== true)) {
        return NO_WAIT_LIMIT;
      }
      const settledAt =
        SETTLE_AFTER_TURN +
        Math.max(
          ...runs.map(({ completedAt }) =>
            completedAt === null ? Number.NEGATIVE_INFINITY : DateTime.toEpochMillis(completedAt),
          ),
        );
      if (settledAt > now) return settledAt - now;
    }
    return yield* send(watch, delivery, progress.type === "unconfirmed");
  });

  /**
   * Lets go of wakes that waited for a person once one has written to the thread. Ending a Stop is
   * not enough: running one wake does that too, and says nothing about another.
   */
  const letGoOnceAsked = Effect.fnUntraced(function* (shell: OrchestrationV2ThreadShell) {
    const waiting = ownedBy(shell.id).flatMap(({ id, facts: { pending } }) =>
      pending[0]?.accepted !== true && pending[0]?.wait?.reason === "person"
        ? [{ id, since: pending[0].wait.since }]
        : [],
    );
    if (waiting.length === 0 || shell.latestUserAuthoredMessageAt == null) return;
    const spokeAt = DateTime.toEpochMillis(shell.latestUserAuthoredMessageAt);
    for (const { id, since } of waiting) {
      if (spokeAt <= since) continue;
      yield* update(id, (watch) => updateWake(watch, { wait: undefined, letGo: true }));
    }
  });

  /**
   * Shows what a watch has to say without a turn, whatever the thread is doing: a Stop or a busy
   * agent holds back wakes, and this is not one. A failed try never holds back a wake either.
   */
  const showNotices = Effect.fn("AwakesService.showNotices")(function* (watch: StoredWatch) {
    const { id, threadId, facts } = watch;
    if (facts.movingTo !== undefined) return;
    for (const { key, text, isWarning, tries = 0, until = 0 } of facts.notices) {
      const now = yield* Clock.currentTimeMillis;
      if (until > now) continue;
      const commandId = CommandId.make(`server:awakes:notice:${id}:${key}:${tries}`);
      const shown = yield* threads
        .dispatch({
          type: "message.record",
          commandId,
          threadId,
          messageId: noticeMessageId(id, key),
          text,
          delivery: { wake: "never", sender: { label: "Watch" } },
        })
        .pipe(Effect.result);
      if (Result.isSuccess(shown) || (yield* threads.hasAcceptedReceipt(commandId))) {
        const event = isWarning === true ? undefined : "fired";
        yield* update(id, (current) => settleNotice(current, key), event);
        continue;
      }
      yield* Effect.logWarning("A watch's notice was not shown", {
        watchId: id,
        cause: shown.failure,
      });
      const retry = { tries: tries + 1, until: now + delayAt(FAILED_WAKE_DELAYS, tries) };
      yield* update(id, (current) => retryNotice(current, key, retry));
    }
  });

  /** One step for a thread: at most one of its wakes is ever in the thread at a time. */
  const deliverNext = Effect.fn("AwakesService.deliverNext")(function* (lane: Lane) {
    const { threadId } = lane;
    const owned = ownedBy(threadId);
    if (!owned.some(owesThread)) return NO_WAIT_LIMIT;
    const thread = yield* readThread(threadId);
    const now = yield* Clock.currentTimeMillis;
    if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) {
      for (const { id } of owned.filter(owesThread)) {
        yield* update(id, (watch) => {
          const stop = stopEvent(thread, now);
          return stop === undefined ? watch : leaveThread(watch, stop);
        });
      }
      return NO_WAIT_LIMIT;
    }
    yield* noteMove(threadId, thread.handoff);
    yield* Effect.forEach(ownedBy(threadId), showNotices, { discard: true });
    yield* Effect.forEach(owned, withdrawCancelled, { discard: true });
    for (const { id, facts } of owned) {
      if (facts.turn === null) continue;
      const progress = yield* readProgress(threadId, MessageId.make(facts.turn));
      if (progress.type === "taken" && progress.endedAt === null) return NO_WAIT_LIMIT;
      const endedAt = progress.type === "taken" ? (progress.endedAt ?? now) : now;
      // A provider can start a turn and only then report that it dropped the prompt.
      const lost = progress.type !== "taken" && progress.type !== "dropped";
      const taken = facts.recent.at(-1)?.delivery;
      yield* update(id, (watch) =>
        lost && taken !== undefined
          ? reopenWake(watch, taken, reopenedBy(progress))
          : endTurn(watch, endedAt),
      );
    }
    yield* letGoOnceAsked(thread);
    const next = nextWake(ownedBy(threadId));
    if (next === undefined) return NO_WAIT_LIMIT;
    if (next.watch.facts.movingTo !== undefined && next.delivery.accepted !== true) {
      return NO_WAIT_LIMIT;
    }
    return next.delivery.accepted === true
      ? yield* follow(next.watch, next.delivery)
      : yield* sendWhenDue(next.watch, next.delivery);
  });

  /**
   * Only once the lane has settled: between its steps a wake can lose one wait for another. Returns
   * how long an alert that is not due yet still has to wait.
   */
  const noteAlert = Effect.fnUntraced(function* (threadId: ThreadId) {
    const waiting = ownedBy(threadId).filter((watch) => needsPersonFrom(watch) !== undefined);
    const from = waiting.flatMap((watch) => needsPersonFrom(watch) ?? []);
    // Nobody can run a wake while its thread moves, and the move's end looks at this again.
    const isMoving = waiting.some(({ facts }) => facts.movingTo !== undefined);
    const early = isMoving ? NO_WAIT_LIMIT : Math.min(...from) - (yield* Clock.currentTimeMillis);
    // One already given stands while anything waits for a person, or it would be given twice.
    const isEarly = from.length > 0 && early > 0 && (yield* wakeAlerts.get(threadId)) === undefined;
    yield* wakeAlerts.note(threadId, from.length > 0 && !isEarly);
    return isEarly ? early : NO_WAIT_LIMIT;
  });

  // Lives as long as the server, so its steps have the spans.
  const runLane = Effect.fnUntraced(function* (lane: Lane) {
    let failures = 0;
    while (true) {
      const noteFailure = (cause: unknown) =>
        Effect.logWarning("Wake delivery step failed", { threadId: lane.threadId, cause }).pipe(
          Effect.map(() => retryDelayMs(failures++)),
        );
      // Listens from before the step reads anything, or a prompt that lands during it is missed.
      lane.awaitsPrompt = true;
      const step = yield* deliverNext(lane).pipe(
        lane.lock.withPermits(1),
        Effect.map((wait) => {
          failures = 0;
          return wait;
        }),
        Effect.catch(noteFailure),
        // A defect must not end the lane: its thread would never be woken again.
        Effect.catchDefect(noteFailure),
      );
      if (step === STEP_AGAIN) continue;
      const alertMs = yield* noteAlert(lane.threadId);
      lane.awaitsPrompt = step === PROMPT_ON_ITS_WAY;
      const waitMs = Math.min(alertMs, step === PROMPT_ON_ITS_WAY ? NO_WAIT_LIMIT : step);
      const signalled = Queue.take(lane.signal);
      yield* ownedBy(lane.threadId).some(owesThread)
        ? signalled.pipe(Effect.timeoutOption(Math.min(waitMs, MAX_SLEEP_MS)))
        : signalled;
    }
  });

  const laneFor = Effect.fnUntraced(function* (threadId: ThreadId) {
    const lane: Lane = {
      threadId,
      signal: yield* Queue.sliding<void>(1),
      lock: yield* Semaphore.make(1),
      awaitsPrompt: false,
    };
    const current = lanes.get(threadId) ?? lane;
    lanes.set(threadId, current);
    return current;
  });

  const wakeLane = Effect.fnUntraced(function* (threadId: ThreadId) {
    const lane = yield* laneFor(threadId);
    yield* Queue.offer(lane.signal, undefined);
    yield* FiberMap.run(laneFibers, threadId, withoutParentSpan(runLane(lane)), {
      onlyIfMissing: true,
    });
  });

  const followThread = (event: OrchestrationV2DomainEvent) => {
    const lane = lanes.get(event.threadId);
    const matters =
      event.type === "run.updated" ||
      event.type.startsWith("thread.") ||
      (event.type === "provider-turn.updated" && lane?.awaitsPrompt === true);
    return lane === undefined || !matters ? Effect.void : Queue.offer(lane.signal, undefined);
  };

  const tick = Effect.fn("AwakesService.tick")(function* (watch: StoredWatch, now: number) {
    // The event that a move began can be missed.
    yield* noteMove(watch.threadId, (yield* readThread(watch.threadId))?.handoff);
    if (watches.get(watch.id)?.facts.movingTo !== undefined) return;
    // A check can still run when its thread starts to move, and then what it says no longer counts.
    const change = (next: (current: StoredWatch) => StoredWatch) =>
      update(watch.id, (current) =>
        current.facts.movingTo === undefined ? next(current) : current,
      );
    /** One tick, which ends a pause unless a check that is due still did not run. */
    const moveOn =
      (event: Extract<WatchEvent, { readonly type: "TICK" }>) => (current: StoredWatch) => {
        const next = applyEvent(current, event);
        return event.results.length > 0 || dueChecks(next, event.at).length === 0
          ? resumeWatch(next)
          : next;
      };
    const { expiresAt } = watch.definition;
    const expires = expiresAt !== null && expiresAt <= now;
    if (expires && isBehindDeadline(watch)) {
      return yield* change(moveOn({ type: "TICK", at: expiresAt, results: [] }));
    }
    const checks = expires ? lastChecks(watch) : dueChecks(watch, now);
    const outcomes = yield* Effect.forEach(
      checks,
      (check) => runCheck(check, watch.threadId, expires ? null : expiresAt, expires),
      { concurrency: "unbounded" },
    );
    const results = outcomes.flatMap(({ result }) => (result === undefined ? [] : [result]));
    const instead = outcomes.find((outcome) => outcome.instead !== undefined)?.instead;
    const at = yield* Clock.currentTimeMillis;
    if (expires) {
      // One that is paused by now runs out as such, whatever its command would have said.
      return yield* change((current) =>
        applyEvent(
          instead === undefined && results.length > 0
            ? resumeWatch(current)
            : (instead?.(current) ?? current),
          { type: "EXPIRE", at, results },
        ),
      );
    }
    // What did run still counts, and the rest stays due.
    if (instead !== undefined && results.length === 0) return yield* change(instead);
    // A check can be out past the deadline, as when the host sleeps. Timers must not run on past it.
    const until = Math.min(at, expiresAt ?? Number.POSITIVE_INFINITY);
    yield* change(moveOn({ type: "TICK", at: until, results }));
  });

  const checkMove = (threadId: ThreadId) =>
    readThread(threadId).pipe(
      Effect.flatMap((thread) => noteMove(threadId, thread?.handoff)),
      Effect.ignore({ log: "Warn" }),
    );

  // One fiber lives as long as its watch checks, so a span here would never end; ticks have theirs.
  const runWatch = Effect.fnUntraced(function* (watchId: string) {
    let attempts = 0;
    while (true) {
      const watch = watches.get(watchId);
      if (watch === undefined || watch.status !== "active") return;
      const now = yield* Clock.currentTimeMillis;
      const waitMs = wakeAt(watch) - now;
      if (waitMs > 0) {
        // The event that ends a move resumes the watch. This is for one that was missed.
        if (watch.facts.movingTo !== undefined) yield* checkMove(watch.threadId);
        yield* Effect.sleep(Math.min(waitMs, MAX_SLEEP_MS));
        continue;
      }
      const noteFailure = (cause: unknown) =>
        Effect.logWarning("Watch check failed", { watchId, attempts, cause }).pipe(Effect.as(true));
      const failed = yield* tick(watch, now).pipe(
        Effect.as(false),
        Effect.catch(noteFailure),
        // A defect must not end the fiber: the watch would look active and never run again.
        Effect.catchDefect(noteFailure),
      );
      if (!failed) {
        attempts = 0;
        const ticked = watches.get(watchId);
        if (ticked?.status === "active" && ticked.facts.paused !== undefined) {
          yield* Effect.sleep(pausedForMs(ticked, yield* Clock.currentTimeMillis));
        }
        continue;
      }
      attempts += 1;
      if (attempts >= MAX_CHECK_ATTEMPTS) {
        attempts = 0;
        const at = yield* Clock.currentTimeMillis;
        const message = `its check could not run ${MAX_CHECK_ATTEMPTS} times in a row. Check that its folder still exists, that it needs less than 1 GB of memory, and that this server can start commands. The server's log says what went wrong.`;
        yield* update(watchId, (current) =>
          applyEvent(current, { type: "FAIL", at, message }),
        ).pipe(Effect.ignore({ log: "Warn" }));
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
    const reject = (problem: string) =>
      new AwakesArmRejectedError({ threadId: thread.id, problem });
    const checkTimeoutMs = inMs(input.checkTimeoutSeconds) ?? DEFAULT_CHECK_TIMEOUT_MS;
    const timeoutMs = inMs(input.timeoutSeconds);
    const expiresAt = timeoutMs === undefined ? null : now + timeoutMs;
    const intervalSeconds = input.action === "machine" ? undefined : input.intervalSeconds;
    const intervalMs = inMs(intervalSeconds);
    if (intervalMs !== undefined && timeoutMs !== undefined && intervalMs > timeoutMs) {
      return yield* reject(
        `\`intervalSeconds\` (${intervalSeconds}) is longer than \`timeoutSeconds\` (${input.timeoutSeconds}), so the watch would end before its first interval. Both are in seconds.`,
      );
    }
    switch (input.action) {
      case "start":
        return {
          kind: "until",
          command: input.condition,
          cwd: yield* resolveCwd(thread, input.cwd),
          checkTimeoutMs,
          intervalMs: intervalMs ?? DEFAULT_INTERVAL_MS,
          expiresAt,
          wake: input.wake ?? "agent",
          instruction: input.instruction ?? null,
        };
      case "repeat":
        if (intervalMs === undefined || intervalMs < AWAKES_LIMITS.minRepeatIntervalMs) {
          return yield* reject(
            `A repeat watch needs \`intervalSeconds\` of at least ${AWAKES_LIMITS.minRepeatIntervalMs / 1_000}.`,
          );
        }
        return {
          kind: "repeat",
          gate:
            input.condition === undefined
              ? null
              : {
                  command: input.condition,
                  cwd: yield* resolveCwd(thread, input.cwd),
                  checkTimeoutMs,
                },
          intervalMs,
          expiresAt,
          first: input.immediate === true ? "now" : "afterInterval",
          instruction: input.instruction,
        };
      case "machine": {
        const problem = machineProblem(input.definition);
        if (problem !== undefined) return yield* reject(`Invalid \`definition\`. ${problem}.`);
        return {
          kind: "machine",
          machine: input.definition,
          cwd:
            Object.keys(input.definition.sensors).length === 0
              ? ""
              : yield* resolveCwd(thread, input.cwd),
          checkTimeoutMs,
          expiresAt,
        };
      }
    }
  });

  const sessionThatArms = Effect.fnUntraced(
    function* (threadId: ThreadId, nativeSessionId: string | undefined) {
      const { runs, providerThreads } = yield* threads.getThreadRecords(
        threadId,
        ["runs", "providerThreads"],
        { runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES },
      );
      // Without the provider's word, the running turn is the best guess.
      return nativeSessionId === undefined
        ? ThreadManagementService.latestActiveRun({ runs })?.providerThreadId
        : providerThreads.find(
            (row) => row.ownerNodeId === null && row.nativeThreadRef?.nativeId === nativeSessionId,
          )?.id;
    },
    // The watch still wakes the conversation, so not knowing refuses nobody.
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not tell which session armed a watch", { threadId, cause }).pipe(
            Effect.as(null),
          ),
        ),
      ),
  );

  const arm: AwakesService["Service"]["arm"] = Effect.fn("AwakesService.arm")(
    function* (threadId, input, caller) {
      const refusal = awakesRefusal(threadId, input.action) ?? secretRefusal(input);
      if (refusal !== undefined) {
        return yield* new AwakesArmRejectedError({ threadId, problem: refusal });
      }
      const thread = yield* readThread(threadId);
      if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) {
        return yield* new AwakesArmRejectedError({
          threadId,
          problem: "A watch needs a live thread to wake.",
        });
      }
      const delegated = delegatedRefusal(thread);
      if (delegated !== undefined) {
        return yield* new AwakesArmRejectedError({ threadId, problem: delegated });
      }
      const now = yield* Clock.currentTimeMillis;
      const definition = yield* define(thread, input, now);
      const armedBy = yield* sessionThatArms(threadId, caller?.nativeSessionId);
      const uuid = yield* random.uuidV4().pipe(Effect.orDie);
      const watch = createWatch(
        {
          id: `awake-${uuid}`,
          threadId,
          projectId: thread.projectId,
          label: input.label,
          definition,
          ...(armedBy == null ? {} : { armedBy }),
        },
        now,
      );
      yield* prune().pipe(Effect.ignore({ log: "Warn" }));
      yield* commit(watch, "armed").pipe(writeLock.withPermits(1));
      yield* noteMove(threadId, thread.handoff);
      yield* startFiber(watch.id);
      return recordOf(yield* find(watch.id).pipe(Effect.orDie));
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
      // An ended watch whose wake still waits is the only place that wake shows.
      watches: (includeCompleted === true ? scoped : scoped.filter(isUnfinished))
        .toSorted((left, right) => right.createdAt - left.createdAt)
        .map(recordOf),
      activeCount: active.length,
      observedAt,
    };
  });

  const find = Effect.fnUntraced(function* (watchId: string) {
    const watch = watches.get(watchId);
    return watch ?? (yield* new AwakesWatchNotFoundError({ watchId }));
  });

  const get: AwakesService["Service"]["get"] = Effect.fn("AwakesService.get")(function* (watchId) {
    return recordOf(yield* find(watchId));
  });

  /** The watch as the thread has it now: a wake the agent already took is no longer owed. */
  const settled = Effect.fnUntraced(function* (watchId: string) {
    const watch = yield* find(watchId);
    const [owed] = watch.facts.pending;
    if (owed === undefined) return watch;
    const progress = yield* readProgress(watch.threadId, wakeMessageId(watchId, owed.key)).pipe(
      // Not knowing must not block a cancel; the withdrawal looks again.
      Effect.orElseSucceed((): WakeProgress => ({ type: "missing" })),
    );
    if (progress.type !== "taken") return watch;
    const now = yield* Clock.currentTimeMillis;
    yield* update(watchId, (current) => settleDelivery(current, now, "taken"), "fired");
    yield* excuseWakes(watch.threadId);
    return yield* find(watchId);
  });

  const end = Effect.fnUntraced(function* (
    watchId: string,
    type: "COMPLETE" | "CANCEL",
    { wakeOnly = false, byPerson = false } = {},
  ) {
    const { threadId } = yield* find(watchId);
    const lane = yield* laneFor(threadId);
    // Between two delivery steps, so what it reads of the wake is what the thread has.
    const ended = yield* Effect.gen(function* () {
      const watch = yield* settled(watchId);
      if (wakeOnly && watch.facts.pending.length === 0) {
        return yield* new AwakesWakeNotWaitingError({ watchId });
      }
      const mayEnd =
        watch.status === "active" || (type === "CANCEL" && watch.facts.pending.length > 0);
      if (!mayEnd) return yield* new AwakesWatchNotActiveError({ watchId, status: watch.status });
      const at = yield* Clock.currentTimeMillis;
      yield* update(watchId, (current) =>
        wakeOnly && (current.status === "active" || current.facts.pending.length > 1)
          ? dropWake(current, at)
          : endWatch(current, { type, at }),
      );
      // The lane tries again if this fails, since the withdrawal is saved with the ending.
      yield* withdrawCancelled(yield* find(watchId)).pipe(Effect.ignore({ log: "Warn" }));
      if (byPerson && watch.facts.pending.length > 0) yield* excuseWakes(threadId);
      return recordOf(yield* find(watchId));
    }).pipe(lane.lock.withPermits(1));
    // Stops a check still running for a watch that has ended.
    if (ended.status !== "active") yield* FiberMap.remove(fibers, watchId);
    return ended;
  });

  const run: AwakesService["Service"]["run"] = Effect.fn("AwakesService.run")(function* (watchId) {
    const { threadId } = yield* find(watchId);
    const lane = yield* laneFor(threadId);
    return yield* Effect.gen(function* () {
      const [owed] = (yield* settled(watchId)).facts.pending;
      if (owed === undefined) return yield* new AwakesWakeNotWaitingError({ watchId });
      const { movingTo } = (yield* find(watchId)).facts;
      if (movingTo !== undefined) {
        const problem = `This thread is moving to ${movingTo}, so nothing can start here.`;
        return yield* new AwakesWakeRefusedError({ watchId, problem });
      }
      const progress =
        owed.accepted === true
          ? yield* readProgress(threadId, wakeMessageId(watchId, owed.key)).pipe(
              Effect.orElseSucceed(() => undefined),
            )
          : undefined;
      // The lane's next step would note this, and then ask for the person who just acted.
      const hasLeft = progress !== undefined && hasLeftThread(progress);
      yield* threads
        .dispatch({
          type: "thread.wakes.resume",
          commandId: yield* systemCommandId("run"),
          threadId,
          ...(progress?.type === "held" ? { runId: progress.runId } : {}),
        })
        .pipe(
          Effect.tapError((cause) => Effect.logWarning("A waiting wake did not run", { cause })),
          Effect.mapError(
            (cause) =>
              new AwakesWakeRefusedError({
                watchId,
                problem: userFacingDispatchErrorMessage(cause) ?? "Its thread could not resume.",
              }),
          ),
        );
      yield* endStopWaits(threadId);
      yield* excuseWakes(threadId);
      if (owed.accepted === true) yield* endWait(watchId);
      yield* update(watchId, (watch) =>
        owed.accepted === true && !hasLeft
          ? watch
          : updateWake(watch, {
              ...(hasLeft ? { accepted: false, attempt: (owed.attempt ?? 0) + 1 } : {}),
              wait: undefined,
              runNow: true,
              letGo: true,
            }),
      );
      return recordOf(yield* find(watchId));
    }).pipe(lane.lock.withPermits(1));
  });

  const movingOut: AwakesService["Service"]["movingOut"] = Effect.fn("AwakesService.movingOut")(
    function* (threadId, label) {
      const lane = yield* laneFor(threadId);
      // After any send under way, or a wake could reach this thread and be reported to the other.
      return yield* Effect.gen(function* () {
        yield* noteMove(threadId, { state: "departing", label });
        // The agent can have a wake that is not noted yet, and must not hear there that it never came.
        for (const { id } of ownedBy(threadId)) {
          yield* settled(id).pipe(Effect.catchTags({ AwakesWatchNotFoundError: Effect.die }));
        }
        return moveReport(ownedBy(threadId));
      }).pipe(lane.lock.withPermits(1));
    },
  );

  if (isAwakesEnabled()) {
    yield* store.load.pipe(
      Effect.map((saved) => {
        for (const watch of saved) watches.set(watch.id, watch);
      }),
      Effect.andThen(prune()),
      Effect.ignore({ log: "Warn" }),
    );
    yield* threads.streamReactorEvents("lifecycle").pipe(
      Stream.runForEach((event) =>
        (event.type === "thread.metadata-updated"
          ? noteMove(event.threadId, event.payload.handoff).pipe(Effect.ignore({ log: "Warn" }))
          : Effect.void
        ).pipe(Effect.andThen(followThread(event))),
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Watches lost the event stream", { cause }),
      ),
      // Lanes also look once a minute, so a gap here only delays them.
      Effect.andThen(Effect.sleep(RETRY_BASE_MS)),
      Effect.forever,
      withoutParentSpan,
      Effect.forkScoped,
    );
    yield* wakePrompts.takenIn.pipe(
      Stream.runForEach((threadId) => {
        const lane = lanes.get(threadId);
        return lane === undefined ? Effect.void : Queue.offer(lane.signal, undefined);
      }),
      withoutParentSpan,
      Effect.forkScoped,
    );
    /** A power cut can lose the thread's last saves but not the watch's note of a finished wake. */
    const reopenLostWakes = Effect.fnUntraced(function* (watch: StoredWatch) {
      const since = (yield* Clock.currentTimeMillis) - RECENT_WAKES_MS;
      for (const { delivery, at } of watch.facts.recent) {
        if (at < since) continue;
        const progress = yield* readProgress(watch.threadId, wakeMessageId(watch.id, delivery.key));
        if (progress.type === "taken" || progress.type === "dropped") continue;
        yield* update(watch.id, (current) => reopenWake(current, delivery, reopenedBy(progress)));
      }
    });
    /** A server from before notices sent them as wakes. Any the thread has goes on as one. */
    const showOldNotices = Effect.fnUntraced(function* (watch: StoredWatch) {
      for (const delivery of watch.facts.pending.filter(isOldNotice)) {
        const messageId = wakeMessageId(watch.id, delivery.key);
        if ((yield* readProgress(watch.threadId, messageId)).type !== "missing") continue;
        yield* update(watch.id, (current) => showInstead(current, delivery));
      }
    });
    // Startup recovery decides what became of unstarted runs, so watches wait for it.
    yield* forkParked(
      Effect.gen(function* () {
        for (const watch of watches.values()) {
          yield* reopenLostWakes(watch).pipe(Effect.ignore({ log: "Warn" }));
          yield* showOldNotices(watch).pipe(Effect.ignore({ log: "Warn" }));
        }
        // After recovery, which reads these. An old one still owed says not to send it by itself.
        const owed = [...watches.values()].flatMap(({ id, facts }) =>
          facts.pending.map(({ key }) => wakeMessageId(id, key)),
        );
        yield* wakePrompts
          .prune((yield* Clock.currentTimeMillis) - RETAIN_ENDED_MS, new Set(owed))
          .pipe(Effect.ignore({ log: "Warn" }));
        const waiting = [...watches.values()].filter((watch) => isUnfinished(watch));
        for (const threadId of new Set(waiting.map((watch) => watch.threadId))) {
          yield* checkMove(threadId);
        }
        for (const watch of watches.values()) {
          if (watch.status === "active") yield* startFiber(watch.id);
          if (owesThread(watch)) yield* wakeLane(watch.threadId);
        }
        for (const { threadId } of yield* wakeAlerts.all) {
          if (!lanes.has(threadId)) yield* noteAlert(threadId);
        }
      }),
    );
  }

  return AwakesService.of({
    arm,
    list,
    get,
    complete: Effect.fn("AwakesService.complete")((watchId) => end(watchId, "COMPLETE")),
    cancel: Effect.fn("AwakesService.cancel")((watchId, options) =>
      end(watchId, "CANCEL", options),
    ),
    run,
    movingOut,
  });
});

/** Without its store, so a test can watch what is saved. */
export const layerWithoutStore = Layer.effect(AwakesService, make);

export const layer = layerWithoutStore.pipe(
  Layer.provide(Layer.mergeAll(AwakesStore.layer, WakePrompts.layer, WakeAlerts.layer)),
);
