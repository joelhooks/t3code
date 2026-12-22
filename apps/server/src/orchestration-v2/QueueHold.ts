import type {
  OrchestrationV2AppThread,
  OrchestrationV2QueueHoldReason,
  OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

const PERSON_ONLY: ReadonlySet<OrchestrationV2QueueHoldReason> = new Set(["stop", "restart_limit"]);

/** False for a Stop, and for a hold saved before reasons were: only a person releases those. */
export const holdMayEndItself = (
  run: Pick<OrchestrationV2Run, "queueHeld" | "queueHoldReason">,
): boolean =>
  run.queueHeld === true &&
  run.queueHoldReason !== undefined &&
  !PERSON_ONLY.has(run.queueHoldReason);

/** Stop replaces any reason; nothing else replaces one only a person may release. */
export const holdQueuedRun = (
  run: OrchestrationV2Run,
  reason: OrchestrationV2QueueHoldReason,
): OrchestrationV2Run =>
  run.queueHeld === true && reason !== "stop" && !holdMayEndItself(run)
    ? run
    : { ...run, queueHeld: true, queueHoldReason: reason };

export const releaseQueuedRun = ({
  queueHoldReason: _reason,
  ...run
}: OrchestrationV2Run): OrchestrationV2Run => ({ ...run, queueHeld: false });

/**
 * The hold a run takes on by joining this queue: the one that is hardest to release. A Stop covers
 * a thread's wakes, but another message sent after it was not itself stopped, so it only joined.
 */
export const inheritedHold = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  isWake: boolean,
): Pick<OrchestrationV2Run, "queueHeld" | "queueHoldReason"> => {
  const held = runs.filter((run) => run.status === "queued" && run.queueHeld === true);
  const source =
    held.find((run) => run.queueHoldReason === "stop") ??
    held.find((run) => !holdMayEndItself(run)) ??
    held[0];
  if (!isWake && (source === undefined || !holdMayEndItself(source))) {
    return { queueHeld: true, queueHoldReason: "joined" };
  }
  return {
    queueHeld: true,
    ...(source?.queueHoldReason === undefined ? {} : { queueHoldReason: source.queueHoldReason }),
  };
};

type StoppableThread = Pick<OrchestrationV2AppThread, "wakeStop">;

/** Whether a Stop nobody has resumed since covers a wake raised at this time. */
export const stopHoldsWake = ({ wakeStop }: StoppableThread, raisedAt: number): boolean =>
  wakeStop != null &&
  wakeStop.resumedAt === undefined &&
  Date.parse(wakeStop.stoppedAt) >= raisedAt;

export const wakesStopped = <Thread extends StoppableThread>(
  thread: Thread,
  now: DateTime.Utc,
): Thread => ({ ...thread, wakeStop: { stoppedAt: DateTime.formatIso(now) } });

/** The same thread when no Stop is waiting to be resumed. */
export const wakesResumed = <Thread extends StoppableThread>(
  thread: Thread,
  now: DateTime.Utc,
): Thread =>
  thread.wakeStop == null || thread.wakeStop.resumedAt !== undefined
    ? thread
    : { ...thread, wakeStop: { ...thread.wakeStop, resumedAt: DateTime.formatIso(now) } };
