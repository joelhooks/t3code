import { HomeSummaryResponse } from "@t3tools/contracts/forkHttpApi";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DecisionInboxListResponse } from "@t3tools/contracts/decisionInbox";
import type * as HttpClient from "effect/http/HttpClient";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import { buildDecisionInboxQueue } from "./decisionInboxAnswer.ts";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import { arrayElementsEqual } from "../state/entities.ts";
import { executeConnectedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";
import type { EnvironmentThreadShell } from "../state/models.ts";
import { createEnvironmentCommand } from "../state/runtime.ts";
import {
  hasUnseenCompletion,
  resolveThreadListStatus,
  resolveThreadRequest,
} from "../state/threadStatus.ts";

const HOME_SUMMARY_REQUEST_TIMEOUT_MS = 6_000;
const HOME_SUMMARY_CACHE_MAX_AGE_MS = 30 * 60_000;

const CachedHomeSummarySchema = Schema.Struct({
  cachedAt: Schema.Number,
  summary: HomeSummaryResponse,
});
const decodeCachedHomeSummary = Schema.decodeUnknownSync(
  Schema.fromJsonString(CachedHomeSummarySchema),
);
const encodeCachedHomeSummary = Schema.encodeSync(Schema.fromJsonString(CachedHomeSummarySchema));

export function parseCachedHomeSummary(
  raw: string | null | undefined,
  nowMs: number,
): HomeSummaryResponse | null {
  if (!raw) return null;
  try {
    const parsed = decodeCachedHomeSummary(raw);
    if (
      !Number.isFinite(parsed.cachedAt) ||
      nowMs - parsed.cachedAt > HOME_SUMMARY_CACHE_MAX_AGE_MS
    ) {
      return null;
    }
    return parsed.summary.stale ? null : parsed.summary;
  } catch {
    return null;
  }
}

export function serializeCachedHomeSummary(
  summary: HomeSummaryResponse,
  nowMs: number,
): string | null {
  if (summary.stale || summary.summary === null || summary.summary.trim().length === 0) {
    return null;
  }
  return encodeCachedHomeSummary({ cachedAt: nowMs, summary });
}

export interface HomeThreadVisualConfig {
  readonly threadId: string | null;
  readonly label: string | null;
  readonly iconSvgPath: string | null;
  readonly iconViewBox: string | null;
  readonly iconFillRule: "evenodd" | "nonzero" | null;
}

function trimNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizeFillRule(value: unknown): "evenodd" | "nonzero" | null {
  return value === "evenodd" || value === "nonzero" ? value : null;
}

export function normalizeHomeThreadVisualConfig(
  raw:
    | {
        readonly threadId?: unknown;
        readonly label?: unknown;
        readonly iconSvgPath?: unknown;
        readonly iconViewBox?: unknown;
        readonly iconFillRule?: unknown;
      }
    | null
    | undefined,
): HomeThreadVisualConfig {
  return {
    threadId: trimNonEmptyString(raw?.threadId),
    label: trimNonEmptyString(raw?.label),
    iconSvgPath: trimNonEmptyString(raw?.iconSvgPath),
    iconViewBox: trimNonEmptyString(raw?.iconViewBox),
    iconFillRule: normalizeFillRule(raw?.iconFillRule),
  };
}

export function resolveEffectiveHomeThreadId(
  preference: string | null | undefined,
  buildDefault: string | null | undefined,
): string | null {
  if (preference === null) return null;
  return preference?.trim() || buildDefault?.trim() || null;
}

export function homeThreadIds(id: string | null): ReadonlySet<string> | null {
  return id ? new Set([id]) : null;
}

export function matchesAnchoredThread(
  thread: { readonly id: string; readonly environmentId: EnvironmentId },
  anchoredIds: ReadonlySet<string>,
): boolean {
  return (
    anchoredIds.has(thread.id) ||
    anchoredIds.has(scopedThreadKey(scopeThreadRef(thread.environmentId, ThreadId.make(thread.id))))
  );
}

export function resolveHomeDisplayLabel(
  parent: Pick<EnvironmentThreadShell, "id" | "environmentId" | "title">,
  visualConfig: HomeThreadVisualConfig,
): string {
  if (
    visualConfig.label &&
    visualConfig.threadId &&
    matchesAnchoredThread(parent, new Set([visualConfig.threadId]))
  ) {
    return visualConfig.label;
  }
  return parent.title;
}

export type HomeThreadCandidate = Pick<
  EnvironmentThreadShell,
  "archivedAt" | "environmentId" | "id" | "lineage"
> & {
  readonly delegatedFrom?: EnvironmentThreadShell["delegatedFrom"];
};

export function isHomeThreadChildOfIds(
  candidate: HomeThreadCandidate,
  anchoredIds: ReadonlySet<string>,
): boolean {
  if (anchoredIds.size === 0) return false;
  if (candidate.archivedAt !== null || candidate.lineage.sideChat) return false;
  if (matchesAnchoredThread(candidate, anchoredIds)) return false;
  if (candidate.lineage.relationshipToParent === "subagent") {
    if (
      candidate.lineage.parentThreadId !== null &&
      matchesAnchoredThread(
        { environmentId: candidate.environmentId, id: candidate.lineage.parentThreadId },
        anchoredIds,
      )
    ) {
      return true;
    }
    if (
      matchesAnchoredThread(
        { environmentId: candidate.environmentId, id: candidate.lineage.rootThreadId },
        anchoredIds,
      )
    ) {
      return true;
    }
  }
  return (
    candidate.delegatedFrom != null &&
    matchesAnchoredThread(
      {
        environmentId: candidate.delegatedFrom.environmentId,
        id: candidate.delegatedFrom.threadId,
      },
      anchoredIds,
    )
  );
}

export function collectAnchoredHomeChildren<T extends HomeThreadCandidate>(
  threads: readonly T[],
  anchoredIds: ReadonlySet<string> | null | undefined,
): T[] {
  if (!anchoredIds || anchoredIds.size === 0 || threads.length === 0) return [];
  const ancestorIds = new Set<string>(anchoredIds);
  const childKeys = new Set<string>();
  const children: T[] = [];

  for (const thread of threads) {
    if (thread.archivedAt === null && matchesAnchoredThread(thread, anchoredIds)) {
      ancestorIds.add(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)));
    }
  }

  let added = true;
  while (added) {
    added = false;
    for (const candidate of threads) {
      const candidateKey = scopedThreadKey(scopeThreadRef(candidate.environmentId, candidate.id));
      if (childKeys.has(candidateKey) || matchesAnchoredThread(candidate, anchoredIds)) continue;
      if (!isHomeThreadChildOfIds(candidate, ancestorIds)) continue;
      children.push(candidate);
      childKeys.add(candidateKey);
      ancestorIds.add(candidateKey);
      added = true;
    }
  }

  return children;
}

export function excludeAnchoredHomeThreads<T extends HomeThreadCandidate>(
  threads: readonly T[],
  anchoredIds: ReadonlySet<string> | null | undefined,
): readonly T[] {
  if (!anchoredIds || anchoredIds.size === 0 || threads.length === 0) return threads;
  const excludedKeys = new Set<string>();
  for (const child of collectAnchoredHomeChildren(threads, anchoredIds)) {
    excludedKeys.add(scopedThreadKey(scopeThreadRef(child.environmentId, child.id)));
  }
  const filtered = threads.filter((thread) => {
    if (matchesAnchoredThread(thread, anchoredIds)) return false;
    return !excludedKeys.has(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)));
  });
  return filtered.length === threads.length ? threads : filtered;
}

// Mobile navigation shells have already dropped children. Read the underlying
// shells only for a configured dock, keeping side chats in their own tabs.
export function homeThreadChildren(
  parent: EnvironmentThreadShell,
  shells: readonly EnvironmentThreadShell[],
): EnvironmentThreadShell[] {
  return collectAnchoredHomeChildren(
    shells,
    new Set([scopedThreadKey(scopeThreadRef(parent.environmentId, parent.id))]),
  );
}

// A stream elsewhere must not wake a mobile list that has settled its rows.
export function homeChildrenAtom(
  id: string | null,
  shells: Atom.Atom<readonly EnvironmentThreadShell[]>,
) {
  return Atom.make((get): readonly EnvironmentThreadShell[] => {
    if (!id) return [];
    return collectAnchoredHomeChildren(get(shells), new Set([id]));
  }).pipe(Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>));
}

export function homeParentAtom(
  id: string | null,
  shells: Atom.Atom<readonly EnvironmentThreadShell[]>,
) {
  return Atom.make((get): EnvironmentThreadShell | null => {
    if (!id) return null;
    const ids = new Set([id]);
    return (
      get(shells).find(
        (thread) => thread.archivedAt === null && matchesAnchoredThread(thread, ids),
      ) ?? null
    );
  });
}

export type HomeThreadIdentity = Pick<EnvironmentThreadShell, "environmentId" | "id" | "title">;

/** For chrome that only opens or names Home: holds through runs, requests and read marks. */
export function homeIdentityAtom(
  id: string | null,
  shells: Atom.Atom<readonly EnvironmentThreadShell[]>,
) {
  const parentAtom = homeParentAtom(id, shells);
  return Atom.make((get): HomeThreadIdentity | null => {
    const parent = get(parentAtom);
    if (parent === null) return null;
    return { environmentId: parent.environmentId, id: parent.id, title: parent.title };
  }).pipe(Atom.withEquality(sameHomeIdentity));
}

function sameHomeIdentity(left: HomeThreadIdentity | null, right: HomeThreadIdentity | null) {
  return (
    left?.environmentId === right?.environmentId &&
    left?.id === right?.id &&
    left?.title === right?.title
  );
}

export interface HomeThreadRow {
  readonly anchored?: boolean | undefined;
  readonly homeChild?: boolean | undefined;
}

export type HomeDockStatusTone = "attention" | "working" | "idle";
export type HomeDockIndicator = "attention" | "unread" | "working" | "idle";

export interface HomeDockStatusSummary {
  readonly tone: HomeDockStatusTone;
  readonly parentNeedsAttention: boolean;
  readonly parentUnread: boolean;
  readonly parentWorking: boolean;
  readonly pendingApprovalCount: number;
  readonly pendingInputCount: number;
  readonly pendingCount: number;
  readonly runningCount: number;
  readonly totalCount: number;
}

function isStatusWorking(status: ReturnType<typeof resolveThreadListStatus>): boolean {
  return status === "working" || status === "preparing" || status === "waiting";
}

function isThreadApprovalPending(thread: EnvironmentThreadShell): boolean {
  return thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval";
}

function childPriorityRank(thread: EnvironmentThreadShell): number {
  const request = resolveThreadRequest(thread);
  if (request === "approval") return 0;
  if (request !== null) return 1;
  if (isStatusWorking(resolveThreadListStatus(thread))) return 2;
  return 3;
}

export function orderHomeThreadChildren(
  children: readonly EnvironmentThreadShell[],
): EnvironmentThreadShell[] {
  if (children.length < 2) return [...children];
  return [...children].sort((left, right) => {
    const rankDiff = childPriorityRank(left) - childPriorityRank(right);
    if (rankDiff !== 0) return rankDiff;
    const leftUpdated = Date.parse(left.updatedAt) || 0;
    const rightUpdated = Date.parse(right.updatedAt) || 0;
    return rightUpdated - leftUpdated;
  });
}

export function summarizeHomeDockStatus(
  parent: EnvironmentThreadShell,
  children: readonly EnvironmentThreadShell[],
): HomeDockStatusSummary {
  const parentRequest = resolveThreadRequest(parent);
  const parentNeedsAttention = parentRequest !== null;
  const parentStatus = resolveThreadListStatus(parent);
  const parentWorking = !parentNeedsAttention && isStatusWorking(parentStatus);
  const parentUnread =
    !parentNeedsAttention &&
    parentStatus === "ready" &&
    parent.source?.latestRunBackgroundWake !== true &&
    hasUnseenCompletion(parent);

  let pendingApprovalCount = 0;
  let pendingInputCount = 0;
  let runningCount = 0;

  for (const child of children) {
    const request = resolveThreadRequest(child);
    if (request === "approval") {
      pendingApprovalCount += 1;
    } else if (request !== null) {
      pendingInputCount += 1;
    } else if (isStatusWorking(resolveThreadListStatus(child))) {
      runningCount += 1;
    }
  }

  const pendingCount = pendingApprovalCount + pendingInputCount;
  const tone: HomeDockStatusTone =
    parentNeedsAttention || pendingCount > 0
      ? "attention"
      : parentWorking || runningCount > 0
        ? "working"
        : "idle";

  return {
    tone,
    parentNeedsAttention,
    parentUnread,
    parentWorking,
    pendingApprovalCount,
    pendingInputCount,
    pendingCount,
    runningCount,
    totalCount: children.length,
  };
}

export function resolveHomeDockIndicator(
  summary: HomeDockStatusSummary,
  options?: { readonly selected?: boolean | undefined },
): HomeDockIndicator {
  if (summary.parentNeedsAttention || summary.pendingCount > 0) return "attention";
  if (!options?.selected && summary.parentUnread) return "unread";
  if (summary.parentWorking || summary.runningCount > 0) return "working";
  return "idle";
}

export interface FormatHomeDockSummaryInput {
  readonly serverSummary?: HomeSummaryResponse | null | undefined;
  readonly decisionInbox?: DecisionInboxListResponse | null | undefined;
  readonly parent: EnvironmentThreadShell;
  readonly children: readonly EnvironmentThreadShell[];
}

const urgentDecisions = (count: number) => msg`${{ count }} urgent`;
const approvalsWaiting = (count: number) =>
  msg`${plural(
    { count },
    {
      one: part`${{ count }} approval waiting`,
      other: part`${{ count }} approvals waiting`,
    },
  )}`;
const inputsWaiting = (count: number) => msg`${{ count }} waiting for input`;

export function formatHomeDockSummary(
  input: FormatHomeDockSummaryInput,
  resolve: M = mSource,
): string {
  const status = summarizeHomeDockStatus(input.parent, input.children);
  const parentApproval = isThreadApprovalPending(input.parent);
  const parentOtherRequest = !parentApproval && status.parentNeedsAttention;
  const totalApprovals = (parentApproval ? 1 : 0) + status.pendingApprovalCount;
  const totalInputs = (parentOtherRequest ? 1 : 0) + status.pendingInputCount;

  const approvalText = totalApprovals > 0 ? resolve(approvalsWaiting(totalApprovals)) : null;
  const inputText = totalInputs > 0 ? resolve(inputsWaiting(totalInputs)) : null;
  const runningText =
    status.runningCount > 0 ? resolve(msg`${{ count: status.runningCount }} running`) : null;

  const inbox = input.decisionInbox;
  if (inbox != null && inbox.source !== null) {
    const queue = buildDecisionInboxQueue(inbox.items);
    const parts: string[] = [];
    if (queue.urgent.length > 0) {
      parts.push(resolve(urgentDecisions(queue.urgent.length)));
    }
    if (approvalText !== null) {
      parts.push(approvalText);
    } else if (inputText !== null) {
      parts.push(inputText);
    }
    if (queue.waiting.length > 0) {
      parts.push(resolve(msg`${{ count: queue.waiting.length }} waiting`));
    }
    if (runningText !== null) {
      parts.push(runningText);
    }
    if (status.parentWorking && parts.length === 0) {
      parts.push(resolve(msg("Working")));
    }
    return parts.length > 0 ? parts.join(" · ") : resolve(msg("All clear"));
  }

  const server = input.serverSummary;
  const freshServerText =
    server != null && !server.stale && server.summary !== null && server.summary.trim().length > 0
      ? server.summary.trim()
      : null;

  if (freshServerText !== null) {
    const parts = [freshServerText];
    const serverApprovals = server?.counts?.pendingApprovals ?? 0;
    if (
      approvalText !== null &&
      serverApprovals === 0 &&
      !/\bapprovals?\b/iu.test(freshServerText)
    ) {
      parts.push(approvalText);
    }
    const serverRunning = server?.counts?.running ?? 0;
    if (runningText !== null && serverRunning === 0 && !/\brunning\b/iu.test(freshServerText)) {
      parts.push(runningText);
    }
    return parts.join(" · ");
  }

  const parts: string[] = [];
  if (approvalText !== null) {
    parts.push(approvalText);
  } else if (inputText !== null) {
    parts.push(inputText);
  }
  if (status.parentWorking && parts.length === 0) {
    parts.push(resolve(msg("Working")));
  }
  if (runningText !== null) {
    parts.push(runningText);
  }
  return parts.length > 0 ? parts.join(" · ") : resolve(msg("All clear"));
}

export interface HomeDockSummarySegments {
  readonly accentPrefix: string | null;
  readonly rest: string;
}

/** A server's own summary is English; the parts `formatHomeDockSummary` wrote are in the app's language. */
export function splitHomeDockSummaryAccent(
  summary: string,
  resolve: M = mSource,
): HomeDockSummarySegments {
  const trimmed = summary.trim();
  const separatorIndex = trimmed.indexOf(" · ");
  const head = separatorIndex === -1 ? trimmed : trimmed.slice(0, separatorIndex);
  const count = Number(/\d+/u.exec(head)?.[0]);
  if (
    /^\d+\s+(?:urgent|approvals?(?:\s+waiting)?|waiting\s+for\s+input\b)/iu.test(head) ||
    [urgentDecisions, approvalsWaiting, inputsWaiting].some(
      (message) => resolve(message(count)) === head,
    )
  ) {
    return {
      accentPrefix: head,
      rest: separatorIndex === -1 ? "" : trimmed.slice(separatorIndex),
    };
  }
  return { accentPrefix: null, rest: trimmed };
}

export function formatHomeDockCompactSummary(summary: string): string {
  const trimmed = summary.trim();
  const separatorIndex = trimmed.indexOf(" · ");
  return separatorIndex === -1 ? trimmed : trimmed.slice(0, separatorIndex);
}

export type HomeChildTrayState = "running" | "waiting" | "done";

export interface HomeChildTrayStatus {
  readonly state: HomeChildTrayState;
  readonly label: string;
}

function formatCompactElapsed(
  timestampIso: string | null | undefined,
  nowMs: number,
): string | null {
  if (!timestampIso) return null;
  const parsed = Date.parse(timestampIso);
  if (!Number.isFinite(parsed)) return null;
  const diffSeconds = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSeconds < 60) return "1m";
  const minutes = Math.floor(diffSeconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function formatHomeChildTrayStatus(
  child: EnvironmentThreadShell,
  nowMs: number,
  resolve: M = mSource,
): HomeChildTrayStatus {
  const request = resolveThreadRequest(child);
  const status = resolveThreadListStatus(child);
  let state: HomeChildTrayState;
  let baseLabel: string;
  if (request !== null) {
    state = "waiting";
    baseLabel = resolve(msg("Waiting"));
  } else if (isStatusWorking(status)) {
    state = "running";
    baseLabel = resolve(msg("Running"));
  } else {
    state = "done";
    baseLabel = resolve(msg("Done"));
  }
  const elapsed = formatCompactElapsed(child.updatedAt ?? child.createdAt, nowMs);
  return {
    state,
    label: elapsed ? `${baseLabel} · ${elapsed}` : baseLabel,
  };
}

export function nextHomeDockCompactState(currentCompact: boolean, offsetY: number): boolean {
  if (!currentCompact && offsetY > 28) return true;
  if (currentCompact && offsetY < 8) return false;
  return currentCompact;
}

export function formatHomeTrayBadgeLabel(
  summary: HomeDockStatusSummary,
  resolve: M = mSource,
): string | null {
  if (summary.totalCount === 0) return null;
  return resolve(
    msg`${plural(
      { count: summary.totalCount },
      {
        one: part`${{ count: summary.totalCount }} agent`,
        other: part`${{ count: summary.totalCount }} agents`,
      },
    )}`,
  );
}

export function createHomeSummaryEnvironmentCommand<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  return createEnvironmentCommand(runtime, {
    label: "environment-data:server:home-summary",
    execute: () =>
      executeConnectedEnvironmentHttpRequest({
        group: "homeSummary",
        method: "GET",
        url: (urls) => urls.get(),
        timeoutMs: HOME_SUMMARY_REQUEST_TIMEOUT_MS,
        request: ({ client, headers }) => client.get({ headers }),
      }),
  });
}
