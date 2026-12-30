import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DecisionInboxItem } from "@t3tools/contracts/decisionInbox";
import type {
  OrchestrationMessageContext,
  UnknownContextRecord,
} from "@t3tools/contracts/composerContext";
import {
  formatComposerContextReference,
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import * as Schema from "effect/Schema";

import type { ThreadRunSummary, ThreadRuntimeSummary } from "../state/models.ts";
import { formatAskHomeDecisionPrompt } from "./decisionInbox.ts";
import { composerTextClaims } from "../draftOrigin.ts";
import { decisionItemKey, type DecisionNoteSend } from "./decisionInboxAnswer.ts";

export const DECISION_CONTEXT_KIND = "decision";
const DECISION_SIDE_CHAT_NOTE_INSTRUCTION =
  "Work on the user's note and feedback for this decision. Investigate or draft what they asked for, then reply concisely with what you found or recommend so they can decide. If decision annotation or wake tools are available, record your summary and wake the card once finished.";
const DECISION_SIDE_CHAT_SECRET_HYGIENE_RULE =
  "Hard rule: Never ask the user to type a password, passcode, OTP, API key, or secret in chat, and never accept or run a command with a secret typed in chat (chat messages are persisted in transcripts). If the user offers to type one, stop them before they send it, never use it, and direct them to `request_secret`, the composer Add Secret action, or an interactive terminal pane instead. When the user proactively attaches a secret file reference via Add Secret, consume it from that file path without ever echoing, printing, or logging its value.";
const MAX_PERSISTED_DECISION_SIDE_CHATS = 200;

/**
 * Minimal non-sensitive link index safe to persist on disk (SQLite / localStorage).
 * Never includes card bodies, titles, facts, or guarded specifics.
 */
export interface PersistedDecisionSideChatEntry {
  readonly environmentId: EnvironmentId;
  readonly decisionKey: string;
  readonly threadId: ThreadId;
  readonly createdAt: string;
}

export interface DecisionSideChatRecord extends PersistedDecisionSideChatEntry {
  readonly item: DecisionInboxItem | null;
  readonly contextInjected: boolean;
  readonly lastNoteSentAt?: string | null | undefined;
}

export interface DecisionSideChatLink extends PersistedDecisionSideChatEntry {
  readonly item: DecisionInboxItem;
  readonly contextInjected: boolean;
  readonly lastNoteSentAt?: string | null | undefined;
}

export interface DecisionSideChatShellStatus {
  readonly archivedAt: string | null;
  readonly deletedAt?: string | null | undefined;
}

export type DecisionSideChatActivity = "idle" | "working" | "replied";

export interface DecisionSideChatActivityShell extends DecisionSideChatShellStatus {
  readonly runtime: Pick<ThreadRuntimeSummary, "status"> | null;
  readonly latestRun: Pick<ThreadRunSummary, "status" | "completedAt"> | null;
  readonly lastVisitedAt?: string | null | undefined;
}

const PersistedDecisionSideChatEntrySchema = Schema.Struct({
  environmentId: EnvironmentId,
  decisionKey: Schema.String,
  threadId: ThreadId,
  createdAt: Schema.String,
});

const PersistedDecisionSideChatStoreSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    entries: Schema.Array(PersistedDecisionSideChatEntrySchema),
  }),
);
const decodePersistedDecisionSideChatStore = Schema.decodeUnknownSync(
  PersistedDecisionSideChatStoreSchema,
);
const encodePersistedDecisionSideChatStore = Schema.encodeSync(
  PersistedDecisionSideChatStoreSchema,
);

function decisionSideChatStorageKey(environmentId: EnvironmentId, decisionKey: string): string {
  return `${environmentId}:${decisionKey}`;
}

export function decisionSideChatKeyForItem(
  environmentId: EnvironmentId,
  item: Pick<DecisionInboxItem, "project" | "itemId">,
): string {
  return decisionSideChatStorageKey(environmentId, decisionItemKey(item));
}

export function isDecisionSideChatShellLive(
  shell: DecisionSideChatShellStatus | null | undefined,
): boolean {
  return shell != null && shell.archivedAt === null && shell.deletedAt == null;
}

function isActiveSideChatStatus(status: ThreadRuntimeSummary["status"] | undefined): boolean {
  return (
    status === "preparing" ||
    status === "queued" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting"
  );
}

/**
 * Observes a linked ticket side chat's live run/visit state so waiting cards can reflect active
 * background work or a fresh unvisited reply (ready for domain-level wake events).
 */
export function resolveDecisionSideChatActivity(
  shell: DecisionSideChatActivityShell | null | undefined,
  options?: { readonly wakeAfterAt?: string | null | undefined },
): DecisionSideChatActivity {
  if (!isDecisionSideChatShellLive(shell) || shell == null) return "idle";
  if (isActiveSideChatStatus(shell.runtime?.status)) return "working";
  const completedAt = shell.latestRun?.completedAt;
  if (completedAt == null || shell.latestRun?.status !== "completed") return "idle";
  const completedMs = Date.parse(completedAt);
  if (!Number.isFinite(completedMs)) return "idle";
  if (shell.lastVisitedAt === undefined) {
    const wakeAfterMs = options?.wakeAfterAt ? Date.parse(options.wakeAfterAt) : Number.NaN;
    return Number.isFinite(wakeAfterMs) && completedMs > wakeAfterMs ? "replied" : "idle";
  }
  const visitedMs = shell.lastVisitedAt !== null ? Date.parse(shell.lastVisitedAt) : Number.NaN;
  if (Number.isFinite(visitedMs) && visitedMs >= completedMs) return "idle";
  return "replied";
}

function compareCreatedAtNewestFirst(left: string, right: string): number {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  const leftValid = Number.isFinite(leftMs);
  const rightValid = Number.isFinite(rightMs);
  if (leftValid && rightValid && leftMs !== rightMs) {
    return rightMs - leftMs;
  }
  if (leftValid !== rightValid) {
    return leftValid ? -1 : 1;
  }
  return right.localeCompare(left);
}

function normalizePersistedDecisionSideChats(
  entries: ReadonlyArray<PersistedDecisionSideChatEntry>,
): ReadonlyArray<PersistedDecisionSideChatEntry> {
  const sanitized: PersistedDecisionSideChatEntry[] = [];
  for (const entry of entries) {
    const decisionKey = entry.decisionKey.trim();
    const createdAt = entry.createdAt.trim();
    if (decisionKey.length === 0 || createdAt.length === 0) continue;
    // Strip everything except the minimal non-sensitive link index.
    sanitized.push({
      environmentId: entry.environmentId,
      decisionKey,
      threadId: entry.threadId,
      createdAt,
    });
  }
  sanitized.sort((left, right) => compareCreatedAtNewestFirst(left.createdAt, right.createdAt));

  const seenDecisionKeys = new Set<string>();
  const seenThreads = new Set<string>();
  const deduped: PersistedDecisionSideChatEntry[] = [];
  for (const entry of sanitized) {
    const decisionStorageKey = decisionSideChatStorageKey(entry.environmentId, entry.decisionKey);
    const threadStorageKey = `${entry.environmentId}:${entry.threadId}`;
    if (seenDecisionKeys.has(decisionStorageKey) || seenThreads.has(threadStorageKey)) {
      continue;
    }
    seenDecisionKeys.add(decisionStorageKey);
    seenThreads.add(threadStorageKey);
    deduped.push(entry);
    if (deduped.length >= MAX_PERSISTED_DECISION_SIDE_CHATS) break;
  }
  return deduped;
}

export function serializePersistedDecisionSideChats(
  entries: ReadonlyArray<PersistedDecisionSideChatEntry>,
): string {
  return encodePersistedDecisionSideChatStore({
    version: 1,
    entries: normalizePersistedDecisionSideChats(entries),
  });
}

export function parsePersistedDecisionSideChats(
  raw: string | null | undefined,
): ReadonlyArray<PersistedDecisionSideChatEntry> {
  if (!raw) return [];
  try {
    const decoded = decodePersistedDecisionSideChatStore(raw);
    return normalizePersistedDecisionSideChats(decoded.entries);
  } catch {
    return [];
  }
}

export function hydratePersistedDecisionSideChatsInMap(
  current: Readonly<Record<string, DecisionSideChatRecord>>,
  entries: ReadonlyArray<PersistedDecisionSideChatEntry>,
  liveItems?: ReadonlyArray<DecisionInboxItem> | undefined,
): Readonly<Record<string, DecisionSideChatRecord>> {
  if (entries.length === 0) return current;
  let liveByKey: Map<string, DecisionInboxItem> | undefined;
  if (liveItems && liveItems.length > 0) {
    liveByKey = new Map();
    for (const item of liveItems) {
      liveByKey.set(decisionItemKey(item), item);
    }
  }
  const existingThreads = new Set<string>();
  for (const record of Object.values(current)) {
    existingThreads.add(`${record.environmentId}:${record.threadId}`);
  }
  let changed = false;
  const next: Record<string, DecisionSideChatRecord> = { ...current };
  for (const entry of normalizePersistedDecisionSideChats(entries)) {
    const key = decisionSideChatStorageKey(entry.environmentId, entry.decisionKey);
    const threadKey = `${entry.environmentId}:${entry.threadId}`;
    if (key in next || existingThreads.has(threadKey)) continue;
    existingThreads.add(threadKey);
    next[key] = {
      ...entry,
      item: liveByKey?.get(entry.decisionKey) ?? null,
      contextInjected: false,
    };
    changed = true;
  }
  return changed ? next : current;
}

export function reconcileDecisionSideChatItemsInMap(
  current: Readonly<Record<string, DecisionSideChatRecord>>,
  environmentId: EnvironmentId,
  items: ReadonlyArray<DecisionInboxItem>,
): Readonly<Record<string, DecisionSideChatRecord>> {
  if (items.length === 0) return current;
  const byKey = new Map<string, DecisionInboxItem>();
  for (const item of items) {
    byKey.set(decisionItemKey(item), item);
  }
  let changed = false;
  const next: Record<string, DecisionSideChatRecord> = {};
  for (const [key, record] of Object.entries(current)) {
    if (record.environmentId === environmentId) {
      const fresh = byKey.get(record.decisionKey);
      if (fresh !== undefined && fresh !== record.item) {
        next[key] = { ...record, item: fresh };
        changed = true;
        continue;
      }
    }
    next[key] = record;
  }
  return changed ? next : current;
}

export function resolveDecisionSideChatLink(
  record: DecisionSideChatRecord | null | undefined,
  fallbackItem?: DecisionInboxItem | null | undefined,
): DecisionSideChatLink | null {
  if (record == null) return null;
  const item = record.item ?? fallbackItem ?? null;
  if (item === null) return null;
  return {
    environmentId: record.environmentId,
    decisionKey: record.decisionKey,
    threadId: record.threadId,
    item,
    contextInjected: record.contextInjected,
    createdAt: record.createdAt,
    ...(record.lastNoteSentAt !== undefined ? { lastNoteSentAt: record.lastNoteSentAt } : {}),
  };
}

export function findDecisionSideChatForThread<
  T extends Pick<PersistedDecisionSideChatEntry, "environmentId" | "threadId">,
>(links: Readonly<Record<string, T>>, environmentId: EnvironmentId, threadId: ThreadId): T | null {
  for (const link of Object.values(links)) {
    if (link.environmentId === environmentId && link.threadId === threadId) {
      return link;
    }
  }
  return null;
}

export function reconcileDecisionSideChatLinks<
  T extends Pick<PersistedDecisionSideChatEntry, "environmentId" | "threadId">,
>(
  links: Readonly<Record<string, T>>,
  readShell: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => DecisionSideChatShellStatus | null | undefined,
): Readonly<Record<string, T>> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, link] of Object.entries(links)) {
    if (isDecisionSideChatShellLive(readShell(link.environmentId, link.threadId))) {
      next[key] = link;
    } else {
      changed = true;
    }
  }
  return changed ? next : links;
}

export function setDecisionSideChatLinkInMap<
  T extends Pick<PersistedDecisionSideChatEntry, "environmentId" | "decisionKey" | "threadId">,
>(links: Readonly<Record<string, T>>, link: T): Readonly<Record<string, T>> {
  const key = decisionSideChatStorageKey(link.environmentId, link.decisionKey);
  const next: Record<string, T> = {};
  for (const [existingKey, existing] of Object.entries(links)) {
    // Keep a 1:1 link per thread and per (environment, decision).
    if (
      existingKey === key ||
      (existing.environmentId === link.environmentId && existing.threadId === link.threadId)
    ) {
      continue;
    }
    next[existingKey] = existing;
  }
  next[key] = link;
  return next;
}

export function removeDecisionSideChatLinkFromMap<T>(
  links: Readonly<Record<string, T>>,
  environmentId: EnvironmentId,
  decisionKey: string,
): Readonly<Record<string, T>> {
  const key = decisionSideChatStorageKey(environmentId, decisionKey);
  if (!(key in links)) return links;
  const { [key]: _removed, ...rest } = links;
  return rest;
}

export function removeDecisionSideChatByThreadFromMap<
  T extends Pick<PersistedDecisionSideChatEntry, "environmentId" | "threadId">,
>(
  links: Readonly<Record<string, T>>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): Readonly<Record<string, T>> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, link] of Object.entries(links)) {
    if (link.environmentId === environmentId && link.threadId === threadId) {
      changed = true;
      continue;
    }
    next[key] = link;
  }
  return changed ? next : links;
}

export function updateDecisionSideChatContextInjectedInMap<
  T extends Pick<PersistedDecisionSideChatEntry, "environmentId" | "threadId"> & {
    readonly contextInjected: boolean;
  },
>(
  links: Readonly<Record<string, T>>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  contextInjected: boolean,
): Readonly<Record<string, T>> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [key, link] of Object.entries(links)) {
    if (
      link.environmentId === environmentId &&
      link.threadId === threadId &&
      link.contextInjected !== contextInjected
    ) {
      next[key] = { ...link, contextInjected };
      changed = true;
    } else {
      next[key] = link;
    }
  }
  return changed ? next : links;
}

export function shouldAttachDecisionSideChatContext(input: {
  readonly link: DecisionSideChatLink | null;
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
  readonly hasStarted: boolean;
}): boolean {
  if (input.link === null || input.link.contextInjected || input.hasStarted) return false;
  return !isSlashCommand({ text: input.text, attachments: input.attachments ?? [] });
}

function decisionContextRecord(
  item: DecisionInboxItem,
  instruction?: string | undefined,
): UnknownContextRecord {
  const desk = item.desk?.trim();
  const label = sanitizeComposerContextLabel(item.title, DECISION_CONTEXT_KIND);
  const prompt = [
    formatAskHomeDecisionPrompt(item),
    ...(instruction ? [instruction] : []),
    DECISION_SIDE_CHAT_SECRET_HYGIENE_RULE,
  ].join("\n\n");
  return {
    version: 1,
    kind: DECISION_CONTEXT_KIND,
    contextId: toKindScopedComposerContextId(
      DECISION_CONTEXT_KIND,
      `${item.project}:${item.itemId}`,
    ),
    label,
    payload: {
      itemId: item.itemId,
      project: item.project,
      title: item.title,
      ...(item.cardRevision == null ? {} : { cardRevision: item.cardRevision }),
      ...(item.contentDigest == null ? {} : { contentDigest: item.contentDigest }),
      ...(item.contentChangedAt == null ? {} : { contentChangedAt: item.contentChangedAt }),
      ...(desk ? { desk } : {}),
      prompt,
    },
  };
}

/**
 * Attaches the decision's structured context as a wire-compatible `UnknownContextRecord` so any
 * server projects it into `<t3-context>` for the provider while clients keep the user bubble clean.
 */
export function buildDecisionSideChatMessagePayload(input: {
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly item: DecisionInboxItem;
  readonly instruction?: string | undefined;
}): {
  readonly text: string;
  readonly context: OrchestrationMessageContext;
} {
  const record = decisionContextRecord(input.item, input.instruction);
  const reference = formatComposerContextReference({
    kind: record.kind,
    contextId: record.contextId,
    label: record.label,
  });
  const existingRecords = (input.context?.records ?? []).filter(
    (candidate) => candidate.contextId !== record.contextId,
  );
  const context: OrchestrationMessageContext = {
    ...(input.context ?? { version: 1 as const }),
    version: 1,
    records: [...existingRecords, record],
  };
  const trimmed = input.text.trimEnd();
  const text = trimmed.length > 0 ? `${trimmed}\n\n${reference}` : reference;
  return { text, context };
}

/**
 * Builds the first-turn payload when a quick note from the inbox card lazily starts a ticket side
 * chat: keeps the visible user bubble to the user's note while attaching the hidden decision
 * context and concise work instruction for the agent.
 */
export function buildDecisionSideChatNotePayload(
  item: DecisionInboxItem,
  note: string,
): {
  readonly text: string;
  readonly context: OrchestrationMessageContext;
} {
  return buildDecisionSideChatMessagePayload({
    text: note.trim(),
    item,
    instruction: DECISION_SIDE_CHAT_NOTE_INSTRUCTION,
  });
}

export function decisionSideChatNote(
  item: DecisionInboxItem,
  note: DecisionNoteSend,
  attachContext: boolean,
) {
  const payload = attachContext
    ? buildDecisionSideChatNotePayload(item, note.text)
    : { text: note.text };
  return {
    ...payload,
    ...composerTextClaims(attachContext ? { text: note.text } : note, payload.text, note.tap),
  };
}
