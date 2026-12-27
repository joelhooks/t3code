import type { RunId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";

import { cancelledBeforeStart } from "./RestartBackgroundNote.ts";

/** What the choice of a session needs to know about every run of a thread. */
export interface RunTrace extends Pick<
  OrchestrationV2Run,
  "id" | "ordinal" | "status" | "providerThreadId" | "providerInstanceId" | "modelSelection"
> {
  /** False for a run that ended before its prompt got to the provider. */
  readonly reachedModel: boolean;
  readonly broughtHandoff: boolean;
  /** Whether it takes up a run that a restart or a usage limit cut off. */
  readonly continuesRun: boolean;
  /** In a session that a fresh run opened, unless all the run holds is the prompt that opened it. */
  readonly prompts?: ReadonlyArray<PromptOrigin> | undefined;
}

export interface PromptOrigin {
  readonly scheduled: boolean;
  readonly byServer: boolean;
}

/**
 * The one rule for whose a job's session is. Its schedule sends the first prompt, and T3 those that
 * take up its work again. Any other prompt, also a steer, makes it part of the conversation.
 */
const sentForTheJob = (
  prompt: PromptOrigin,
  run: { readonly opensSession: boolean; readonly continuesRun: boolean },
): boolean => (run.opensSession ? prompt.scheduled : run.continuesRun && prompt.byServer);

type Prompt = Extract<OrchestrationV2TurnItem, { type: "user_message" }>;
type PromptIndex = { byRun: Map<string, Prompt>; byMessage: Map<string, Prompt> };

// Projection turnItems arrays are replaced rather than mutated in place, so each list is indexed once.
const promptIndexes = new WeakMap<ReadonlyArray<OrchestrationV2TurnItem>, PromptIndex>();

/** A fresh-session schedule run starts a side conversation; the thread's own one continues past it. */
export function isScheduledFreshRun(
  run: Pick<OrchestrationV2Run, "id" | "freshContext" | "userMessageId">,
  turnItems: OrchestrationV2ThreadProjection["turnItems"],
): boolean {
  return run.freshContext === true && scheduledRunTaskId(run, turnItems) !== undefined;
}

/** The schedule that sent the run's prompt, when one did. */
export function scheduledRunTaskId(
  run: Pick<OrchestrationV2Run, "id" | "userMessageId">,
  turnItems: OrchestrationV2ThreadProjection["turnItems"],
): ScheduledTaskId | undefined {
  // A steering restart replaces userMessageId; the run's first prompt still records its origin.
  // A command read loads these prompts for every fresh-context run and the thread's first run.
  if (turnItems.length === 0) return undefined;
  let index = promptIndexes.get(turnItems);
  if (index === undefined) {
    index = { byRun: new Map(), byMessage: new Map() };
    for (const item of turnItems) {
      if (item.type !== "user_message") continue;
      // A notification can start the run, leaving a steer as its first user message.
      if (item.inputIntent !== "turn_start" && item.inputIntent !== "queued_turn") continue;
      if (item.runId !== null) {
        const first = index.byRun.get(item.runId);
        if (first === undefined || item.ordinal < first.ordinal) index.byRun.set(item.runId, item);
      }
      if (!index.byMessage.has(item.messageId)) index.byMessage.set(item.messageId, item);
    }
    promptIndexes.set(turnItems, index);
  }
  return (index.byRun.get(run.id) ?? index.byMessage.get(run.userMessageId))?.scheduledTaskId;
}

/** The private session of a fresh-session schedule run, which never saw the thread's conversation. */
export function startedByScheduledFreshRun(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
  providerThread: OrchestrationV2ProviderThread,
): boolean {
  const { runs, turnItems } = projection;
  return runs.some(
    (run) =>
      run.ordinal === providerThread.firstRunOrdinal &&
      (isScheduledFreshRun(run, turnItems) ||
        // A fresh-session schedule that launched the thread sent its first run without freshContext;
        // once another run continued that session, it is the thread's conversation.
        (run.ordinal === 1 &&
          providerThread.lastRunOrdinal === run.ordinal &&
          runs.some(
            (other) =>
              other.status !== "queued" &&
              !cancelledBeforeStart(other) &&
              isScheduledFreshRun(other, turnItems) &&
              scheduledRunTaskId(other, turnItems) === scheduledRunTaskId(run, turnItems),
          ))),
  );
}

/**
 * Whether only the schedule ever wrote to this session. Wakes and T3's own continuations do not
 * count; a message or a steer does. A command read misses later prompts, so there it can keep
 * such a session open; the next turn start reads them all and hands the thread over.
 */
export function isScheduledFreshSession(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "runs" | "turnItems"
  >,
  providerSessionId: OrchestrationV2ProviderThread["providerSessionId"],
): boolean {
  const { providerThreads, thread } = projection;
  const roots = providerThreads.filter(
    (candidate) =>
      candidate.providerSessionId === providerSessionId &&
      candidate.appThreadId === thread.id &&
      candidate.ownerNodeId === null,
  );
  return roots.length > 0 && roots.every((root) => onlyScheduleWroteTo(projection, root));
}

/** The scheduled job that opened this session, also after somebody wrote to it. */
export function scheduledTaskThatOpened(
  projection: Pick<OrchestrationV2ThreadProjection, "providerThreads" | "runs" | "turnItems">,
  providerSessionId: OrchestrationV2ProviderThread["providerSessionId"],
): ScheduledTaskId | undefined {
  const root = projection.providerThreads.find(
    (candidate) =>
      candidate.providerSessionId === providerSessionId &&
      startedByScheduledFreshRun(projection, candidate),
  );
  const opened = projection.runs.find((run) => run.ordinal === root?.firstRunOrdinal);
  return opened && scheduledRunTaskId(opened, projection.turnItems);
}

/** `turnItems` must hold every user message of the session's runs. */
export function onlyScheduleWroteTo(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
  root: OrchestrationV2ProviderThread,
): boolean {
  const { runs, turnItems } = projection;
  if (!startedByScheduledFreshRun(projection, root)) return false;
  const runsHere = new Map(
    runs.flatMap((run) => (run.providerThreadId === root.id ? [[run.id, run]] : [])),
  );
  return turnItems.every((item) => {
    const run = item.runId === null ? undefined : runsHere.get(item.runId);
    if (item.type !== "user_message" || run === undefined) return true;
    return sentForTheJob(promptOrigin(item), {
      opensSession: run.ordinal === root.firstRunOrdinal,
      continuesRun: continuesRun(run),
    });
  });
}

const promptOrigin = (item: Prompt): PromptOrigin => ({
  scheduled: item.scheduledTaskId !== undefined,
  byServer: item.creationSource === "server",
});

const continuesRun = (
  run: Pick<OrchestrationV2Run, "restartContinuationOfRunId" | "usageLimitContinuationOfRunId">,
) => (run.restartContinuationOfRunId ?? run.usageLimitContinuationOfRunId) !== undefined;

/** The runs of scheduled jobs that nobody wrote to, also those beside one that somebody did. */
export function turnsOfJobsAlone(
  runs: ReadonlyArray<OrchestrationV2Run>,
  turnItems: OrchestrationV2ThreadProjection["turnItems"],
): ReadonlySet<string> {
  const opening = new Map(
    runs.flatMap((run) =>
      isScheduledFreshRun(run, turnItems) ? [[run.providerThreadId, run.id] as const] : [],
    ),
  );
  if (opening.size === 0) return new Set();
  const inJobs = new Map(
    runs.flatMap((run) => (opening.has(run.providerThreadId) ? [[run.id, run] as const] : [])),
  );
  const written = new Set<string>();
  for (const item of turnItems) {
    const run = item.runId === null ? undefined : inJobs.get(item.runId);
    if (item.type !== "user_message" || run === undefined) continue;
    const opensSession = opening.get(run.providerThreadId) === run.id;
    if (!sentForTheJob(promptOrigin(item), { opensSession, continuesRun: continuesRun(run) }))
      written.add(run.id);
  }
  return new Set([...inJobs.keys()].filter((id) => !written.has(id)));
}

/** The thread's model is the one a job left it on; nobody picked it for the conversation. */
export function threadModelLeftByJob(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "runs" | "turnItems"
  >,
  runs: ReadonlyArray<Pick<RunTrace, "status" | "providerThreadId" | "modelSelection">>,
): boolean {
  const ranLastOn = runs.findLast(
    (run) =>
      run.status !== "queued" &&
      modelSelectionsEqual(run.modelSelection, projection.thread.modelSelection),
  );
  return ranLastOn !== undefined && privateSessionOf(projection, ranLastOn) !== undefined;
}

/** The schedule's private session a run ran in. Undefined for a run of the conversation. */
function privateSessionOf(
  projection: Pick<OrchestrationV2ThreadProjection, "providerThreads" | "runs" | "turnItems">,
  run: Pick<OrchestrationV2Run, "providerThreadId">,
): OrchestrationV2ProviderThread | undefined {
  const session = projection.providerThreads.find((row) => row.id === run.providerThreadId);
  return session !== undefined && startedByScheduledFreshRun(projection, session)
    ? session
    : undefined;
}

/**
 * Why a run cut off by a restart is not continued: its session went on, or its conversation moved to
 * another provider. What a job did meanwhile is no reason for the conversation, nor the reverse.
 */
export function ranOnSince(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "runs" | "turnItems"
  >,
  source: OrchestrationV2Run,
  refused: ReadonlySet<RunId>,
): "newer-run" | "provider-changed" | undefined {
  const session = privateSessionOf(projection, source);
  if (
    projection.runs.some(
      (run) =>
        run.id !== source.id &&
        !refused.has(run.id) &&
        run.status !== "queued" &&
        !cancelledBeforeStart(run) &&
        runRanAfter(run, source) &&
        privateSessionOf(projection, run)?.id === session?.id,
    )
  ) {
    return "newer-run";
  }
  return session === undefined &&
    projection.thread.providerInstanceId !== source.providerInstanceId &&
    !threadModelLeftByJob(
      projection,
      projection.runs.filter((run) => !refused.has(run.id)),
    )
    ? "provider-changed"
    : undefined;
}

/**
 * The conversation's runs that `session` never saw: they ran on another session, and no run of this
 * one has brought a handoff since. It does not matter why the conversation came to this session, nor
 * that later runs went on without what it missed. A job's private session is meant to see none, and
 * its own runs count only once somebody wrote to it.
 */
export function runsMissedBy(
  projection: Pick<OrchestrationV2ThreadProjection, "providerThreads" | "runs" | "turnItems">,
  runs: ReadonlyArray<RunTrace>,
  session: OrchestrationV2ProviderThread,
): ReadonlyArray<RunTrace> {
  if (startedByScheduledFreshRun(projection, session)) return [];
  const native = (row: OrchestrationV2ProviderThread) =>
    row.nativeThreadRef?.nativeId == null
      ? undefined
      : `${row.nativeThreadRef.driver}:${row.nativeThreadRef.nativeId}`;
  // Accounts of one provider can share a native conversation, each with a row of its own.
  const own = new Set(
    projection.providerThreads
      .filter(
        (row) =>
          row.id === session.id || (native(row) !== undefined && native(row) === native(session)),
      )
      .map((row) => row.id),
  );
  const boundary = contextBoundaryOrdinal(projection);
  const writtenTo = new Set(
    runs.flatMap((run) => {
      const job = run.prompts === undefined ? undefined : privateSessionOf(projection, run);
      const { continuesRun } = run;
      const opensSession = run.ordinal === job?.firstRunOrdinal;
      return job !== undefined &&
        run.prompts?.some((prompt) => !sentForTheJob(prompt, { opensSession, continuesRun }))
        ? [job.id]
        : [];
    }),
  );
  let missed: Array<RunTrace> = [];
  for (const run of runs) {
    if (run.ordinal < boundary || run.status === "rolled_back" || !run.reachedModel) continue;
    if (run.providerThreadId !== null && own.has(run.providerThreadId)) {
      if (run.broughtHandoff) missed = [];
    } else {
      const job = privateSessionOf(projection, run);
      if (job === undefined || writtenTo.has(job.id)) missed.push(run);
    }
  }
  // One that still runs has not been answered, so it is not something to hand on.
  return missed.filter(
    (run) => !["preparing", "starting", "running", "waiting"].includes(run.status),
  );
}

/** Ordinal of the latest started, not rolled back, fresh-context run. Runs before it never reach a provider again. */
export function contextBoundaryOrdinal(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
): number {
  let boundary = 0;
  for (const run of projection.runs) {
    if (
      run.freshContext === true &&
      run.status !== "queued" &&
      run.status !== "rolled_back" &&
      !cancelledBeforeStart(run) &&
      run.ordinal > boundary &&
      !isScheduledFreshRun(run, projection.turnItems)
    ) {
      boundary = run.ordinal;
    }
  }
  return boundary;
}

/** Rows of runs from the latest context boundary on; all rows when nothing was cleared. */
export function turnItemsSinceContextBoundary(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
): { readonly boundary: number; readonly turnItems: OrchestrationV2ThreadProjection["turnItems"] } {
  const boundary = contextBoundaryOrdinal(projection);
  if (boundary === 0) return { boundary, turnItems: projection.turnItems };
  const kept = new Set(
    projection.runs.filter((run) => run.ordinal >= boundary).map((run) => run.id),
  );
  return {
    boundary,
    turnItems: projection.turnItems.filter((item) => item.runId !== null && kept.has(item.runId)),
  };
}

/**
 * Root provider threads another one has compacted past: resuming one would bring back the
 * history that compaction dropped, so a switch back starts a new session from a handoff instead.
 */
export function providerThreadsRetiredByCompaction(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "runs" | "turnItems"
  >,
  completedCompactions: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlySet<OrchestrationV2ProviderThread["id"]> {
  const roots = projection.providerThreads.filter(
    (providerThread) =>
      providerThread.appThreadId === projection.thread.id && providerThread.ownerNodeId === null,
  );
  const rootIds = new Set(roots.map((providerThread) => providerThread.id));
  // A fresh-session schedule run compacts its own side conversation, not the thread's.
  const ordinalOf = new Map(
    projection.runs.flatMap((run) =>
      run.status === "rolled_back" || isScheduledFreshRun(run, projection.turnItems)
        ? []
        : [[run.id, run.ordinal] as const],
    ),
  );
  const compactedAt = new Map<OrchestrationV2ProviderThread["id"], number>();
  for (const item of completedCompactions) {
    if (item.type !== "compaction" || item.status !== "completed") continue;
    if (item.providerThreadId === null || !rootIds.has(item.providerThreadId)) continue;
    const ordinal = item.runId === null ? undefined : ordinalOf.get(item.runId);
    if (ordinal === undefined) continue;
    compactedAt.set(
      item.providerThreadId,
      Math.max(ordinal, compactedAt.get(item.providerThreadId) ?? 0),
    );
  }
  const retired = new Set<OrchestrationV2ProviderThread["id"]>();
  for (const providerThread of roots) {
    // Imported, forked, and turn-0-rewound roots hold native history; pending reservations do not.
    const lastRunOrdinal =
      providerThread.lastRunOrdinal ?? (providerThread.nativeThreadRef === null ? null : 0);
    if (lastRunOrdinal === null) continue;
    for (const [compactedId, ordinal] of compactedAt) {
      if (compactedId !== providerThread.id && ordinal > lastRunOrdinal) {
        retired.add(providerThread.id);
        break;
      }
    }
  }
  return retired;
}
