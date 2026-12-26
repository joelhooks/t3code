import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CUT_BY_RESTART_ERROR_CODE,
  SIGN_IN_STUCK_ERROR_CODE,
  WORKSPACE_MISSING_ERROR_CODE,
  isDeliveredProviderTurn,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { latestRootProviderFailure, runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";

import { isWakeMessageId } from "../awakes/wakeMessage.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";
import { holdMayEndItself } from "./QueueHold.ts";
import { queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";

export const HELD_AFTER_TWO_TITLE = "Waiting messages held";

/** Enough to look past the turns that restarts cut between two failures. */
const RECENT_RUNS = 20;

const SIGN_IN_CODES: ReadonlySet<string> = new Set([
  SIGN_IN_STUCK_ERROR_CODE,
  "unauthorized",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "api_error_401",
  "api_error_403",
]);
// Most providers report an expired sign-in only in words. A wrong match keeps the queue held.
const SIGN_IN_WORDS =
  /\b(?:sign(?:ed)?[ -]?(?:in|out)|log(?:ged)?[ -]?(?:in|out)|(?:un)?authenticat\w*|unauthori[sz]ed|oauth|api[ -]key|credentials?|access token)\b/i;

/** Whether another try could end differently without a person doing something first. */
const failureMayPass = (failure: OrchestrationV2ProviderFailure): boolean =>
  (failure.class === "provider_error" ||
    failure.class === "transport_error" ||
    failure.class === "unknown") &&
  failure.code !== WORKSPACE_MISSING_ERROR_CODE &&
  // A restart says nothing about the provider, and its holds are its own.
  failure.code !== CUT_BY_RESTART_ERROR_CODE &&
  !(failure.code != null && SIGN_IN_CODES.has(failure.code)) &&
  !SIGN_IN_WORDS.test(failure.message);

const isPersonsMessage = (
  message: Pick<OrchestrationV2ConversationMessage, "createdBy" | "scheduledTaskId">,
): boolean => message.createdBy === "user" && message.scheduledTaskId === undefined;

type Queue = Pick<OrchestrationV2ThreadProjection, "runs" | "messages">;

/**
 * The next message, unless a person sent it or a wake waits anywhere in the queue. A held wake's
 * own watch sends it again, and mail that succeeded would release that wake before it is due.
 */
const nextMail = (
  queue: Queue,
  isReady: (run: OrchestrationV2Run) => boolean,
): OrchestrationV2Run | undefined => {
  const waiting = queuedRunsInDeliveryOrder(queue);
  const [next] = waiting;
  if (next === undefined || waiting.some((run) => isWakeMessageId(run.userMessageId)))
    return undefined;
  if (next.queueHeld === true && !holdMayEndItself(next)) return undefined;
  const message = queue.messages.find(({ id }) => id === next.userMessageId);
  return message === undefined || isPersonsMessage(message) || !isReady(next) ? undefined : next;
};

/** Whether a person wrote, answered or gave a secret in this turn, or in one that it carries on. */
const personTookPart = Effect.fn("MailAfterFailure.personTookPart")(function* (
  projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadRecords" | "getRun">,
  threadId: ThreadId,
  failedRun: OrchestrationV2Run,
) {
  const runIds = new Set([failedRun.id]);
  let run: OrchestrationV2Run | undefined = failedRun;
  while (run !== undefined) {
    // A person resumed or retried it.
    if (run.manualContinuationOfRunId !== undefined) return true;
    const previousId: OrchestrationV2Run["id"] | undefined =
      run.restartContinuationOfRunId ?? run.usageLimitContinuationOfRunId;
    if (previousId === undefined || runIds.has(previousId)) break;
    runIds.add(previousId);
    run = yield* projections.getRun(threadId, previousId);
  }
  const { messages, turnItems, runtimeRequests } = yield* projections.getThreadRecords(
    threadId,
    ["messages", "turnItems", "runtimeRequests"],
    {
      messageRunIds: [...runIds],
      messageRoles: ["user"],
      turnItemRunIds: [...runIds],
      turnItemTypes: ["secret_request", "root_request"],
      runtimeRequestStatuses: ["resolved"],
    },
  );
  if (
    messages.some(isPersonsMessage) ||
    turnItems.some(
      (item) =>
        (item.type === "secret_request" &&
          (item.secretStatus === "saved" || item.secretStatus === "declined")) ||
        (item.type === "root_request" &&
          (item.rootStatus === "done" || item.rootStatus === "declined")),
    )
  )
    return true;
  const nodeIds = runtimeRequests.flatMap((request) =>
    request.resolvedByPerson === true ? [request.nodeId] : [],
  );
  if (nodeIds.length === 0) return false;
  const { nodes } = yield* projections.getThreadRecords(threadId, ["nodes"], { nodeIds });
  return nodes.some((node) => node.runId !== null && runIds.has(node.runId));
});

/** The last turn before this one that said something about the provider, if it failed too. */
const failedBefore = Effect.fn("MailAfterFailure.failedBefore")(function* (
  projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadRecords">,
  threadId: ThreadId,
  failedRun: OrchestrationV2Run,
) {
  const { thread, runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
    latestRunLimit: RECENT_RUNS,
  });
  const earlier = runs
    .filter(
      (run) =>
        run.id !== failedRun.id &&
        (run.status === "completed" || run.status === "failed") &&
        runRanAfter(failedRun, run),
    )
    .toSorted((left, right) => (runRanAfter(left, right) ? -1 : 1));
  const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
    turnItemRunIds: earlier.flatMap((run) => (run.status === "failed" ? [run.id] : [])),
    turnItemTypes: ["error", "system_notice"],
  });
  const previous = earlier.find(
    (run) => latestRootProviderFailure(run, turnItems)?.code !== CUT_BY_RESTART_ERROR_CODE,
  );
  if (previous?.status !== "failed") return undefined;
  return {
    thread,
    runId: previous.id,
    isExplained: turnItems.some(
      (item) =>
        item.runId === previous.id &&
        item.type === "system_notice" &&
        item.title === HELD_AFTER_TWO_TITLE,
    ),
  };
});

/**
 * What waiting mail does after a provider failure: one message goes on by itself, or everything
 * waits. `heldAfterTwo` is the case the thread explains, once for each run of failures.
 */
export const mailAfterFailure = Effect.fn("MailAfterFailure.mailAfterFailure")(function* (input: {
  readonly projections: Pick<
    ProjectionStore.ProjectionStoreV2["Service"],
    "getThreadRecords" | "getRun"
  >;
  readonly threadId: ThreadId;
  readonly queue: Queue;
  readonly failedRun: OrchestrationV2Run;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly isReady: (run: OrchestrationV2Run) => boolean;
}) {
  const { projections, threadId, queue, failedRun, failure } = input;
  const isWorktreeSetup =
    failedRun.startedAt === null && failedRun.workspacePreparation?.type === "worktree";
  if (isWorktreeSetup || !failureMayPass(failure)) return undefined;
  const next = nextMail(queue, input.isReady);
  if (next === undefined || (yield* personTookPart(projections, threadId, failedRun)))
    return undefined;
  const before = yield* failedBefore(projections, threadId, failedRun);
  if (before !== undefined)
    return before.isExplained ? undefined : ({ type: "heldAfterTwo" } as const);
  return next.queueHeld === true ? undefined : ({ type: "goesOn", run: next } as const);
});

/**
 * The mail that went on by itself, when its turn failed before the provider took the prompt. An
 * invalid message would only fail again, and T3's own notices have retries of theirs.
 */
export const mailNotTaken = Effect.fn("MailAfterFailure.mailNotTaken")(function* (
  projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadRecords">,
  threadId: ThreadId,
  run: OrchestrationV2Run,
) {
  if (run.restartContinuationOfRunId !== undefined) return undefined;
  const before = yield* failedBefore(projections, threadId, run);
  if (before === undefined || before.runId !== before.thread.unattendedFailure?.runId)
    return undefined;
  const { attempts, providerTurns, turnItems } = yield* projections.getThreadRecords(
    threadId,
    ["attempts", "providerTurns", "turnItems"],
    { turnItemRunIds: [run.id], turnItemTypes: ["error", "user_message"] },
  );
  // A steer can replace the attempt that had the prompt.
  const attemptIds = new Set(attempts.flatMap((it) => (it.runId === run.id ? [it.id] : [])));
  if (
    latestRootProviderFailure(run, turnItems)?.class === "validation_error" ||
    providerTurns.some(
      (turn) =>
        turn.runAttemptId !== null &&
        attemptIds.has(turn.runAttemptId) &&
        isDeliveredProviderTurn(turn),
    )
  )
    return undefined;
  return turnItems.find(
    (item) => item.type === "user_message" && item.messageId === run.userMessageId,
  );
});

/** Short enough for one line on a phone, which cuts a longer note off. */
export const heldAfterTwoMessage = (waiting: number): string =>
  waiting === 1
    ? "Failed twice. Resume to send 1 held message."
    : `Failed twice. Resume to send ${waiting} held messages.`;
