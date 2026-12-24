import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2InternalCommand,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Ref from "effect/Ref";

import { isWakeMessageId } from "../awakes/wakeMessage.ts";
import type { ProjectionRecordFilter, ProjectionStoreV2 } from "./ProjectionStore.ts";
import { holdMayEndItself, releaseQueuedRun, wakesResumed } from "./QueueHold.ts";

export interface WakeResumeHandlerDeps<
  EmitError,
  DispatchError,
  LoadProjectionError,
  AwaitsRestartError,
  StartNextQueuedRunError,
> {
  readonly projectionStore: Pick<ProjectionStoreV2["Service"], "getThreadRecords">;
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
  /** Ends a Stop for the thread's wakes, in its queue or not. Other held messages stay held. */
  const resumeWakes = Effect.fn("Orchestrator.resumeWakes")(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">;
    readonly now: DateTime.Utc;
  }) {
    const { projection, now } = input;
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
      run.status === "queued" && run.queueHeld === true && isWakeMessageId(run.userMessageId)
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
    const { thread } = yield* resumeWakes({ command, events, projection, now });
    if (thread === projection.thread) {
      // A command without events ends before it starts the queue, which can be idle with a wake.
      yield* deps.emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: thread.id,
        occurredAt: now,
        payload: thread,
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
      { readonly type: "queued-run.release" | "thread.wakes.resume" }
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
    dispatchQueuedRunRelease,
    startQueueAfterWakeResume,
  };
}
