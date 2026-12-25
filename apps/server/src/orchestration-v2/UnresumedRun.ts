import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CUT_BY_RESTART_ERROR_CODE,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { isNativeMaintenanceCommand } from "./CommandPolicy.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";
import {
  cancelledBeforeStart,
  isRestartNoteSource,
  restartContinuationBlockReason,
} from "./RestartBackgroundNote.ts";

/**
 * Recovery ends a cut run as cancelled because a continuation will explain it. When none came,
 * these events end it as a failure instead, unless a person already set the work aside.
 */
export const unresumedRunEvents = Effect.fn("UnresumedRun.unresumedRunEvents")(function* (input: {
  readonly projections: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "getThreadRecords" | "hasRunInterruptRequest"
  >;
  readonly ids: Pick<IdAllocator.IdAllocatorV2["Service"], "derive">;
  readonly threadId: ThreadId;
  readonly runId: RunId;
}) {
  const { projections, ids, threadId, runId } = input;
  const none: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> = [];
  const records = yield* projections.getThreadRecords(
    threadId,
    ["runs", "providerTurns", "runtimeRequests", "turnItems"],
    {
      turnItemRunIds: [runId],
      turnItemTypes: ["secret_request", "error", "system_notice"],
    },
  );
  const { thread } = records;
  const run = records.runs.find((candidate) => candidate.id === runId);
  const noticeId = ids.derive.runSignalTurnItem({ runId, signal: "server-recovery" });
  const notice = records.turnItems.find((item) => item.id === noticeId);
  const now = yield* DateTime.now;
  if (
    run?.status !== "cancelled" ||
    notice === undefined ||
    // Its parent hears how it ended.
    thread.lineage.relationshipToParent === "subagent" ||
    isRestartNoteSource(run, records.providerTurns) ||
    restartContinuationBlockReason(records, run, now, false) !== undefined ||
    records.runs.some(
      (other) =>
        other.id !== runId &&
        other.status !== "queued" &&
        !cancelledBeforeStart(other) &&
        runRanAfter(other, run),
    ) ||
    (yield* projections.hasRunInterruptRequest(threadId, runId))
  )
    return none;
  const { messages, attempts, nodes } = yield* projections.getThreadRecords(
    threadId,
    ["messages", "attempts", "nodes"],
    {
      messageIds: [run.userMessageId],
      ...(run.activeAttemptId === null ? {} : { attemptIds: [run.activeAttemptId] }),
      ...(run.rootNodeId === null ? {} : { nodeIds: [run.rootNodeId] }),
    },
  );
  if (messages.some(isNativeMaintenanceCommand)) return none;

  const base = {
    threadId,
    runId,
    ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
  };
  const ended = { status: "failed", completedAt: now } as const;
  const attempt = attempts.find((candidate) => candidate.id === run.activeAttemptId);
  const rootNode = nodes.find((candidate) => candidate.id === run.rootNodeId);
  const events: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">> = [
    {
      ...base,
      type: "turn-item.updated",
      payload: {
        id: noticeId,
        threadId,
        runId,
        nodeId: run.rootNodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: notice.ordinal,
        startedAt: notice.startedAt,
        completedAt: now,
        updatedAt: now,
        title: notice.title,
        type: "error",
        status: "failed",
        failure: {
          class: "unknown",
          message:
            "The server restarted before this turn finished, and T3 Code could not resume it. Send a message to go on.",
          code: CUT_BY_RESTART_ERROR_CODE,
          retryable: null,
        },
      },
    },
    ...(attempt === undefined
      ? []
      : [{ ...base, type: "run-attempt.updated" as const, payload: { ...attempt, ...ended } }]),
    ...(rootNode === undefined
      ? []
      : [{ ...base, type: "node.updated" as const, payload: { ...rootNode, ...ended } }]),
    { ...base, type: "run.updated", payload: { ...run, ...ended } },
  ];
  return events;
});
