import type { MessageId, RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isDeliveredProviderTurn,
  ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
  ProjectionRecords,
} from "./ProjectionStore.ts";

export type GetThreadRecords<E> = <K extends ProjectionRecordField>(
  threadId: ThreadId,
  fields: ReadonlyArray<K>,
  filter?: ProjectionRecordFilter,
) => Effect.Effect<ProjectionRecords<K>, E>;

/** Webhooks also carry a task id, but only direct occurrences have an outcome watch that retries. */
export function directScheduledRunTime(taskId: ScheduledTaskId, messageId: MessageId) {
  const prefix = `scheduled-task-message:${taskId}:`;
  if (!messageId.startsWith(prefix)) return undefined;
  const match = /^(\d+):(?:scheduled|manual)$/.exec(messageId.slice(prefix.length));
  return match ? Number(match[1]) : undefined;
}

/** Other refused messages, including mail from agents, still need the handoff for delivery. */
export const scheduledRetryRefusals = Effect.fn("BackgroundWorkRefusal.scheduledRetries")(
  function* <E>(
    read: GetThreadRecords<E>,
    threadId: ThreadId,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    const candidates = runs.filter(
      (run) => run.status === "failed" && run.userMessageId.startsWith("scheduled-task-message:"),
    );
    if (candidates.length === 0) return new Set<RunId>();
    const { messages } = yield* read(threadId, ["messages"], {
      messageIds: candidates.map((run) => run.userMessageId),
    });
    const direct = new Set(
      messages
        .filter(
          (message) =>
            message.role === "user" &&
            message.scheduledTaskId !== undefined &&
            directScheduledRunTime(message.scheduledTaskId, message.id) !== undefined,
        )
        .map((message) => message.id),
    );
    return yield* backgroundWorkRefusals(
      read,
      threadId,
      candidates.filter((run) => direct.has(run.userMessageId)),
    );
  },
);

/** A failed start can have a startedAt. Only skip it with complete evidence across all attempts. */
export const backgroundWorkRefusals = Effect.fn("BackgroundWorkRefusal.read")(function* <E>(
  read: GetThreadRecords<E>,
  threadId: ThreadId,
  runs: ReadonlyArray<OrchestrationV2Run>,
) {
  const refused = new Set<RunId>();
  const failed = runs.filter(
    (run) =>
      run.status === "failed" &&
      run.restartContinuationOfRunId === undefined &&
      run.manualContinuationOfRunId === undefined &&
      run.usageLimitContinuationOfRunId === undefined &&
      run.activeAttemptId !== null,
  );
  if (failed.length === 0) return refused;
  const { thread, turnItems } = yield* read(threadId, ["turnItems"], {
    turnItemRunIds: failed.map((run) => run.id),
    turnItemTypes: ["error", "run_interrupt_request"],
  });
  const candidates = failed.filter(
    (run) =>
      (thread.wakeStop == null ||
        Date.parse(thread.wakeStop.stoppedAt) < DateTime.toEpochMillis(run.requestedAt)) &&
      latestRootProviderFailure(run, turnItems)?.code ===
        ORCHESTRATION_V2_BACKGROUND_WORK_RUNNING_CODE &&
      !turnItems.some((item) => item.runId === run.id && item.type === "run_interrupt_request"),
  );
  if (candidates.length === 0) return refused;
  // The startup projection omits ended attempts and turns, including ones replaced by a steer.
  const { attempts } = yield* read(threadId, ["attempts"]);
  const byRun = Map.groupBy(attempts, (attempt) => attempt.runId);
  const { providerTurns } = yield* read(threadId, ["providerTurns"], {
    providerTurnAttemptIds: candidates.flatMap(
      (run) => byRun.get(run.id)?.map(({ id }) => id) ?? [],
    ),
  });
  for (const run of candidates) {
    const own = byRun.get(run.id);
    const last = own?.at(-1);
    if (
      !own ||
      !last ||
      last.id !== run.activeAttemptId ||
      last.status !== "failed" ||
      last.rootNodeId !== run.rootNodeId ||
      last.providerThreadId !== run.providerThreadId
    )
      continue;
    if (
      own.every(
        (attempt, index) =>
          attempt.attemptOrdinal === index + 1 &&
          (attempt.providerTurnId === null ||
            providerTurns.some(
              (turn) => turn.runAttemptId === attempt.id && turn.id === attempt.providerTurnId,
            )) &&
          !providerTurns.some(
            (turn) => turn.runAttemptId === attempt.id && isDeliveredProviderTurn(turn),
          ),
      )
    ) {
      refused.add(run.id);
    }
  }
  return refused;
});
