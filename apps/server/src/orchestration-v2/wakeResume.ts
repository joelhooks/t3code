import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2InternalCommand,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { IdAllocatorV2 } from "@t3tools/provider-core/server/IdAllocator";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Ref from "effect/Ref";

import { isWakeMessageId, WAKE_PAUSED_TITLE, WAKE_SET_ASIDE_TITLE } from "../awakes/wakeMessage.ts";
import type { ProjectionRecordFilter, ProjectionStoreV2 } from "./ProjectionStore.ts";
import {
  holdMayEndItself,
  releaseQueuedRun,
  wakeLeavesQueue,
  wakesResumed,
  wakesResumedByRun,
} from "./QueueHold.ts";

export interface WakeResumeHandlerDeps<
  EmitError,
  DispatchError,
  LoadProjectionError,
  AwaitsRestartError,
  StartNextQueuedRunError,
> {
  readonly projectionStore: Pick<ProjectionStoreV2["Service"], "getThreadRecords">;
  readonly idAllocator: Pick<IdAllocatorV2["Service"], "derive">;
  readonly emit: (
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    command: OrchestrationV2ServerCommand,
  ) => <Event extends OrchestrationV2DomainEvent>(
    event: Omit<Event, "id">,
  ) => Effect.Effect<Event, EmitError>;
  readonly mapDispatchError: (
    command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, DispatchError, R>;
  readonly failDispatch: (
    command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
    cause: string | undefined,
  ) => DispatchError;
  readonly loadProjectionForCommand: (
    command: OrchestrationV2ServerCommand,
    fields: ReadonlyArray<"runs">,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<Pick<OrchestrationV2ThreadProjection, "thread" | "runs">, LoadProjectionError>;
  readonly worktreeSetupPending: (
    projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
  ) => boolean;
  readonly awaitsRestartContinuation: (
    run: OrchestrationV2Run,
  ) => Effect.Effect<boolean, AwaitsRestartError>;
  readonly startNextQueuedRun: (
    threadId: ThreadId,
  ) => Effect.Effect<unknown, StartNextQueuedRunError>;
}

export function makeWakeResumeHandlers<
  EmitError,
  DispatchError,
  LoadProjectionError,
  AwaitsRestartError,
  StartNextQueuedRunError,
>(
  deps: WakeResumeHandlerDeps<
    EmitError,
    DispatchError,
    LoadProjectionError,
    AwaitsRestartError,
    StartNextQueuedRunError
  >,
) {
  /**
   * Ends a Stop for the thread's wakes, in its queue or not. Other held messages stay held, and so
   * does a wake that `releases` leaves out.
   */
  const resumeWakes = Effect.fn("Orchestrator.resumeWakes")(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">;
    readonly now: DateTime.Utc;
    readonly releases?: (run: OrchestrationV2Run) => boolean;
  }) {
    const { projection, now, releases = () => true } = input;
    const emitEvent = deps.emit(input.events, input.command);
    const thread = wakesResumed(projection.thread, now);
    if (thread !== projection.thread) {
      yield* emitEvent({
        type: "thread.metadata-updated",
        threadId: thread.id,
        occurredAt: now,
        payload: thread,
      });
    }
    const runs = projection.runs.map((run) =>
      run.status === "queued" &&
      run.queueHeld === true &&
      isWakeMessageId(run.userMessageId) &&
      releases(run)
        ? releaseQueuedRun(run)
        : run,
    );
    for (const [index, run] of runs.entries()) {
      if (run === projection.runs[index]) continue;
      yield* emitEvent({
        type: "run.updated",
        threadId: thread.id,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: run,
      });
    }
    return { thread, runs };
  });

  const dispatchWakesResume = Effect.fn("Orchestrator.dispatchWakesResume")(function* (
    command: Extract<OrchestrationV2InternalCommand, { readonly type: "thread.wakes.resume" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* deps.loadProjectionForCommand(command, ["runs"], {
      runStatuses: ["queued", "failed", "interrupted"],
    });
    const refusal =
      projection.thread.archivedAt !== null || projection.thread.deletedAt !== null
        ? "Its thread is archived or deleted."
        : deps.worktreeSetupPending(projection)
          ? "Retry worktree setup or choose a workspace before running it."
          : undefined;
    if (refusal !== undefined) {
      return yield* Effect.fail(deps.failDispatch(command, refusal));
    }
    const now = yield* DateTime.now;
    const { thread } = yield* resumeWakes({
      command,
      events,
      projection,
      now,
      releases: (run) => run.id === command.runId || run.queueHoldReason === "stop",
    });
    // Always an event: a command without one ends before it starts the queue, which can be idle
    // with a wake.
    yield* deps.emit(
      events,
      command,
    )({
      type: "thread.metadata-updated",
      threadId: thread.id,
      occurredAt: now,
      payload: wakesResumedByRun(thread, now),
    });
  });

  /**
   * What goes with taking a held wake out of the queue: a note on its run, which tells its watch
   * that nobody dropped it, and an end to holds that messages only took on by arriving behind it.
   */
  const noteWakeSetAside = Effect.fn("Orchestrator.noteWakeSetAside")(function* (
    command: Extract<OrchestrationV2InternalCommand, { readonly type: "queued-wake.set-aside" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const { thread, runs } = yield* deps.loadProjectionForCommand(command, ["runs"], {
      runStatuses: ["queued"],
    });
    const run = runs.find((candidate) => candidate.id === command.runId);
    const isMoving = thread.handoff?.state === "pending" || thread.handoff?.state === "departing";
    if (
      run?.status !== "queued" ||
      (!isMoving && !wakeLeavesQueue(run)) ||
      !isWakeMessageId(run.userMessageId)
    ) {
      return yield* Effect.fail(
        deps.failDispatch(command, `Run ${command.runId} is not a wake that leaves the queue.`),
      );
    }
    const now = yield* DateTime.now;
    const emitEvent = deps.emit(events, command);
    const id = deps.idAllocator.derive.runSignalTurnItem({
      runId: run.id,
      signal: "server-recovery",
    });
    const { turnItems } = yield* deps.projectionStore
      .getThreadRecords(thread.id, ["turnItems"], {
        turnItemRunIds: [run.id],
        turnItemTypes: ["system_notice"],
      })
      .pipe(deps.mapDispatchError(command));
    const [paused] = turnItems.flatMap((item) =>
      item.type === "system_notice" && item.title === WAKE_PAUSED_TITLE ? [item] : [],
    );
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: thread.id,
      runId: run.id,
      ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: {
        id,
        threadId: thread.id,
        runId: run.id,
        nodeId: run.rootNodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        startedAt: now,
        completedAt: now,
        type: "system_notice",
        level: "info",
        message: "A wake left the queue, and its watch kept it.",
        ...paused,
        title: WAKE_SET_ASIDE_TITLE,
        updatedAt: now,
      },
    });
    const held = runs.filter((other) => other !== run && other.queueHeld === true);
    if (held.some((other) => other.queueHoldReason !== "joined")) return;
    for (const other of held) {
      yield* emitEvent({
        type: "run.updated",
        threadId: thread.id,
        runId: other.id,
        providerInstanceId: other.providerInstanceId,
        occurredAt: now,
        payload: releaseQueuedRun(other),
      });
    }
  });

  const dispatchQueuedRunRelease = Effect.fn("Orchestrator.dispatchQueuedRunRelease")(function* (
    command: Extract<OrchestrationV2InternalCommand, { readonly type: "queued-run.release" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* deps.loadProjectionForCommand(command, ["runs"], {
      runStatuses: ["queued", "failed", "interrupted"],
    });
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    const refusal =
      run?.status !== "queued"
        ? `Run ${command.runId} is not queued.`
        : run.queueHeld === true && !holdMayEndItself(run)
          ? `Run ${command.runId} is held until a person resumes the queue.`
          : deps.worktreeSetupPending(projection)
            ? "Retry worktree setup or choose a workspace before resuming the queue."
            : undefined;
    if (run === undefined || refusal !== undefined) {
      return yield* Effect.fail(deps.failDispatch(command, refusal));
    }
    yield* deps.emit(
      events,
      command,
    )({
      type: "run.updated",
      threadId: command.threadId,
      runId: run.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: yield* DateTime.now,
      payload: releaseQueuedRun(run),
    });
  });

  const startQueueAfterWakeResume = Effect.fn("Orchestrator.startQueueAfterWakeResume")(function* (
    command: Extract<
      OrchestrationV2InternalCommand,
      { readonly type: "queued-run.release" | "queued-wake.set-aside" | "thread.wakes.resume" }
    >,
  ) {
    const { runs } = yield* deps.projectionStore
      .getThreadRecords(command.threadId, ["runs"], {
        runStatuses: ["queued"],
        includeLatestExecutedRun: true,
      })
      .pipe(deps.mapDispatchError(command));
    const latest = latestExecutedRun(runs);
    // The continuation of a turn the restart cut goes first, and its end starts the queue.
    if (
      latest === null ||
      !(yield* deps.awaitsRestartContinuation(latest).pipe(deps.mapDispatchError(command)))
    ) {
      yield* deps.mapDispatchError(command)(deps.startNextQueuedRun(command.threadId));
    }
  });

  return {
    resumeWakes,
    dispatchWakesResume,
    noteWakeSetAside,
    dispatchQueuedRunRelease,
    startQueueAfterWakeResume,
  };
}
