import {
  type DraftOrigin,
  type ComposerTap,
  composerTap,
  isTypedEdit,
  nextDraftOrigin,
  noteReplacedDraft,
} from "../draftOrigin.ts";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DecisionInboxAnswerRequest,
  DecisionInboxGuardClass,
  DecisionInboxItem,
  DecisionInboxListResponse,
  DecisionInboxStatus,
} from "@t3tools/contracts/decisionInbox";

import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";

import {
  computeDecisionChoicesHash,
  computeDecisionContentDigest,
  computeDecisionSpecificsHash,
  groupDecisionInboxItems,
  withDecisionItems,
  type DecisionInboxLiveState,
} from "./decisionInbox.ts";

export interface DecisionAnswerDraft {
  /** Fingerprint of the terms (`decisionDraftKey(item)`) these selections were made against. */
  readonly terms: string;
  /** Choice key to the option the user picked. */
  readonly values: Readonly<Record<string, string>>;
  readonly rows: ReadonlyArray<string>;
  readonly note: string;
  readonly noteOrigin?: DraftOrigin | undefined;
}

export type DecisionItemRef = Pick<DecisionInboxItem, "project" | "itemId">;

export function decisionItemKey(item: DecisionItemRef): string {
  return JSON.stringify([item.project, item.itemId]);
}

export function decisionDraftStoreKey(environmentId: EnvironmentId, item: DecisionItemRef): string {
  return JSON.stringify([environmentId, item.project, item.itemId]);
}

export const decisionUndoAtom = Atom.family((storeKey: string) =>
  Atom.make<{ readonly run: () => void } | null>(null).pipe(
    Atom.withLabel(`decision-undo:${storeKey}`),
  ),
);

/** The toast and every copy of this card share one Undo, even after the submitting view unmounts. */
export function offerDecisionUndo(
  registry: AtomRegistry.AtomRegistry,
  storeKey: string,
  durationMs: number,
  undo: () => void,
) {
  const atom = decisionUndoAtom(storeKey);
  const release = registry.mount(atom);
  let finished = false;
  const finish = () => {
    if (finished) return false;
    finished = true;
    const current = registry.get(atom) === action;
    if (current) registry.set(atom, null);
    release();
    return current;
  };
  const action = {
    run: () => {
      if (finish()) undo();
    },
  };
  registry.set(atom, action);
  Effect.runFork(Effect.delay(Effect.sync(finish), durationMs));
  return action.run;
}

/** A tool result only identifies the decision. Never reuse cached terms or fall back to a bare id. */
export function resolveInlineDecision(
  live: DecisionInboxLiveState,
  ref: DecisionItemRef,
  visibility: OrchestrationV2ProjectedTurnItem["visibility"],
) {
  const item =
    live.status === "live"
      ? live.response.items.find(
          (candidate) => candidate.project === ref.project && candidate.itemId === ref.itemId,
        )
      : undefined;
  const missing =
    live.status === "live" ? "removed" : live.status === "pending" ? "pending" : "unavailable";
  if (visibility !== "local") {
    return {
      kind: "inherited",
      key: decisionItemKey(ref),
      title: item ? decisionDisplayText(item.title) : ref.itemId,
      status: item?.status ?? missing,
    } as const;
  }
  if (!item) return { kind: missing } as const;
  if (item.status === "answered" || item.status === "resolved")
    return { kind: "answered", title: decisionDisplayText(item.title) } as const;
  const key = decisionItemKey(item);
  if (item.guard) {
    return {
      kind: "guarded",
      key,
      title: decisionDisplayText(item.title),
      badge: decisionRiskBadge(item) ?? IRREVERSIBLE_BADGES[item.guard.class],
      specifics: item.guard.specifics,
      status: item.status,
    } as const;
  }
  const selection: DecisionQueueSelection = {
    item,
    key,
    index: 0,
    items: [item],
    section: item.urgency === "now" && item.status !== "deferred" ? "urgent" : "waiting",
  };
  return { kind: "ordinary", selection } as const;
}

export function resolveDecisionAction(
  item: DecisionInboxItem,
  action: "defer" | "answer",
  threadId?: ThreadId,
) {
  const advance = threadId === undefined;
  if (!advance && item.guard) return null;
  if (action === "answer") return { action, advance } as const;
  if (item.status === "deferred") return null;
  return { action, advance, input: { project: item.project, itemId: item.itemId } } as const;
}

export function inlineDecisionStatus(
  kind: "pending" | "unavailable" | "removed" | DecisionInboxStatus,
) {
  switch (kind) {
    case "pending":
      return msg("Loading inbox");
    case "unavailable":
      return msg("Can't load the inbox");
    case "removed":
      return msg("No longer waiting");
    case "open":
      return msg("Waiting");
    case "deferred":
      return msg("Deferred");
    case "resolved":
    case "answered":
      return msg("Answered");
  }
}

/** Includes everything the user is confirming, so a pick never carries over to changed terms. */
export function decisionDraftKey(item: DecisionInboxItem): string {
  return JSON.stringify([
    item.project,
    item.itemId,
    item.cardRevision ?? null,
    item.title,
    item.stakes ?? null,
    decisionHasExactTextInBody(item) ? item.body : null,
    item.guard ? [item.guard.class, item.guard.specifics] : null,
    item.choices.map((choice) => [
      choice.key,
      choice.label,
      choice.options.map((option) => [option.id, option.label, option.outcome]),
    ]),
    item.rows
      ? [item.rows.key, item.rows.label, item.rows.items.map((row) => [row.v, row.label])]
      : null,
  ]);
}

/** A choice starts unanswered even when it has a suggestion; the user must pick. */
export function initialDecisionAnswerDraft(item: DecisionInboxItem): DecisionAnswerDraft {
  return {
    terms: decisionDraftKey(item),
    values: {},
    rows: item.rows?.items.filter((row) => row.on).map((row) => row.v) ?? [],
    note: "",
  };
}

/** Selections last only while the terms they were made against do; a typed note is kept. */
export function resolveDecisionAnswerDraft(
  item: DecisionInboxItem,
  saved: DecisionAnswerDraft | undefined,
): DecisionAnswerDraft {
  const terms = decisionDraftKey(item);
  if (saved?.terms === terms) return saved;
  return {
    terms,
    values: {},
    rows: item.rows?.items.filter((row) => row.on).map((row) => row.v) ?? [],
    note: saved?.note ?? "",
    ...(saved?.noteOrigin ? { noteOrigin: saved.noteOrigin } : {}),
  };
}

export function editDecisionNote(
  draft: DecisionAnswerDraft,
  note: string,
  source: "editor" | "dictation" | "unverified",
): DecisionAnswerDraft {
  const before = { text: draft.note, origin: draft.noteOrigin };
  noteReplacedDraft(before, { text: note });
  const typed = source === "dictation" || (source === "editor" && isTypedEdit(before, note));
  return { ...draft, note, noteOrigin: typed ? nextDraftOrigin(before, note, true) : undefined };
}

export const decisionNoteSend = (draft: DecisionAnswerDraft, tap: ComposerTap = composerTap()) => ({
  text: draft.note.trim(),
  origin: draft.noteOrigin,
  tap,
});
export type DecisionNoteSend = ReturnType<typeof decisionNoteSend>;

export function toggleDecisionRow(draft: DecisionAnswerDraft, value: string): DecisionAnswerDraft {
  return {
    ...draft,
    rows: draft.rows.includes(value)
      ? draft.rows.filter((row) => row !== value)
      : [...draft.rows, value],
  };
}

export function unansweredDecisionChoiceCount(
  item: DecisionInboxItem,
  draft: DecisionAnswerDraft,
): number {
  let remaining = 0;
  for (const choice of item.choices) {
    if (!choice.options.some((option) => option.id === draft.values[choice.key])) {
      remaining += 1;
    }
  }
  return remaining;
}

export function canConfirmDecision(item: DecisionInboxItem, draft: DecisionAnswerDraft): boolean {
  if (item.choices.length > 0) {
    return unansweredDecisionChoiceCount(item, draft) === 0;
  }
  if (item.rows !== undefined || item.kind === "done" || item.kind === "fyi") return true;
  // With nothing to pick, the note is the whole answer.
  return draft.note.trim().length > 0;
}

export function decisionOriginLabel(
  item: Pick<DecisionInboxItem, "desk" | "asker" | "project">,
): string {
  const desk = item.desk?.trim() || item.project;
  const asker = item.asker?.name.trim();
  return asker && asker !== desk ? `${desk} · ${asker}` : desk;
}

/** Display copy only. Keep the original item for draft identity, hashing and submission. */
export function decisionDisplayText(text: string): string {
  return text.replace(/\{\{(\p{L}[\p{L}\p{M} '’.-]*)\}\}/gu, "$1");
}

const EXACT_TEXT_PATTERN = /\bexact text\b/iu;

function decisionHasExactTextInBody(item: DecisionInboxItem): boolean {
  return (
    !item.guard &&
    Boolean(item.body.trim()) &&
    (item.kind === "approval" ||
      EXACT_TEXT_PATTERN.test(item.title) ||
      EXACT_TEXT_PATTERN.test(item.why) ||
      EXACT_TEXT_PATTERN.test(item.body))
  );
}

export function decisionContextKind(item: DecisionInboxItem): "exact-text" | "context" | null {
  if (decisionHasExactTextInBody(item)) return "exact-text";
  return item.statusSummary?.trim() ||
    item.facts?.length ||
    item.notes?.length ||
    item.stakes?.trim() ||
    item.reversible?.why.trim() ||
    item.body.trim() ||
    item.assumes?.length ||
    item.source?.trim() ||
    item.refs.length
    ? "context"
    : null;
}

export const DECISION_PREVIEW_LINES = { why: 3, specifics: 4 } as const;

export function decisionPreviewLabel(
  field: keyof typeof DECISION_PREVIEW_LINES,
  expanded: boolean,
  count: number,
) {
  if (expanded) return msg("Show less");
  return field === "specifics" ? msg`Show all (${{ count }} lines)` : msg("More");
}

const GUARD_BADGES: Record<DecisionInboxGuardClass, string> = {
  money: msg("Money guard"),
  signature: msg("Signature guard"),
  outward: msg("Outward guard"),
};

const IRREVERSIBLE_BADGES: Record<DecisionInboxGuardClass, string> = {
  money: msg("Irreversible · Money guard"),
  signature: msg("Irreversible · Signature guard"),
  outward: msg("Irreversible · Outward guard"),
};

export function decisionRiskBadge(item: DecisionInboxItem): string | null {
  // A guarded item counts as irreversible unless the asker says otherwise.
  if (item.guard)
    return (item.reversible?.value === true ? GUARD_BADGES : IRREVERSIBLE_BADGES)[item.guard.class];
  return item.reversible?.value === false ? msg("Irreversible") : null;
}

export function decisionAnswerSummaryLabel(
  item: DecisionInboxItem,
  draft: DecisionAnswerDraft,
): string | null {
  for (const choice of item.choices) {
    const option = choice.options.find((candidate) => candidate.id === draft.values[choice.key]);
    if (option) return option.label;
  }
  if (item.rows && draft.rows.length > 0) {
    const labels = item.rows.items
      .filter((row) => draft.rows.includes(row.v))
      .map((row) => row.label);
    if (labels.length > 0) return labels.join(", ");
  }
  const note = draft.note.trim();
  return note.length > 0 ? note : null;
}

export function buildDecisionAnswerRequest(
  item: DecisionInboxItem,
  draft: DecisionAnswerDraft,
  specificsHash: string | null,
  choicesHash?: string | null,
  options?: {
    readonly contentDigest?: string | null;
    readonly threadId?: ThreadId;
    readonly submissionKey?: string | null;
  },
): DecisionInboxAnswerRequest {
  const note = draft.note.trim();
  const contentDigest = options?.contentDigest;
  const submissionKey = options?.submissionKey;
  return {
    itemId: item.itemId,
    project: item.project,
    ...(item.asker?.messageId ? { inReplyTo: item.asker.messageId } : {}),
    values: { ...draft.values },
    ...(item.rows === undefined ? {} : { rows: { [item.rows.key]: draft.rows } }),
    ...(note ? { note } : {}),
    ...(specificsHash === null ? {} : { specificsHash }),
    ...(choicesHash == null ? {} : { choicesHash }),
    ...(contentDigest == null ? {} : { contentDigest }),
    ...(item.cardRevision === undefined ? {} : { cardRevision: item.cardRevision }),
    ...(submissionKey == null ? {} : { submissionKey }),
    ...(options?.threadId === undefined ? {} : { threadId: options.threadId }),
  };
}

export type PreparedDecisionAnswerRequest =
  | { readonly ok: true; readonly request: DecisionInboxAnswerRequest }
  | { readonly ok: false; readonly reason: "unanswered" | "specifics-unreadable" };

/** Validates and hashes the displayed terms into an answer request ready to send. */
export async function prepareDecisionAnswerRequest(
  item: DecisionInboxItem,
  draft: DecisionAnswerDraft,
  options?: { readonly submissionKey?: string | null; readonly threadId?: ThreadId },
): Promise<PreparedDecisionAnswerRequest> {
  if (
    (options?.threadId !== undefined &&
      (item.guard != null || draft.terms !== decisionDraftKey(item))) ||
    !canConfirmDecision(item, draft)
  ) {
    return { ok: false, reason: "unanswered" };
  }
  const specificsHash = item.guard
    ? await computeDecisionSpecificsHash(item.guard.specifics)
    : null;
  if (item.guard !== undefined && specificsHash === null) {
    return { ok: false, reason: "specifics-unreadable" };
  }
  const [choicesHash, contentDigest] = await Promise.all([
    computeDecisionChoicesHash(item.choices),
    computeDecisionContentDigest(item),
  ]);
  return {
    ok: true,
    request: buildDecisionAnswerRequest(item, draft, specificsHash, choicesHash, {
      ...options,
      contentDigest,
    }),
  };
}

export type DecisionInboxFailure =
  | "unsupported"
  | "denied"
  | "specifics-changed"
  | "specifics-unreadable"
  | "closed"
  | "unavailable"
  | "unconfirmed"
  | "rejected";

export function classifyDecisionInboxFailure(error: unknown): DecisionInboxFailure {
  const {
    _tag: tag,
    reason,
    status,
  } = (typeof error === "object" && error !== null ? error : {}) as Partial<
    Record<"_tag" | "reason" | "status", unknown>
  >;
  // Servers without this endpoint answer 404, or 200 with the web app's HTML, which fails to decode.
  if (tag === "RemoteEnvironmentAuthInvalidJsonError") return "unsupported";
  if (tag === "RemoteEnvironmentAuthUndeclaredStatusError" && status === 404) return "unsupported";
  if (
    tag === "EnvironmentScopeRequiredError" ||
    tag === "EnvironmentAuthorizationError" ||
    tag === "EnvironmentHttpForbiddenError"
  ) {
    return "denied";
  }
  if (tag === "DecisionInboxUnavailableError") return "unavailable";
  switch (reason) {
    case "decision_specifics_hash_mismatch":
    case "decision_specifics_hash_required":
      return "specifics-changed";
    case "decision_specifics_unhashable":
      return "specifics-unreadable";
    case "decision_closed":
    case "decision_not_found":
    case "decision_undo_too_late":
      return "closed";
    case "decision_undo_unsupported":
      return "unsupported";
    case "decision_answer_invalid":
      return "rejected";
    case "decision_inbox_unavailable":
    case "decision_inbox_not_configured":
      return "unavailable";
    default:
      // Any unrecognized failure may have happened after the server recorded the answer.
      return "unconfirmed";
  }
}

export function withDecisionReopened(response: DecisionInboxListResponse, item: DecisionInboxItem) {
  const key = decisionItemKey(item);
  return response.items.some((candidate) => decisionItemKey(candidate) === key)
    ? withDecisionStatus(response, item, "open")
    : withDecisionItems(response, [...response.items, { ...item, status: "open" }]);
}

export function withDecisionStatus(
  response: DecisionInboxListResponse,
  item: DecisionItemRef,
  status: DecisionInboxStatus,
): DecisionInboxListResponse {
  const key = decisionItemKey(item);
  const items = response.items.map((candidate) =>
    decisionItemKey(candidate) === key ? { ...candidate, status } : candidate,
  );
  return withDecisionItems(response, items);
}

/**
 * Whether the Home thread offers its inbox. An environment without one answers `source: null`, and
 * an older server fails some other way, so neither shows anything.
 */
export function offersDecisionInbox(input: {
  readonly response: DecisionInboxListResponse | null;
  readonly error: unknown;
}): boolean {
  if (
    input.response !== null &&
    (input.response.source !== null || input.response.items.length > 0)
  )
    return true;
  return input.error !== null && classifyDecisionInboxFailure(input.error) === "unavailable";
}

export type DecisionInboxSection = "urgent" | "waiting";

export interface DecisionInboxWaitingGroup {
  readonly key: string;
  readonly name: string | null;
  readonly kind: "named" | "deferred" | "other";
  readonly items: ReadonlyArray<DecisionInboxItem>;
}

export interface DecisionInboxQueue {
  readonly urgent: ReadonlyArray<DecisionInboxItem>;
  readonly waiting: ReadonlyArray<DecisionInboxItem>;
  readonly waitingGroups: ReadonlyArray<DecisionInboxWaitingGroup>;
}

export interface DecisionQueueSelectionTarget {
  readonly section: DecisionInboxSection;
  readonly key: string | null;
  readonly index: number;
}

export interface DecisionQueueSelection {
  readonly section: DecisionInboxSection;
  readonly key: string;
  readonly items: ReadonlyArray<DecisionInboxItem>;
  readonly item: DecisionInboxItem;
  readonly index: number;
}

/**
 * Splits open/deferred items into Urgent (`now`) and Waiting (`today` + `later`).
 * Waiting groups named items by `item.group` (or `item.badgeLabel`), ungrouped items into Other,
 * and deferred items into their own Deferred group.
 */
export function buildDecisionInboxQueue(
  items: ReadonlyArray<DecisionInboxItem>,
): DecisionInboxQueue {
  const buckets = groupDecisionInboxItems(items);
  const urgent = buckets.now;
  const waiting = [...buckets.today, ...buckets.later];

  const namedGroups = new Map<string, { readonly name: string; items: DecisionInboxItem[] }>();
  const otherItems: DecisionInboxItem[] = [];
  const deferredItems: DecisionInboxItem[] = [];

  for (const item of waiting) {
    if (item.status === "deferred") {
      deferredItems.push(item);
      continue;
    }
    const groupKey = item.group?.key ?? item.badgeLabel;
    const groupName = item.group?.name ?? item.badgeLabel;
    if (groupKey && groupName) {
      const existing = namedGroups.get(groupKey);
      if (existing) {
        existing.items.push(item);
      } else {
        namedGroups.set(groupKey, { name: groupName, items: [item] });
      }
    } else {
      otherItems.push(item);
    }
  }

  const waitingGroups: DecisionInboxWaitingGroup[] = [
    ...[...namedGroups.entries()].map(([key, group]) => ({
      key,
      name: group.name,
      kind: "named" as const,
      items: group.items,
    })),
    ...(otherItems.length > 0
      ? [{ key: "__other__", name: null, kind: "other" as const, items: otherItems }]
      : []),
    ...(deferredItems.length > 0
      ? [{ key: "__deferred__", name: null, kind: "deferred" as const, items: deferredItems }]
      : []),
  ];

  return { urgent, waiting, waitingGroups };
}

function selectionAt(
  section: DecisionInboxSection,
  items: ReadonlyArray<DecisionInboxItem>,
  index: number,
): DecisionQueueSelection | null {
  const item = items[index];
  return item === undefined ? null : { section, key: decisionItemKey(item), items, item, index };
}

/**
 * Resolves the open decision in the queue. Never auto-jumps into `waiting` when `urgent` is empty,
 * so answering or deferring the last urgent item lands on "All caught up" with Waiting below.
 */
export function resolveDecisionQueueSelection(
  queue: Pick<DecisionInboxQueue, "urgent" | "waiting">,
  target: string | DecisionQueueSelectionTarget | null,
  options?: { readonly fallbackToFirstUrgent?: boolean },
): DecisionQueueSelection | null {
  if (typeof target === "string") {
    const urgentIndex = queue.urgent.findIndex((item) => decisionItemKey(item) === target);
    if (urgentIndex >= 0) return selectionAt("urgent", queue.urgent, urgentIndex);
    const waitingIndex = queue.waiting.findIndex((item) => decisionItemKey(item) === target);
    if (waitingIndex >= 0) return selectionAt("waiting", queue.waiting, waitingIndex);
    return options?.fallbackToFirstUrgent ? selectionAt("urgent", queue.urgent, 0) : null;
  }

  if (target === null) {
    return options?.fallbackToFirstUrgent ? selectionAt("urgent", queue.urgent, 0) : null;
  }

  if (target.section === "urgent") {
    if (queue.urgent.length === 0) return null;
    const found =
      target.key === null
        ? -1
        : queue.urgent.findIndex((item) => decisionItemKey(item) === target.key);
    const index = found === -1 ? Math.min(target.index, queue.urgent.length - 1) : found;
    return selectionAt("urgent", queue.urgent, index);
  }

  if (queue.waiting.length > 0) {
    const found =
      target.key === null
        ? -1
        : queue.waiting.findIndex((item) => decisionItemKey(item) === target.key);
    const index = found === -1 ? Math.min(target.index, queue.waiting.length - 1) : found;
    const selected = selectionAt("waiting", queue.waiting, index);
    if (selected !== null) return selected;
  }

  return options?.fallbackToFirstUrgent ? selectionAt("urgent", queue.urgent, 0) : null;
}

/**
 * Finds an open decision by exact `decisionItemKey` first, then by bare `itemId` across projects.
 */
export function findDecisionQueueItemById(
  queue: Pick<DecisionInboxQueue, "urgent" | "waiting">,
  itemIdOrKey: string,
): DecisionQueueSelection | null {
  const target = itemIdOrKey.trim();
  if (target.length === 0) return null;

  const urgentKeyIndex = queue.urgent.findIndex((item) => decisionItemKey(item) === target);
  if (urgentKeyIndex >= 0) return selectionAt("urgent", queue.urgent, urgentKeyIndex);
  const waitingKeyIndex = queue.waiting.findIndex((item) => decisionItemKey(item) === target);
  if (waitingKeyIndex >= 0) return selectionAt("waiting", queue.waiting, waitingKeyIndex);

  // A project-qualified link must never fall through to a different item's bare id.
  if (target.startsWith('["')) return null;
  const urgentIdIndex = queue.urgent.findIndex((item) => item.itemId === target);
  if (urgentIdIndex >= 0) return selectionAt("urgent", queue.urgent, urgentIdIndex);
  const waitingIdIndex = queue.waiting.findIndex((item) => item.itemId === target);
  if (waitingIdIndex >= 0) return selectionAt("waiting", queue.waiting, waitingIdIndex);

  return null;
}

/** Next item inside the same queue section; returns null when the section is drained. */
export function decisionAfterInSection(
  selection: DecisionQueueSelection,
): DecisionInboxItem | null {
  return selection.items[selection.index + 1] ?? selection.items[selection.index - 1] ?? null;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/u;

/** Whole elapsed days since `createdAt` (local midnight for bare dates), or null when unparseable. */
export function decisionAgeWholeDays(createdAt: string, nowMs: number): number | null {
  let createdMs: number;
  if (DATE_ONLY.test(createdAt)) {
    const [year, month, day] = createdAt.split("-").map(Number);
    const localMidnight = DateTime.makeZoned(
      { year: year!, month: month!, day: day! },
      { timeZone: DateTime.zoneMakeLocal() },
    );
    if (Option.isNone(localMidnight)) return null;
    createdMs = DateTime.toEpochMillis(localMidnight.value);
  } else {
    createdMs = Date.parse(createdAt);
  }
  if (!Number.isFinite(createdMs)) return null;
  return Math.max(0, Math.floor((nowMs - createdMs) / 86_400_000));
}

/** "Dec 31", with the time once it is under a day away. Text that is no date stays as sent. */
export function formatDecisionDueDate(dueBy: string, nowMs: number, locale?: string): string {
  const time = Date.parse(dueBy);
  if (!Number.isFinite(time)) return dueBy;
  // A bare date parses as UTC midnight, which is the day before in the Americas.
  if (DATE_ONLY.test(dueBy))
    return new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    }).format(time);
  const soon = Math.abs(time - nowMs) < 24 * 60 * 60_000;
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    ...(soon ? { hour: "numeric", minute: "2-digit" } : {}),
  }).format(time);
}
