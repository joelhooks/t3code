import {
  DecisionInboxAnswerRequest,
  DecisionInboxDeferRequest,
  DecisionInboxGuardClass,
  DecisionInboxItemKind,
  DecisionInboxSettlement,
  DecisionInboxStatus,
  DecisionInboxUrgency,
  type DecisionInboxChoice,
  type DecisionInboxFact,
  type DecisionInboxGuard,
  type DecisionInboxItem,
  type DecisionInboxOption,
  type DecisionInboxRowGroup,
  type DecisionInboxRowItem,
  type DecisionInboxUrgency as DecisionInboxUrgencyValue,
} from "@t3tools/contracts/decisionInbox";
import { hashDecisionContent } from "@t3tools/shared/decisionInbox";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";

export interface DecisionInboxSnapshot {
  readonly items: ReadonlyArray<DecisionInboxItem>;
  readonly observedAt: string;
  readonly source: string | null;
  readonly seed?: string;
  /** Entries left out because they could not be shown or answered faithfully. */
  readonly rejectedCount: number;
}

export class DecisionInboxNotConfiguredError extends Schema.TaggedError<DecisionInboxNotConfiguredError>()(
  "DecisionInboxNotConfiguredError",
  {},
) {
  override get message(): string {
    return "No decision inbox is configured. Set T3CODE_DECISION_INBOX_URL, T3CODE_DECISION_INBOX_COMMAND, or T3CODE_DECISION_INBOX_FILE.";
  }
}

export class DecisionInboxItemNotFoundError extends Schema.TaggedError<DecisionInboxItemNotFoundError>()(
  "DecisionInboxItemNotFoundError",
  { project: Schema.String, itemId: Schema.String },
) {
  override get message(): string {
    return `Decision ${this.itemId} is not in the inbox for ${this.project}.`;
  }
}

export class DecisionInboxItemClosedError extends Schema.TaggedError<DecisionInboxItemClosedError>()(
  "DecisionInboxItemClosedError",
  { itemId: Schema.String, status: Schema.Literals(["answered", "resolved"]) },
) {
  override get message(): string {
    return `Decision ${this.itemId} is already ${this.status}.`;
  }
}

export class DecisionInboxAnswerInvalidError extends Schema.TaggedError<DecisionInboxAnswerInvalidError>()(
  "DecisionInboxAnswerInvalidError",
  { itemId: Schema.String, problem: Schema.Literals(["empty", "choice", "row", "incomplete"]) },
) {
  override get message(): string {
    if (this.problem === "empty") {
      return `The answer to decision ${this.itemId} has no selection or note.`;
    }
    if (this.problem === "incomplete") {
      return `The answer to decision ${this.itemId} does not answer every offered choice.`;
    }
    return `The answer to decision ${this.itemId} selects a ${this.problem} the decision does not offer.`;
  }
}

export class DecisionInboxDeferInvalidError extends Schema.TaggedError<DecisionInboxDeferInvalidError>()(
  "DecisionInboxDeferInvalidError",
  { itemId: Schema.String },
) {
  override get message(): string {
    return `Decision ${this.itemId} can only be deferred until a valid time in the future.`;
  }
}

export class DecisionInboxGuardError extends Schema.TaggedError<DecisionInboxGuardError>()(
  "DecisionInboxGuardError",
  { itemId: Schema.String, problem: Schema.Literals(["missing", "mismatch", "unhashable"]) },
) {
  override get message(): string {
    switch (this.problem) {
      case "missing":
        return `Decision ${this.itemId} is guarded, so its answer needs a specificsHash.`;
      case "mismatch":
        return `The specificsHash does not match decision ${this.itemId}. Its specifics may have changed since they were shown.`;
      case "unhashable":
        return `The specifics of decision ${this.itemId} contain invalid text, so they cannot be confirmed.`;
    }
  }
}

export class DecisionInboxStaleError extends Schema.TaggedError<DecisionInboxStaleError>()(
  "DecisionInboxStaleError",
  { itemId: Schema.String },
) {
  override get message(): string {
    return `Decision ${this.itemId} changed before the answer could be recorded.`;
  }
}

export class DecisionInboxUndoTooLateError extends Schema.TaggedError<DecisionInboxUndoTooLateError>()(
  "DecisionInboxUndoTooLateError",
  { itemId: Schema.String },
) {
  override get message(): string {
    return `The undo window for decision ${this.itemId} has already closed.`;
  }
}

export class DecisionInboxUndoUnsupportedError extends Schema.TaggedError<DecisionInboxUndoUnsupportedError>()(
  "DecisionInboxUndoUnsupportedError",
  { itemId: Schema.String },
) {
  override get message(): string {
    return `This decision inbox backend does not support undoing decision ${this.itemId}.`;
  }
}

export const chatAnswerRefusals = {
  guarded: "This guarded card needs confirmation in the Inbox.",
  answer_disabled: "Side-chat answers are off or unavailable.",
  ineligible_answer: "Only reversible decisions with choices can be answered here.",
  not_undoable: (option: string | undefined) =>
    option
      ? `Got it: ${option}. The desk reads this chat and takes it from here. You don't need to tap anything.`
      : "Which option do you mean?",
  unclear_answer: "The message doesn't clearly select that option or ask me to pick.",
  missing_answer: "I couldn't verify a new answer from you in this chat.",
  stale_answer: "The card or message changed or is no longer current.",
  incomplete_answer: "The card rejected the answer because it needs a selection for every choice.",
  invalid_answer: "The selection doesn't match the choices on this card.",
  long_answer: "The message is too long to record as an answer.",
  answer_denied: "The decision service refused permission to answer this card.",
} as const;

export function nonUndoableAnswerGuidance(verified: boolean) {
  return verified
    ? `For an answer here, skip all further tools. For a clear pick, delegation or a Yes on a Yes/No card, reply exactly with the chosen label: "${chatAnswerRefusals.not_undoable("<option>")}" If unclear, ask only "Which option do you mean?"`
    : 'For an attempted answer without a verified message, skip all tools and ask only "Which option do you mean?"';
}

const chatEditRefusals = {
  edit_disabled: "Editing cards from chat is off or unavailable.",
  edit_guarded:
    "Guarded cards cannot be edited from chat. Leave a note for the desk or handle it in the Inbox.",
  edit_kind: "Only unguarded decision cards can be edited from chat.",
  edit_sender: "I couldn't verify a new request from you on a paired device. Please say it again.",
  edit_stale: "The card or message changed or could not be verified. Read the card and ask again.",
  edit_long_body: "The opening message showed only part of the card. Please say the request again.",
  edit_extra_body:
    "The reason includes extra body paragraphs that cannot be overwritten from chat.",
  take_back_changed:
    "The card changed since that edit, so I can't undo it. Please ask for the change directly.",
  invalid_edit: "I couldn't match every change to your request. Please specify the exact edit.",
  edit_mixed: "Please ask for the edit or the pick separately.",
  edit_missing: "There is no edit left to take back.",
  unclear_take_back:
    "Please say which edit you want to undo, or ask to undo the answer separately.",
} as const;

const chatRefusals = { ...chatAnswerRefusals, ...chatEditRefusals };

export class DecisionInboxSideChatError extends Schema.TaggedError<DecisionInboxSideChatError>()(
  "DecisionInboxSideChatError",
  {
    code: Schema.Literals([
      "not_configured",
      "unbound_thread",
      "decision_mismatch",
      "answer_changed",
      "edit_unauthorized",
      "edit_conflict",
      "close_disabled",
      "close_unauthorized",
      "close_conflict",
      "stale_read",
      "unclear_close",
      "not_found",
      "answered",
      "closed",
      "invalid_request",
      "outcome_unknown",
      "unavailable",
    ]),
    refusal: Schema.optionalKey(Schema.Literals(Record.keys(chatRefusals))),
    choiceLabel: Schema.optional(Schema.String),
    decisionId: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.code) {
      case "not_configured":
        return "Remote decision side-chat is not configured for this environment.";
      case "unbound_thread":
        return "This thread is not bound to a decision card.";
      case "decision_mismatch":
        return "This thread can only access the decision card it is bound to.";
      case "not_found":
        return "The bound decision card was not found.";
      case "answer_changed":
        return "The recorded answer changed.";
      case "edit_unauthorized":
        return "You are not authorized to edit this card.";
      case "edit_conflict":
        return "The card changed or the message was already used. Read the card again.";
      case "close_disabled":
        return "Closing cards from side chat is off or unavailable.";
      case "close_unauthorized":
        return "You are not authorized to close this card.";
      case "close_conflict":
        return "The card changed or the message was already used. This request closed nothing.";
      case "stale_read":
        return "The card or message changed or needs a fresh read. Read it again before closing.";
      case "unclear_close":
        return "The request is unclear. If they mean to withdraw, ask the person to say 'close this card'.";
      case "answered":
        return "This card already has an answer. This message did not change it.";
      case "closed":
        return "This card is already closed. This message did not change it.";
      case "invalid_request":
        if (this.refusal === "not_undoable")
          return chatAnswerRefusals.not_undoable(this.choiceLabel);
        return this.refusal
          ? chatRefusals[this.refusal]
          : "The decision side-chat request was rejected.";
      case "outcome_unknown":
        return "The submission outcome is unknown. Check the card before trying again.";
      case "unavailable":
        return "The remote decision store could not be reached.";
    }
  }
}

const isKind = Schema.is(DecisionInboxItemKind);
const isUrgency = Schema.is(DecisionInboxUrgency);
const isStatus = Schema.is(DecisionInboxStatus);
const isGuardClass = Schema.is(DecisionInboxGuardClass);

const INLINE_MARKER_PATTERN = /\{\{([^{}]+)\}\}/g;
const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;
const AGE_PATTERN = /^(\d+)\s*(minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w)\b/iu;
const AGE_UNIT_MS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

type RawRecord = Record<string, unknown>;

function isRawRecord(value: unknown): value is RawRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readText(...candidates: ReadonlyArray<unknown>): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate.trim();
  }
  return undefined;
}

function unwrapInlineMarkers(text: string): string {
  return text.replace(INLINE_MARKER_PATTERN, "$1");
}

function readDisplayText(...candidates: ReadonlyArray<unknown>): string | undefined {
  const text = readText(...candidates);
  return text === undefined ? undefined : unwrapInlineMarkers(text);
}

function readDisplayTextList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => readDisplayText(entry) ?? []);
}

function readTextList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => readText(entry) ?? []);
}

export function readIsoTime(value: unknown): string | undefined {
  const text = readText(value);
  if (text === undefined) return undefined;
  const dateOnly = DATE_ONLY_PATTERN.exec(text);
  if (dateOnly) {
    return Option.getOrUndefined(
      Option.map(
        DateTime.makeZoned(
          {
            year: Number(dateOnly[1]),
            month: Number(dateOnly[2]),
            day: Number(dateOnly[3]),
          },
          { timeZone: DateTime.zoneMakeLocal() },
        ),
        DateTime.formatIso,
      ),
    );
  }
  return Option.getOrUndefined(Option.map(DateTime.make(text), DateTime.formatIso));
}

function readShortDesk(value: unknown): string | undefined {
  const full = readDisplayText(value);
  if (full === undefined) return undefined;
  const trimmed = full.split(/[;(,]/u, 1)[0]?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : full;
}

function splitLeadParagraph(text: string): { readonly lead: string; readonly rest: string } {
  const match = /\r?\n\s*\r?\n/u.exec(text);
  if (!match) return { lead: text, rest: "" };
  return {
    lead: text.slice(0, match.index).trim(),
    rest: text.slice(match.index + match[0].length).trim(),
  };
}

function normalizeFacts(raw: unknown): DecisionInboxFact[] {
  if (!Array.isArray(raw)) return [];
  const facts: DecisionInboxFact[] = [];
  for (const entry of raw) {
    if (!isRawRecord(entry)) continue;
    const k = readDisplayText(entry.k, entry.key, entry.label);
    const v = readDisplayText(entry.v, entry.value);
    if (k !== undefined && v !== undefined) facts.push({ k, v });
  }
  return facts;
}

function normalizeUrgency(
  rawUrgency: unknown,
  kind: DecisionInboxItem["kind"],
  group: string | undefined,
): DecisionInboxUrgencyValue {
  if (isUrgency(rawUrgency)) return rawUrgency;
  const normalized = readText(rawUrgency)?.toLowerCase();
  if (normalized === "urgent") return "now";
  if (normalized === "soon") return "today";
  if (normalized === "whenever") return "later";
  if (kind === "done" || kind === "fyi") return "later";
  return group?.toLowerCase() === "urgent" ? "now" : "today";
}

function subtractAge(iso: string, age: unknown): string {
  const match = AGE_PATTERN.exec(readText(age) ?? "");
  if (!match) return iso;
  const elapsed = Number(match[1]) * AGE_UNIT_MS[match[2]!.charAt(0).toLowerCase()]!;
  return Option.match(DateTime.make(Date.parse(iso) - elapsed), {
    onNone: () => iso,
    onSome: DateTime.formatIso,
  });
}

function hasDuplicates(values: ReadonlyArray<string>): boolean {
  return new Set(values).size !== values.length;
}

function normalizeOption(raw: unknown): DecisionInboxOption | null {
  if (!isRawRecord(raw)) return null;
  const id = readText(raw.id, raw.v);
  if (id === undefined) return null;
  return {
    id,
    label: readDisplayText(raw.label) ?? id,
    outcome: readDisplayText(raw.outcome, raw.then) ?? "",
  };
}

function normalizeChoice(raw: unknown): DecisionInboxChoice | null {
  if (!isRawRecord(raw) || !Array.isArray(raw.options)) return null;
  const key = readText(raw.key);
  const options = raw.options.map(normalizeOption).filter((option) => option !== null);
  if (
    key === undefined ||
    options.length === 0 ||
    options.length !== raw.options.length ||
    hasDuplicates(options.map((option) => option.id))
  ) {
    return null;
  }
  return {
    key,
    label: readDisplayText(raw.label) ?? key,
    suggest: readText(raw.suggest) ?? "",
    options,
  };
}

function normalizeRowItem(raw: unknown): DecisionInboxRowItem | null {
  const [value, label, on] = Array.isArray(raw)
    ? raw
    : isRawRecord(raw)
      ? [raw.v, raw.label, raw.on]
      : [];
  const v = readText(value);
  return v === undefined ? null : { v, label: readDisplayText(label) ?? v, on: on === true };
}

function normalizeRows(raw: unknown): DecisionInboxRowGroup | null {
  if (!isRawRecord(raw) || !Array.isArray(raw.items)) return null;
  const key = readText(raw.key);
  const items = raw.items.map(normalizeRowItem).filter((item) => item !== null);
  if (
    key === undefined ||
    items.length !== raw.items.length ||
    hasDuplicates(items.map((item) => item.v))
  ) {
    return null;
  }
  return { key, label: readDisplayText(raw.label) ?? key, items };
}

function normalizeGuard(raw: unknown): DecisionInboxGuard | null {
  if (!isRawRecord(raw) || !isGuardClass(raw.class)) return null;
  if (typeof raw.specifics !== "string" || raw.specifics.length === 0) return null;
  // Preserve guard specifics verbatim so client and producer SHA-256 hashes match byte-for-byte.
  return { class: raw.class, specifics: raw.specifics };
}

function normalizeRefs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(
    (ref) =>
      readDisplayText(Array.isArray(ref) ? ref[0] : isRawRecord(ref) ? ref.label : ref) ?? [],
  );
}

function reportBody(raw: RawRecord, whyOverflow = ""): string {
  const evidence = (heading: string, value: unknown) => {
    const lines = readDisplayTextList(value);
    return lines.length === 0
      ? []
      : [`${heading}:\n${lines.map((line) => `- ${line}`).join("\n")}`];
  };
  const timeline = readDisplayText(raw.timeline);
  const drafts = Array.isArray(raw.drafts) ? raw.drafts.filter(isRawRecord) : [];
  return [
    ...(whyOverflow ? [whyOverflow] : []),
    ...(timeline === undefined ? [] : [`**So far.** ${timeline}`]),
    ...evidence("Shows", raw.shows),
    ...evidence("Does not show", raw.not_shows),
    ...drafts.flatMap((draft) => {
      const text = readDisplayText(draft.text);
      return text === undefined
        ? []
        : [`Draft: ${readDisplayText(draft.label) ?? "text"}\n${text}`];
    }),
  ].join("\n\n");
}

interface ItemDefaults {
  readonly project: string | undefined;
  readonly observedAt: string;
  readonly groupNames: ReadonlyMap<string, string>;
}

/**
 * Null for an entry whose guard, choices, or rows are malformed. Showing it without them would
 * let the user approve something they were never shown.
 */
function normalizeItem(raw: unknown, defaults: ItemDefaults): DecisionInboxItem | null {
  if (!isRawRecord(raw)) return null;
  const itemId = readText(raw.itemId, raw.id);
  const title = readDisplayText(raw.title);
  if (itemId === undefined || title === undefined) return null;

  const rawChoices = raw.choices ?? [];
  if (!Array.isArray(rawChoices)) return null;
  const choices = rawChoices.map(normalizeChoice).filter((choice) => choice !== null);
  const rows = raw.rows == null ? undefined : normalizeRows(raw.rows);
  const guard = raw.guard == null ? undefined : normalizeGuard(raw.guard);
  if (choices.length !== rawChoices.length || rows === null || guard === null) return null;
  if (hasDuplicates([...choices.map((choice) => choice.key), ...(rows ? [rows.key] : [])])) {
    return null;
  }

  const group = readText(raw.group);
  const groupName = group === undefined ? undefined : (defaults.groupNames.get(group) ?? group);
  const kind = isKind(raw.kind) ? raw.kind : "decision";
  const supersedes = readText(raw.supersedes);
  const dueBy = readIsoTime(raw.dueBy);
  const defaultOption = readText(raw.defaultOption, raw.default);
  const stakes = readDisplayText(raw.stakes);
  const assumes = readDisplayTextList(raw.assumes);
  const source = readDisplayText(raw.source);
  const desk = readShortDesk(raw.desk);
  const statusSummary = readDisplayText(
    raw.statusSummary,
    typeof raw.status === "string" && !isStatus(raw.status) ? raw.status : undefined,
  );
  const facts = normalizeFacts(raw.facts);
  const badgeLabel =
    readDisplayText(raw.badgeLabel) ??
    (group === undefined ? undefined : defaults.groupNames.get(group));
  const asker = isRawRecord(raw.asker) ? raw.asker : {};
  const askerName = readDisplayText(asker.name);
  const messageId = readText(asker.messageId);
  const reversible = isRawRecord(raw.reversible) ? raw.reversible : {};
  const rawWhy = readDisplayText(raw.why) ?? "";
  const { lead: why, rest: whyOverflow } = splitLeadParagraph(rawWhy);
  const explicitBody = typeof raw.body === "string" ? unwrapInlineMarkers(raw.body) : undefined;
  const body =
    explicitBody !== undefined
      ? [whyOverflow, explicitBody].filter((part) => part.length > 0).join("\n\n")
      : reportBody(raw, whyOverflow);

  return {
    itemId,
    // The answer log matches on [project, itemId], so project must not follow editable desk/group text.
    project: readText(raw.project) ?? defaults.project ?? "inbox",
    kind,
    title,
    why,
    body,
    choices,
    ...(rows === undefined ? {} : { rows }),
    // A report card can stand for several entries; its other ids stay visible as refs.
    refs: [...normalizeRefs(raw.refs), ...readTextList(raw.extra_ids)],
    createdAt:
      readIsoTime(raw.createdAt) ??
      readIsoTime(raw.ts) ??
      readIsoTime(raw.since) ??
      subtractAge(defaults.observedAt, raw.age),
    ...(supersedes === undefined ? {} : { supersedes }),
    ...(askerName === undefined || messageId === undefined
      ? {}
      : { asker: { name: askerName, messageId } }),
    ...(dueBy === undefined ? {} : { dueBy }),
    urgency: normalizeUrgency(raw.tier ?? raw.urgency, kind, group),
    ...(defaultOption === undefined ? {} : { defaultOption }),
    ...(guard === undefined ? {} : { guard }),
    ...(stakes === undefined ? {} : { stakes }),
    ...(typeof reversible.value === "boolean"
      ? { reversible: { value: reversible.value, why: readDisplayText(reversible.why) ?? "" } }
      : {}),
    ...(assumes.length === 0 ? {} : { assumes }),
    ...(source === undefined ? {} : { source }),
    ...(desk === undefined ? {} : { desk }),
    ...(group === undefined || groupName === undefined
      ? {}
      : { group: { key: group, name: groupName } }),
    ...(statusSummary === undefined ? {} : { statusSummary }),
    ...(facts.length === 0 ? {} : { facts }),
    ...(typeof raw.signed === "boolean" ? { signed: raw.signed } : {}),
    ...(badgeLabel === undefined ? {} : { badgeLabel }),
    ...(typeof raw.cardRevision === "number" && Number.isFinite(raw.cardRevision)
      ? { cardRevision: raw.cardRevision }
      : {}),
    contentDigest: hashDecisionContent({
      title,
      choices,
      ...(rows === undefined ? {} : { rows }),
      ...(guard === undefined ? {} : { guard }),
    }),
    status: isStatus(raw.status) ? raw.status : "open",
  };
}

export function decisionItemKey(item: { readonly project: string; readonly itemId: string }) {
  return JSON.stringify([item.project, item.itemId]);
}

/** Reads a bare item array, an `{ items }` envelope, or a desk report. Null when it is none of them. */
export function normalizeDecisionInbox(
  parsed: unknown,
  fallbackObservedAt: string,
): DecisionInboxSnapshot | null {
  const envelope: unknown = Array.isArray(parsed) ? { items: parsed } : parsed;
  if (!isRawRecord(envelope) || !Array.isArray(envelope.items)) return null;

  const observedAt =
    readIsoTime(envelope.observedAt) ??
    readIsoTime(envelope.updatedAt) ??
    readIsoTime(envelope.snapshot) ??
    fallbackObservedAt;
  const groupNames = new Map<string, string>();
  for (const group of Array.isArray(envelope.groups) ? envelope.groups : []) {
    if (!isRawRecord(group)) continue;
    const key = readText(group.key, group.id);
    const name = readDisplayText(group.name, group.label);
    if (key !== undefined && name !== undefined) groupNames.set(key, name);
  }

  const defaultProject = readText(envelope.project, envelope.slug);
  const seed = readText(envelope.seed);
  const items = new Map<string, DecisionInboxItem>();
  for (const raw of envelope.items) {
    const item = normalizeItem(raw, {
      project: defaultProject,
      observedAt,
      groupNames,
    });
    if (item !== null && !items.has(decisionItemKey(item))) items.set(decisionItemKey(item), item);
  }
  return {
    items: [...items.values()],
    observedAt,
    source: readText(envelope.source) ?? null,
    ...(seed === undefined ? {} : { seed }),
    rejectedCount: envelope.items.length - items.size,
  };
}

export const DecisionInboxAnswerLogEntry = Schema.Struct({
  action: Schema.Literal("answer"),
  recordedAt: Schema.String,
  receiptId: Schema.String,
  submissionKey: Schema.optionalKey(Schema.String),
  t3MessageId: Schema.optionalKey(Schema.String),
  settlement: Schema.optionalKey(DecisionInboxSettlement),
  payload: DecisionInboxAnswerRequest,
});
export type DecisionInboxAnswerLogEntry = typeof DecisionInboxAnswerLogEntry.Type;

export const DecisionInboxPendingLogEntry = Schema.Struct({
  action: Schema.Literal("pending"),
  recordedAt: Schema.String,
  receiptId: Schema.String,
  submissionKey: Schema.optionalKey(Schema.String),
  t3MessageId: Schema.optionalKey(Schema.String),
  payload: DecisionInboxAnswerRequest,
});
export type DecisionInboxPendingLogEntry = typeof DecisionInboxPendingLogEntry.Type;

export const DecisionInboxReleasedLogEntry = Schema.Struct({
  action: Schema.Literal("released"),
  recordedAt: Schema.String,
  receiptId: Schema.String,
  submissionKey: Schema.optionalKey(Schema.String),
  payload: Schema.Struct({
    project: Schema.String,
    itemId: Schema.String,
  }),
});
export type DecisionInboxReleasedLogEntry = typeof DecisionInboxReleasedLogEntry.Type;

export const DecisionInboxDeferLogEntry = Schema.Struct({
  action: Schema.Literal("defer"),
  recordedAt: Schema.String,
  receiptId: Schema.String,
  payload: DecisionInboxDeferRequest,
});
export type DecisionInboxDeferLogEntry = typeof DecisionInboxDeferLogEntry.Type;

export const DecisionInboxLogEntry = Schema.Union([
  DecisionInboxAnswerLogEntry,
  DecisionInboxPendingLogEntry,
  DecisionInboxReleasedLogEntry,
  DecisionInboxDeferLogEntry,
]);
export type DecisionInboxLogEntry = typeof DecisionInboxLogEntry.Type;

/** Latest un-answered, un-released pending entry for a `(project, itemId)` key. */
export function findPendingDecisionEntry(
  entries: ReadonlyArray<DecisionInboxLogEntry>,
  key: string,
): DecisionInboxPendingLogEntry | undefined {
  let pending: DecisionInboxPendingLogEntry | undefined;
  for (const entry of entries) {
    if (decisionItemKey(entry.payload) !== key) continue;
    if (entry.action === "pending") {
      pending = entry;
    } else if (entry.action === "answer" || entry.action === "released") {
      pending = undefined;
    }
  }
  return pending;
}

/** Latest confirmed answer entry for a `(project, itemId)` key. */
export function findAnsweredDecisionEntry(
  entries: ReadonlyArray<DecisionInboxLogEntry>,
  key: string,
): DecisionInboxAnswerLogEntry | undefined {
  let answered: DecisionInboxAnswerLogEntry | undefined;
  for (const entry of entries) {
    if (entry.action === "answer" && decisionItemKey(entry.payload) === key) {
      answered = entry;
    }
  }
  return answered;
}

/** An answer closes its revision; otherwise the latest deferral decides. */
export function applyDecisionInboxLog(
  items: ReadonlyArray<DecisionInboxItem>,
  entries: ReadonlyArray<DecisionInboxLogEntry>,
  nowMs: number,
): ReadonlyArray<DecisionInboxItem> {
  const revisions = new Map(items.map((item) => [decisionItemKey(item), item.cardRevision]));
  const latest = new Map<string, DecisionInboxAnswerLogEntry | DecisionInboxDeferLogEntry>();
  for (const entry of entries) {
    if (entry.action !== "answer" && entry.action !== "defer") continue;
    const key = decisionItemKey(entry.payload);
    const revision = revisions.get(key);
    if (
      entry.action === "answer" &&
      revision !== undefined &&
      entry.payload.cardRevision !== undefined &&
      entry.payload.cardRevision !== revision
    )
      continue;
    if (latest.get(key)?.action !== "answer") latest.set(key, entry);
  }
  return items.map((item) => {
    const entry = latest.get(decisionItemKey(item));
    if (entry === undefined || item.status === "answered" || item.status === "resolved")
      return item;
    if (entry.action === "answer") return { ...item, status: "answered" };
    const { until } = entry.payload;
    const returned = until !== undefined && Date.parse(until) <= nowMs;
    return { ...item, status: returned ? "open" : "deferred" };
  });
}
