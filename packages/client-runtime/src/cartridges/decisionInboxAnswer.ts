import type {
  DecisionInboxAnswerRequest,
  DecisionInboxItem,
  DecisionInboxListResponse,
  DecisionInboxStatus,
  DecisionInboxUrgency,
} from "@t3tools/contracts";

import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { groupDecisionInboxItems } from "./decisionInbox.ts";

export interface DecisionAnswerDraft {
  /** Choice key to the option the user picked. */
  readonly values: Readonly<Record<string, string>>;
  readonly rows: ReadonlyArray<string>;
  readonly note: string;
}

type DecisionItemRef = Pick<DecisionInboxItem, "project" | "itemId">;

export function decisionItemKey(item: DecisionItemRef): string {
  return JSON.stringify([item.project, item.itemId]);
}

/** Includes what the user is confirming, so a pick never carries over to changed titles or specifics. */
export function decisionDraftKey(item: DecisionInboxItem): string {
  return JSON.stringify([
    item.project,
    item.itemId,
    item.title,
    item.guard?.specifics ?? null,
    item.choices.map((choice) => [
      choice.key,
      choice.options.map((option) => [option.id, option.label, option.outcome]),
    ]),
    item.rows?.items.map((row) => [row.v, row.label]) ?? null,
  ]);
}

/** A choice starts unanswered even when it has a suggestion; the user must pick. */
export function initialDecisionAnswerDraft(item: DecisionInboxItem): DecisionAnswerDraft {
  return {
    values: {},
    rows: item.rows?.items.filter((row) => row.on).map((row) => row.v) ?? [],
    note: "",
  };
}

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

const EXACT_TEXT_PATTERN = /exact text/iu;

export function shouldAutoExpandDecisionContext(
  item: Pick<DecisionInboxItem, "kind" | "why" | "body">,
): boolean {
  return (
    item.kind === "approval" ||
    EXACT_TEXT_PATTERN.test(item.why) ||
    EXACT_TEXT_PATTERN.test(item.body)
  );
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
    readonly submissionKey?: string | null;
  },
): DecisionInboxAnswerRequest {
  const note = draft.note.trim();
  const contentDigest = options?.contentDigest;
  const submissionKey = options?.submissionKey;
  return {
    itemId: item.itemId,
    project: item.project,
    ...(item.asker === undefined ? {} : { inReplyTo: item.asker.messageId }),
    values: { ...draft.values },
    ...(item.rows === undefined ? {} : { rows: { [item.rows.key]: draft.rows } }),
    ...(note ? { note } : {}),
    ...(specificsHash === null ? {} : { specificsHash }),
    ...(choicesHash == null ? {} : { choicesHash }),
    ...(contentDigest == null ? {} : { contentDigest }),
    ...(submissionKey == null ? {} : { submissionKey }),
  };
}

export type DecisionInboxFailure =
  | "specifics-changed"
  | "specifics-unreadable"
  | "closed"
  | "unavailable"
  | "unconfirmed"
  | "rejected";

export function classifyDecisionInboxFailure(error: unknown): DecisionInboxFailure {
  const { reason } = (typeof error === "object" && error !== null ? error : {}) as Partial<
    Record<"reason", unknown>
  >;
  switch (reason) {
    case "decision_specifics_hash_mismatch":
    case "decision_specifics_hash_required":
      return "specifics-changed";
    case "decision_specifics_unhashable":
      return "specifics-unreadable";
    case "decision_closed":
    case "decision_not_found":
      return "closed";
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

export function withDecisionStatus(
  response: DecisionInboxListResponse,
  item: DecisionItemRef,
  status: DecisionInboxStatus,
): DecisionInboxListResponse {
  const key = decisionItemKey(item);
  return {
    ...response,
    items: response.items.map((candidate) =>
      decisionItemKey(candidate) === key ? { ...candidate, status } : candidate,
    ),
  };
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

export interface DecisionInboxSelection {
  readonly bucket: DecisionInboxUrgency;
  readonly items: ReadonlyArray<DecisionInboxItem>;
  readonly item: DecisionInboxItem;
  readonly index: number;
}

const BUCKETS = ["now", "today", "later"] as const;

/** The item to show for what the user last picked, which may have closed or moved since. */
export function resolveDecisionSelection(
  groups: Readonly<Record<DecisionInboxUrgency, ReadonlyArray<DecisionInboxItem>>>,
  picked: { readonly bucket: DecisionInboxUrgency | null; readonly itemKey: string | null },
): DecisionInboxSelection | null {
  const bucket =
    picked.bucket !== null && groups[picked.bucket].length > 0
      ? picked.bucket
      : BUCKETS.find((candidate) => groups[candidate].length > 0);
  if (bucket === undefined) return null;
  const items = groups[bucket];
  const index = Math.max(
    0,
    items.findIndex((item) => decisionItemKey(item) === picked.itemKey),
  );
  return { bucket, items, item: items[index]!, index };
}

/** The item that takes over once this one leaves its list. */
export function decisionAfter(selection: DecisionInboxSelection): DecisionInboxItem | null {
  return selection.items[selection.index + 1] ?? selection.items[selection.index - 1] ?? null;
}

export type DecisionInboxSection = "urgent" | "waiting";

export interface DecisionInboxWaitingGroup {
  readonly key: string;
  readonly name: string | null;
  readonly items: ReadonlyArray<DecisionInboxItem>;
}

export interface DecisionInboxQueue {
  readonly urgent: ReadonlyArray<DecisionInboxItem>;
  readonly waiting: ReadonlyArray<DecisionInboxItem>;
  readonly waitingGroups: ReadonlyArray<DecisionInboxWaitingGroup>;
}

export interface DecisionQueueSelection {
  readonly section: DecisionInboxSection;
  readonly items: ReadonlyArray<DecisionInboxItem>;
  readonly item: DecisionInboxItem;
  readonly index: number;
}

/** Splits open/deferred items into Urgent (`now`) and Waiting (`today` + `later`) with Waiting grouped by `item.group`. */
export function groupDecisionInboxQueue(
  items: ReadonlyArray<DecisionInboxItem>,
): DecisionInboxQueue {
  const buckets = groupDecisionInboxItems(items);
  const urgent = buckets.now;
  const waiting = [...buckets.today, ...buckets.later];
  const byGroup = new Map<string, { name: string | null; items: DecisionInboxItem[] }>();
  for (const item of waiting) {
    const key = item.group?.key ?? "";
    const existing = byGroup.get(key);
    if (existing) {
      existing.items.push(item);
    } else {
      byGroup.set(key, { name: item.group?.name ?? null, items: [item] });
    }
  }
  const waitingGroups: DecisionInboxWaitingGroup[] = [];
  for (const [key, entry] of byGroup) {
    waitingGroups.push({ key, name: entry.name, items: entry.items });
  }
  return { urgent, waiting, waitingGroups };
}

/**
 * Resolves the open decision in the queue. Never auto-jumps into `waiting` when `urgent` is empty,
 * so answering or deferring the last urgent item lands on "All caught up" with Waiting below.
 */
export function resolveDecisionQueueSelection(
  queue: DecisionInboxQueue,
  openItemKey: string | null,
  options?: { readonly fallbackToFirstUrgent?: boolean },
): DecisionQueueSelection | null {
  if (openItemKey !== null) {
    const urgentIndex = queue.urgent.findIndex((item) => decisionItemKey(item) === openItemKey);
    if (urgentIndex >= 0) {
      return {
        section: "urgent",
        items: queue.urgent,
        item: queue.urgent[urgentIndex]!,
        index: urgentIndex,
      };
    }
    const waitingIndex = queue.waiting.findIndex((item) => decisionItemKey(item) === openItemKey);
    if (waitingIndex >= 0) {
      return {
        section: "waiting",
        items: queue.waiting,
        item: queue.waiting[waitingIndex]!,
        index: waitingIndex,
      };
    }
  }
  if (options?.fallbackToFirstUrgent && queue.urgent.length > 0) {
    return {
      section: "urgent",
      items: queue.urgent,
      item: queue.urgent[0]!,
      index: 0,
    };
  }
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
