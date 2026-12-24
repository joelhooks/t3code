import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestrationV2QueueHoldReason,
  OrchestrationV2WakeStop,
  OrchestrationV2WakeStopAgent,
} from "@t3tools/contracts/forkOrchestration";
import * as DateTime from "effect/DateTime";

const PERSON_ONLY: ReadonlySet<OrchestrationV2QueueHoldReason> = new Set(["stop", "restart_limit"]);

/** False for a Stop, and for a hold saved before reasons were: only a person releases those. */
export const holdMayEndItself = (
  run: Pick<OrchestrationV2Run, "queueHeld" | "queueHoldReason">,
): boolean =>
  run.queueHeld === true &&
  run.queueHoldReason !== undefined &&
  !PERSON_ONLY.has(run.queueHoldReason);

/**
 * Whether a held wake leaves the queue, where it would hold back everything else, for its watch to
 * keep until a person acts or the provider is due another try.
 */
export const wakeLeavesQueue = (
  run: Pick<OrchestrationV2Run, "queueHeld" | "queueHoldReason">,
): boolean =>
  run.queueHeld === true && (!holdMayEndItself(run) || run.queueHoldReason === "provider_failure");

/**
 * Stop replaces any reason but the restart limit: an agent can lift its own Stop, and a wake that
 * restarts kept cutting, or that the agent may already have, still waits for a person then.
 */
export const holdQueuedRun = (
  run: OrchestrationV2Run,
  reason: OrchestrationV2QueueHoldReason,
): OrchestrationV2Run =>
  run.queueHeld === true &&
  !holdMayEndItself(run) &&
  (reason !== "stop" || run.queueHoldReason === "restart_limit")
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

/** Whether a held run holds a new wake too. A person who let wakes through let them past it. */
export const holdsNewWake = (thread: StoppableThread, run: OrchestrationV2Run): boolean =>
  thread.wakeStop?.resumedAt === undefined || holdMayEndItself(run);

/** What refuses a message that `requiresIdle`, which its sender tells from every other refusal. */
export const threadNotIdle = (threadId: ThreadId): string => `Thread ${threadId} is not idle.`;

type StoppableThread = Pick<OrchestrationV2AppThread, "wakeStop">;

/** Whether a Stop holds the thread's wakes, however long after it they were raised. */
export const stopHoldsWakes = ({ wakeStop }: StoppableThread): boolean =>
  wakeStop != null && wakeStop.resumedAt === undefined;

/** An agent lifts its own Stop for the thread's wakes alone, so for anything else it still stands. */
export const resumedByPerson = ({ wakeStop }: StoppableThread): boolean =>
  wakeStop?.resumedAt !== undefined && wakeStop.resumedBy === undefined;

const isSameAgent = (left: OrchestrationV2WakeStopAgent, right: OrchestrationV2WakeStopAgent) =>
  left.threadId === right.threadId && left.environmentId === right.environmentId;

const stoppers = (
  standing: OrchestrationV2WakeStop | undefined,
  agent: OrchestrationV2WakeStopAgent | undefined,
): Pick<OrchestrationV2WakeStop, "stoppedBy"> => {
  if (agent === undefined) return { stoppedBy: "person" };
  if (standing === undefined) return { stoppedBy: [agent] };
  const { stoppedBy } = standing;
  if (stoppedBy === undefined) return {};
  if (stoppedBy === "person") return { stoppedBy };
  return { stoppedBy: [...stoppedBy.filter((other) => !isSameAgent(other, agent)), agent] };
};

/** Records a Stop and who made it: `agent`, or a person. An agent's never replaces a person's. */
export const wakesStopped = <Thread extends StoppableThread>(
  thread: Thread,
  now: DateTime.Utc,
  agent: OrchestrationV2WakeStopAgent | undefined,
): Thread => ({
  ...thread,
  wakeStop: {
    stoppedAt: DateTime.formatIso(now),
    ...stoppers(
      stopHoldsWakes(thread) ? (thread.wakeStop ?? undefined) : undefined,
      agent && {
        threadId: agent.threadId,
        ...(agent.environmentId === undefined ? {} : { environmentId: agent.environmentId }),
      },
    ),
  },
});

/** A person resumes the thread. The same thread when they have nothing to resume. */
export const wakesResumed = <Thread extends StoppableThread>(
  thread: Thread,
  now: DateTime.Utc,
): Thread => {
  if (thread.wakeStop == null || resumedByPerson(thread)) return thread;
  const { resumedBy: _agent, ...wakeStop } = thread.wakeStop;
  return { ...thread, wakeStop: { ...wakeStop, resumedAt: DateTime.formatIso(now) } };
};

/** A person ran one wake, which ends a Stop and lets wakes past what else is held in the queue. */
export const wakesResumedByRun = <
  Thread extends Pick<OrchestrationV2AppThread, "createdAt" | "wakeStop">,
>(
  thread: Thread,
  now: DateTime.Utc,
): Thread => {
  // Without a Stop to resume it makes one up, older than any turn, so none reads as stopped by it.
  const { resumedBy: _agent, ...wakeStop } = thread.wakeStop ?? {
    stoppedAt: DateTime.formatIso(thread.createdAt),
  };
  return { ...thread, wakeStop: { ...wakeStop, resumedAt: DateTime.formatIso(now) } };
};

/** An agent wrote to the thread, which takes back its own Stop. The same thread without one. */
export const wakesLiftedBy = <Thread extends StoppableThread>(
  thread: Thread,
  { threadId, environmentId }: OrchestrationV2WakeStopAgent,
  now: DateTime.Utc,
): Thread => {
  const { wakeStop } = thread;
  const agents = wakeStop?.stoppedBy;
  if (wakeStop == null || !stopHoldsWakes(thread) || agents === undefined || agents === "person") {
    return thread;
  }
  const agent = { threadId, ...(environmentId === undefined ? {} : { environmentId }) };
  const stoppedBy = agents.filter((other) => !isSameAgent(other, agent));
  if (stoppedBy.length === agents.length) return thread;
  return {
    ...thread,
    wakeStop:
      stoppedBy.length > 0
        ? { ...wakeStop, stoppedBy }
        : { ...wakeStop, resumedAt: DateTime.formatIso(now), resumedBy: agent },
  };
};
