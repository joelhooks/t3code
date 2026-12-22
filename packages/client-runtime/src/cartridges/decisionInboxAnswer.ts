import type {
  DecisionInboxAnswerRequest,
  DecisionInboxItem,
  DecisionInboxListResponse,
  DecisionInboxStatus,
  DecisionInboxUrgency,
} from "@t3tools/contracts";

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

/** Includes what the user is confirming, so a pick never carries over to changed specifics. */
export function decisionDraftKey(item: DecisionInboxItem): string {
  return JSON.stringify([
    item.project,
    item.itemId,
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

export function canConfirmDecision(item: DecisionInboxItem, draft: DecisionAnswerDraft): boolean {
  if (item.choices.length > 0) {
    return item.choices.every((choice) =>
      choice.options.some((option) => option.id === draft.values[choice.key]),
    );
  }
  if (item.rows !== undefined || item.kind === "done" || item.kind === "fyi") return true;
  // With nothing to pick, the note is the whole answer.
  return draft.note.trim().length > 0;
}

export function buildDecisionAnswerRequest(
  item: DecisionInboxItem,
  draft: DecisionAnswerDraft,
  specificsHash: string | null,
): DecisionInboxAnswerRequest {
  const note = draft.note.trim();
  return {
    itemId: item.itemId,
    project: item.project,
    ...(item.asker === undefined ? {} : { inReplyTo: item.asker.messageId }),
    values: { ...draft.values },
    ...(item.rows === undefined ? {} : { rows: { [item.rows.key]: draft.rows } }),
    ...(note ? { note } : {}),
    ...(specificsHash === null ? {} : { specificsHash }),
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
  const { _tag: tag, reason } = (
    typeof error === "object" && error !== null ? error : {}
  ) as Partial<Record<"_tag" | "reason", unknown>>;
  switch (reason) {
    case "decision_specifics_hash_mismatch":
    case "decision_specifics_hash_required":
      return "specifics-changed";
    case "decision_specifics_unhashable":
      return "specifics-unreadable";
    case "decision_closed":
    case "decision_not_found":
      return "closed";
    case "decision_inbox_unavailable":
    case "decision_inbox_not_configured":
      return "unavailable";
  }
  // The request may have been recorded before the connection dropped.
  return tag === "RemoteEnvironmentAuthTimeoutError" || tag === "RemoteEnvironmentAuthFetchError"
    ? "unconfirmed"
    : "rejected";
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

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/u;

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
