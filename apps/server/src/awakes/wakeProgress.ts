import {
  isDeliveredProviderTurn,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

import { holdMayEndItself } from "../orchestration-v2/QueueHold.ts";
import { delegatedDeliveryFailedBeforePrompt } from "../orchestration-v2/RestartBackgroundNote.ts";
import { isTerminalRunStatus } from "../orchestration-v2/ThreadManagementService.ts";
import type { WakePrompt } from "./AwakesStore.ts";
import { WAKE_PAUSED_TITLE } from "./wakeMessage.ts";

/** Where a wake's message got to, read from the thread's own records. */
export type WakeProgress =
  /** The thread has no message, or a restart dropped it before the agent saw it. */
  | { readonly type: "missing" }
  | { readonly type: "queued"; readonly runId: RunId }
  | { readonly type: "held"; readonly runId: RunId; readonly mayEndItself: boolean }
  | { readonly type: "starting"; readonly runId: RunId }
  /** Another message restarted its turn before the agent showed that it had the wake. */
  | { readonly type: "replaced" }
  /** The provider took the prompt: the only state that counts as delivered. */
  | { readonly type: "taken"; readonly endedAt: number | null }
  | {
      readonly type: "failed";
      readonly endedAt: number;
      readonly failure: OrchestrationV2ProviderFailure | null;
    }
  /** It ended with its prompt on the way, so the agent may have it or not: a person decides. */
  | { readonly type: "unconfirmed"; readonly endedAt: number }
  /** Someone interrupted it before the agent saw it. */
  | { readonly type: "stopped"; readonly requestedAt: number; readonly endedAt: number }
  /** Someone took it out of the queue, or rewound past it. */
  | { readonly type: "dropped" };

export interface WakeRecords {
  readonly messageId: MessageId;
  /** The run the message points at now; a resend moves it to a new one. */
  readonly run: OrchestrationV2Run | undefined;
  /** Turns of every attempt of that run: a steer can replace the attempt that had the prompt. */
  readonly providerTurns: ReadonlyArray<
    Pick<OrchestrationV2ProviderTurn, "runAttemptId" | "promptDropped">
  >;
  /** The run's errors, interrupt requests and notices. */
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  /**
   * How far each attempt's prompt got, from the watches' own file. An attempt without a note goes by
   * its turns alone, as it did before there were notes.
   */
  readonly prompts?: ReadonlyArray<Pick<WakePrompt, "attemptId" | "state">>;
}

/**
 * The test T3 Code uses for a finished task's wake, plus the two cases it leaves out: an earlier
 * attempt that had the prompt, and an interrupted run that never got a turn.
 */
const failedBeforePrompt = (
  run: OrchestrationV2Run,
  providerTurns: WakeRecords["providerTurns"],
): boolean =>
  !providerTurns.some(
    (turn) => turn.runAttemptId !== run.activeAttemptId && isDeliveredProviderTurn(turn),
  ) &&
  (delegatedDeliveryFailedBeforePrompt(run, providerTurns) ||
    !providerTurns.some(isDeliveredProviderTurn));

export const wakeProgress = ({
  messageId,
  run,
  providerTurns: recorded,
  turnItems,
  prompts = [],
}: WakeRecords): WakeProgress => {
  if (run === undefined) return { type: "missing" };
  if (run.status === "queued") {
    return run.queueHeld === true
      ? { type: "held", runId: run.id, mayEndItself: holdMayEndItself(run) }
      : { type: "queued", runId: run.id };
  }
  const ended = isTerminalRunStatus(run.status);
  const endedAt = DateTime.toEpochMillis(run.completedAt ?? run.requestedAt);
  const stateOf = (attempt: string | null) =>
    prompts.find(({ attemptId }) => attemptId === attempt)?.state;
  if (run.userMessageId !== messageId) {
    // A restarted turn goes to the message that restarted it, so its later attempts say nothing.
    const own = prompts.findLast(({ attemptId }) =>
      recorded.some(({ runAttemptId }) => runAttemptId === attemptId),
    );
    const dropped = recorded.some(
      (turn) => turn.runAttemptId === own?.attemptId && !isDeliveredProviderTurn(turn),
    );
    if (own !== undefined && (own.state !== "taken" || dropped)) {
      if (!ended) return { type: "replaced" };
      if (run.status === "rolled_back") return { type: "dropped" };
      const mayHaveLanded = own.state === "sending" && !dropped;
      return mayHaveLanded ? { type: "unconfirmed", endedAt } : { type: "missing" };
    }
  }
  const state = stateOf(run.activeAttemptId);
  const isActive = (turn: { readonly runAttemptId: string | null }) =>
    turn.runAttemptId === run.activeAttemptId;
  // Most adapters announce a turn before they send its prompt, so an announced one proves nothing.
  const providerTurns = recorded.filter((turn) => {
    const noted = stateOf(turn.runAttemptId);
    return !isDeliveredProviderTurn(turn) || noted === undefined || noted === "taken";
  });
  // A restart can lose the turn of a prompt the agent has, but not a report that it was dropped.
  const takenUnrecorded = state === "taken" && !recorded.some(isActive);
  if (run.status === "completed" || takenUnrecorded || !failedBeforePrompt(run, providerTurns)) {
    return { type: "taken", endedAt: ended ? endedAt : null };
  }
  if (!ended) return { type: "starting", runId: run.id };
  if (run.status === "rolled_back") return { type: "dropped" };
  const recoveryNotice = IdAllocator.derive.runSignalTurnItem({
    runId: run.id,
    signal: "server-recovery",
  });
  const cutByRestart =
    run.status === "cancelled" &&
    turnItems.some(({ id, title }) => id === recoveryNotice && title !== WAKE_PAUSED_TITLE);
  // Its note goes back to unsent when the provider refuses it, so this one may have landed.
  const reportedDropped = recorded.some((turn) => isActive(turn) && !isDeliveredProviderTurn(turn));
  if (state === "sending" && !reportedDropped && (cutByRestart || run.status !== "cancelled")) {
    return { type: "unconfirmed", endedAt };
  }
  if (turnItems.some((item) => item.type === "run_interrupt_request")) {
    return { type: "stopped", requestedAt: DateTime.toEpochMillis(run.requestedAt), endedAt };
  }
  if (run.status === "cancelled") return { type: cutByRestart ? "missing" : "dropped" };
  return { type: "failed", endedAt, failure: latestRootProviderFailure(run, turnItems) };
};

/** Time since `since` with no turn running, so gaps add up on a thread that is never idle long. */
export const idleMsSince = (
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "startedAt" | "completedAt">>,
  since: number,
  now: number,
): number => {
  const busy = runs.reduce((total, { startedAt, completedAt }) => {
    if (startedAt === null) return total;
    const start = Math.max(since, DateTime.toEpochMillis(startedAt));
    const end = completedAt === null ? now : DateTime.toEpochMillis(completedAt);
    return total + Math.max(0, end - start);
  }, 0);
  return now - since - busy;
};
