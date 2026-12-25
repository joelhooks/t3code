import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CUT_BY_RESTART_ERROR_CODE,
  SIGN_IN_STUCK_ERROR_CODE,
  WORKSPACE_MISSING_ERROR_CODE,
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

/** The queued runs ahead of the first message from a person. */
export const queuedBeforePerson = (queue: Queue): ReadonlyArray<OrchestrationV2Run> => {
  const messages = new Map(queue.messages.map((message) => [message.id, message]));
  const waiting = queuedRunsInDeliveryOrder(queue);
  const end = waiting.findIndex((run) => {
    const message = messages.get(run.userMessageId);
    return message === undefined || isPersonsMessage(message);
  });
  return end === -1 ? waiting : waiting.slice(0, end);
};

/**
 * The next message, unless a person or a wake is ahead of it. A held wake's own watch sends it
 * again, and mail that went first and succeeded would release that wake before it is due.
 */
const nextMail = (
  queue: Queue,
  isReady: (run: OrchestrationV2Run) => boolean,
): OrchestrationV2Run | undefined => {
  for (const run of queuedBeforePerson(queue)) {
    if (run.queueHeld === true && !holdMayEndItself(run)) return undefined;
    return isWakeMessageId(run.userMessageId) || !isReady(run) ? undefined : run;
  }
  return undefined;
};

/** Whether a person wrote in this turn, or in one that it carries on. */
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
  const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
    messageRunIds: [...runIds],
    messageRoles: ["user"],
  });
  return messages.some(isPersonsMessage);
});

/** The last turn before this one that said something about the provider, if it failed too. */
const failedBefore = Effect.fn("MailAfterFailure.failedBefore")(function* (
  projections: Pick<ProjectionStore.ProjectionStoreV2["Service"], "getThreadRecords">,
  threadId: ThreadId,
  failedRun: OrchestrationV2Run,
) {
  const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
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

export const heldAfterTwoMessage = (waiting: number): string =>
  waiting === 1
    ? "The provider failed twice in a row, so 1 waiting message is held. Resume to send it."
    : `The provider failed twice in a row, so ${waiting} waiting messages are held. Resume to send them.`;
