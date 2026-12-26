import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import * as DateTime from "effect/DateTime";
import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
  monitorHoldsWakeCompletion,
} from "./orchestrationV2PendingBackgroundWork.ts";
import type { DecisionInboxItem } from "@t3tools/contracts/decisionInbox";
import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import { decisionInboxBucket } from "./decisionInbox.ts";

export type AgentAwarenessPhase =
  | "starting"
  | "running"
  | "waiting_for_approval"
  | "waiting_for_input"
  | "completed"
  | "failed"
  | "stale";

/** The activity row that stands for urgent decisions. No real thread has this id. */
export const DECISION_INBOX_ACTIVITY_THREAD_ID = ThreadId.make("decision-inbox");

/** On a thread link, asks the client to open that thread's decision inbox. */
export const DECISION_INBOX_LINK_SEARCH = "?view=inbox";

function isAttentionPhase(phase: AgentAwarenessPhase): boolean {
  return phase === "waiting_for_approval" || phase === "waiting_for_input";
}

/**
 * What the iOS Live Activity shows: only what waits on the user, urgent decisions first. Null
 * means there must be no card. Android, home-screen widgets and in-app status keep every row.
 */
export function attentionOnlyActivity(
  aggregate: RelayAgentActivityAggregateState | null,
): RelayAgentActivityAggregateState | null {
  const waiting = aggregate?.activities.filter((row) => isAttentionPhase(row.phase)) ?? [];
  const activities = [
    ...waiting.filter((row) => row.threadId === DECISION_INBOX_ACTIVITY_THREAD_ID),
    ...waiting.filter((row) => row.threadId !== DECISION_INBOX_ACTIVITY_THREAD_ID),
  ];
  const top = activities[0];
  if (!aggregate || !top) return null;
  return {
    title: aggregate.title,
    subtitle: `${top.status} · ${top.threadTitle}`,
    activeCount: activities.length,
    updatedAt: activities.reduce(
      (latest, row) => (row.updatedAt > latest ? row.updatedAt : latest),
      top.updatedAt,
    ),
    activities,
  };
}

export interface SubagentRequestAwareness {
  /** Stable for one wait, so each wait alerts once. */
  readonly requestId: string;
  /** The child's own update time, which moves whenever its request changes. */
  readonly updatedAt: DateTime.Utc;
  /** A card only the user can answer, rather than an approval. */
  readonly waitsForInput?: boolean;
}

/**
 * Turn items that can start or end a subagent's user-only wait: its secret, root or link card,
 * or a user message that moves past a link card. Filters that drop subagent transcript
 * updates must keep these, or the parent's "Input needed" never appears or never clears.
 */
export const turnItemCanChangeUserWait = (item: { readonly type: string }) =>
  item.type === "secret_request" ||
  item.type === "root_request" ||
  item.type === "link_request" ||
  item.type === "user_message";

/**
 * A link card still asks the user after the run that posted it ends. So does a background agent
 * that waits for an approval.
 */
export function requestOutlivesRun(
  thread: Pick<OrchestrationV2ThreadShell, "pendingRuntimeRequest" | "runningSubagentCount">,
): boolean {
  const request = thread.pendingRuntimeRequest;
  if (request === null) return false;
  return (
    request.userOnly === true ||
    (request.kind !== "user_input" && (thread.runningSubagentCount ?? 0) > 0)
  );
}

/**
 * What a T3 subagent or side chat waits on the user for, keyed so each wait alerts once. The
 * coordinator answers child questions, but not user-only cards. A wait only the user can end
 * has no card and outlives the run, so it skips the live-run gate; it is all a side chat sends.
 */
export function subagentUserWait(
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "activityRunStatus"
    | "creationSource"
    | "lineage"
    | "pendingBackgroundTasks"
    | "pendingRuntimeRequest"
    | "runningSubagentCount"
  >,
): { readonly id: string; readonly waitsForInput: boolean } | null {
  const subagent =
    thread.lineage.relationshipToParent === "subagent" && !isProviderNativeSubagentThread(thread);
  if (!subagent && thread.lineage.sideChat !== true) return null;
  const request = thread.pendingRuntimeRequest;
  if (
    subagent &&
    request !== null &&
    request.kind !== "auth_refresh" &&
    (request.kind !== "user_input" || request.userOnly === true) &&
    // The activity run stays set when a follow-up is queued behind a blocked run.
    (thread.activityRunStatus != null || requestOutlivesRun(thread))
  ) {
    return { id: request.id, waitsForInput: request.kind === "user_input" };
  }
  // The newest mark wins, ties by task id, so roster order never changes the wait. The mark time
  // is in the id so a re-mark alerts again; undated marks keep their older id.
  let task: { readonly taskId: string; readonly at: string } | null = null;
  for (const candidate of thread.pendingBackgroundTasks ?? []) {
    if (candidate.needsUserAction !== true) continue;
    const at = candidate.needsUserActionAt ?? "";
    if (task === null || at > task.at || (at === task.at && candidate.taskId > task.taskId)) {
      task = { taskId: candidate.taskId, at };
    }
  }
  if (task === null) return null;
  return {
    id: task.at === "" ? `background:${task.taskId}` : `background:${task.taskId}@${task.at}`,
    waitsForInput: true,
  };
}

export interface AgentAwarenessState {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly phase: AgentAwarenessPhase;
  readonly headline: string;
  readonly detail?: string;
  readonly modelTitle: string;
  readonly updatedAt: string;
  readonly deepLink: string;
}

function buildAgentAwarenessDeepLink(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): string {
  return `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
}

/** Urgent decisions as one count-only row that opens the Home thread's inbox. Null when none are waiting. */
export function projectDecisionInboxAwareness(input: {
  readonly environmentId: EnvironmentId;
  readonly homeThreadId: ThreadId;
  readonly items: ReadonlyArray<DecisionInboxItem>;
  readonly updatedAt: string;
}): AgentAwarenessState | null {
  const urgentCount = input.items.filter((item) => decisionInboxBucket(item) === "now").length;
  if (urgentCount === 0) return null;
  return {
    environmentId: input.environmentId,
    threadId: DECISION_INBOX_ACTIVITY_THREAD_ID,
    projectTitle: "Inbox",
    threadTitle: urgentCount === 1 ? "1 decision waiting" : `${urgentCount} decisions waiting`,
    phase: "waiting_for_input",
    headline: `${urgentCount} urgent`,
    modelTitle: "Decision inbox",
    updatedAt: input.updatedAt,
    deepLink: `${buildAgentAwarenessDeepLink({
      environmentId: input.environmentId,
      threadId: input.homeThreadId,
    })}${DECISION_INBOX_LINK_SEARCH}`,
  };
}

const WAKE_ACTIVITY_PREFIX = "wake:";

/**
 * The activity row that says a thread's wake waits for a person. No real thread has this id. The
 * thread keeps its own row: a wait there would hide a question its agent asks meanwhile, since a
 * phone alerts only when a row begins to wait.
 */
export const wakeActivityThreadId = (threadId: ThreadId): ThreadId =>
  ThreadId.make(`${WAKE_ACTIVITY_PREFIX}${threadId}`);

export const threadOfWakeActivity = (threadId: ThreadId): ThreadId | null =>
  threadId.startsWith(WAKE_ACTIVITY_PREFIX)
    ? ThreadId.make(threadId.slice(WAKE_ACTIVITY_PREFIX.length))
    : null;

/** Phones show the thread title over the project title, so together these are the whole alert. */
export function projectWaitingWakeAwareness(input: {
  readonly environmentId: EnvironmentId;
  readonly thread: Pick<OrchestrationV2ThreadShell, "id" | "modelSelection" | "title">;
  readonly since: string;
}): AgentAwarenessState {
  const { environmentId, thread } = input;
  return {
    environmentId,
    threadId: wakeActivityThreadId(thread.id),
    projectTitle: "Open it to run or drop the wake.",
    threadTitle: `A wake is waiting in ${thread.title}`,
    phase: "waiting_for_input",
    headline: headlineForPhase("waiting_for_input"),
    modelTitle: thread.modelSelection.model,
    updatedAt: input.since,
    deepLink: buildAgentAwarenessDeepLink({ environmentId, threadId: thread.id }),
  };
}

export interface ProjectThreadAwarenessV2Input {
  readonly environmentId: EnvironmentId;
  readonly project: Pick<Project, "title">;
  readonly thread: Pick<
    OrchestrationV2ThreadShell,
    | "activityRunStatus"
    | "delegatedFrom"
    | "id"
    | "lineage"
    | "latestRunBackgroundWake"
    | "latestRunQuiet"
    | "latestRunStopRequested"
    | "modelSelection"
    | "pendingBackgroundTasks"
    | "pendingRuntimeRequest"
    | "settledOverride"
    | "status"
    | "title"
    | "updatedAt"
  >;
  /** What a live subagent below this thread is waiting on the user for. */
  readonly pendingSubagentRequest?: SubagentRequestAwareness | null;
}

export function projectThreadAwarenessV2(
  input: ProjectThreadAwarenessV2Input,
): AgentAwarenessState | null {
  const { environmentId, project, thread } = input;
  const sideChat = thread.lineage.sideChat === true;
  if (!sideChat && !isListedThreadLineage(thread.lineage)) return null;
  const subagentRequest = input.pendingSubagentRequest ?? null;
  const phase = resolveThreadAwarenessPhaseV2(thread, subagentRequest);
  if (phase === null) {
    return null;
  }
  // A side chat only announces its result; its waits reach the user through its parent.
  if (sideChat && phase !== "completed" && phase !== "failed") return null;
  // A stopped run, or a scheduled check that said nothing, has no result to announce.
  if (
    phase === "completed" &&
    (thread.latestRunStopRequested === true || thread.latestRunQuiet === true)
  ) {
    return null;
  }
  // Like a local subagent's, a linked environment's task outcome reaches the user through its parent.
  if (thread.delegatedFrom != null && (phase === "completed" || phase === "failed")) {
    return null;
  }
  // Resolve the phase first so live or waiting work stays visible after settlement.
  const runStatus = thread.activityRunStatus ?? thread.status;
  if (
    thread.settledOverride === "settled" &&
    (phase === "completed" ||
      phase === "failed" ||
      (phase === "running" && runStatus === "completed")) &&
    !backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])
  ) {
    return null;
  }
  const detail =
    phase === "completed"
      ? "Review the completed task."
      : phase === "failed"
        ? "The agent run failed."
        : undefined;
  return {
    environmentId,
    threadId: thread.id,
    projectTitle: project.title,
    threadTitle: thread.title,
    phase,
    headline: headlineForPhase(phase),
    ...(detail === undefined ? {} : { detail }),
    modelTitle: thread.modelSelection.model,
    // A child's request leaves the parent's own timestamp alone. Alerts are
    // keyed by phase and time, so a second wait needs the child's time.
    updatedAt: DateTime.formatIso(
      subagentRequest === null
        ? thread.updatedAt
        : DateTime.max(thread.updatedAt, subagentRequest.updatedAt),
    ),
    deepLink: buildAgentAwarenessDeepLink({ environmentId, threadId: thread.id }),
  };
}

function resolveThreadAwarenessPhaseV2(
  thread: ProjectThreadAwarenessV2Input["thread"],
  subagentRequest: SubagentRequestAwareness | null,
): AgentAwarenessPhase | null {
  if (thread.pendingRuntimeRequest?.kind === "user_input") return "waiting_for_input";
  if (
    thread.pendingRuntimeRequest !== null &&
    thread.pendingRuntimeRequest.kind !== "auth_refresh"
  ) {
    return "waiting_for_approval";
  }
  if (backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? [])) {
    return "waiting_for_input";
  }
  // The parent can finish its own turn while a delegated child keeps working,
  // so a child's request outranks the parent's run status.
  if (subagentRequest !== null) {
    return subagentRequest.waitsForInput === true ? "waiting_for_input" : "waiting_for_approval";
  }
  switch (thread.activityRunStatus ?? thread.status) {
    case "preparing":
    case "starting":
      return "starting";
    case "running":
    case "waiting":
      return "running";
    case "completed":
      return backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) ||
        monitorHoldsWakeCompletion(thread)
        ? "running"
        : "completed";
    case "failed":
      return "failed";
    case "idle":
    case "queued":
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return null;
  }
}

function headlineForPhase(phase: AgentAwarenessPhase): string {
  switch (phase) {
    case "starting":
      return "Starting agent";
    case "running":
      return "Agent is working";
    case "waiting_for_approval":
      return "Approval needed";
    case "waiting_for_input":
      return "Waiting for input";
    case "completed":
      return "Agent finished";
    case "failed":
      return "Agent failed";
    case "stale":
      return "Update delayed";
  }
}
