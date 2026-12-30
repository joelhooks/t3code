import * as Schema from "effect/Schema";
import { ThreadId } from "./baseSchemas.ts";

export const DecisionInboxItemKind = Schema.Literals([
  "decision",
  "approval",
  "blocked",
  "done",
  "fyi",
]);
export type DecisionInboxItemKind = typeof DecisionInboxItemKind.Type;

export const DecisionInboxUrgency = Schema.Literals(["now", "today", "later"]);
export type DecisionInboxUrgency = typeof DecisionInboxUrgency.Type;

export const DecisionInboxGuardClass = Schema.Literals(["money", "signature", "outward"]);
export type DecisionInboxGuardClass = typeof DecisionInboxGuardClass.Type;

export const DecisionInboxStatus = Schema.Literals(["open", "deferred", "answered", "resolved"]);
export type DecisionInboxStatus = typeof DecisionInboxStatus.Type;

export const DecisionInboxOption = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  /** What happens when this option is chosen. */
  outcome: Schema.String,
});
export type DecisionInboxOption = typeof DecisionInboxOption.Type;

export const DecisionInboxChoice = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  /** The recommended option id, or empty. A label only: never preselect or submit it. */
  suggest: Schema.String,
  options: Schema.Array(DecisionInboxOption),
});
export type DecisionInboxChoice = typeof DecisionInboxChoice.Type;

export const DecisionInboxRowItem = Schema.Struct({
  v: Schema.String,
  label: Schema.String,
  on: Schema.Boolean,
});
export type DecisionInboxRowItem = typeof DecisionInboxRowItem.Type;

export const DecisionInboxRowGroup = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  items: Schema.Array(DecisionInboxRowItem),
});
export type DecisionInboxRowGroup = typeof DecisionInboxRowGroup.Type;

export const DecisionInboxAsker = Schema.Struct({
  name: Schema.String,
  messageId: Schema.String,
});
export type DecisionInboxAsker = typeof DecisionInboxAsker.Type;

export const DecisionInboxGuard = Schema.Struct({
  class: DecisionInboxGuardClass,
  /** Show this verbatim before accepting an answer; the answer carries its hash. */
  specifics: Schema.String,
});
export type DecisionInboxGuard = typeof DecisionInboxGuard.Type;

export const DecisionInboxReversible = Schema.Struct({
  value: Schema.Boolean,
  why: Schema.String,
});
export type DecisionInboxReversible = typeof DecisionInboxReversible.Type;

export const DecisionInboxGroup = Schema.Struct({
  key: Schema.String,
  name: Schema.String,
});
export type DecisionInboxGroup = typeof DecisionInboxGroup.Type;

export const DecisionInboxFact = Schema.Struct({
  k: Schema.String,
  v: Schema.String,
});
export type DecisionInboxFact = typeof DecisionInboxFact.Type;

export const DecisionInboxSettlement = Schema.Literals(["admitted", "recorded"]);
export type DecisionInboxSettlement = typeof DecisionInboxSettlement.Type;

export const DecisionInboxNoteAuthor = Schema.Literals(["coordinator", "side_chat"]);
export type DecisionInboxNoteAuthor = typeof DecisionInboxNoteAuthor.Type;

export const DecisionInboxNote = Schema.Struct({
  at: Schema.String,
  author: DecisionInboxNoteAuthor,
  threadId: Schema.optionalKey(Schema.String),
  body: Schema.String,
});
export type DecisionInboxNote = typeof DecisionInboxNote.Type;

export const DecisionInboxSideChatRef = Schema.Struct({
  environmentId: Schema.String,
  threadId: Schema.String,
});
export type DecisionInboxSideChatRef = typeof DecisionInboxSideChatRef.Type;

export const DecisionInboxSnoozeReason = Schema.Literals(["later", "investigating"]);
export type DecisionInboxSnoozeReason = typeof DecisionInboxSnoozeReason.Type;

export const DecisionInboxItem = Schema.Struct({
  itemId: Schema.String,
  project: Schema.String,
  kind: DecisionInboxItemKind,
  title: Schema.String,
  why: Schema.String,
  body: Schema.String,
  choices: Schema.Array(DecisionInboxChoice),
  rows: Schema.optionalKey(DecisionInboxRowGroup),
  refs: Schema.Array(Schema.String),
  createdAt: Schema.String,
  supersedes: Schema.optionalKey(Schema.String),
  asker: Schema.optionalKey(DecisionInboxAsker),
  dueBy: Schema.optionalKey(Schema.String),
  urgency: DecisionInboxUrgency,
  /** The option taken if the item lapses unanswered. Absent means it stays waiting. */
  defaultOption: Schema.optionalKey(Schema.String),
  guard: Schema.optionalKey(DecisionInboxGuard),
  stakes: Schema.optionalKey(Schema.String),
  reversible: Schema.optionalKey(DecisionInboxReversible),
  assumes: Schema.optionalKey(Schema.Array(Schema.String)),
  source: Schema.optionalKey(Schema.String),
  desk: Schema.optionalKey(Schema.String),
  group: Schema.optionalKey(DecisionInboxGroup),
  statusSummary: Schema.optionalKey(Schema.String),
  facts: Schema.optionalKey(Schema.Array(DecisionInboxFact)),
  signed: Schema.optionalKey(Schema.Boolean),
  badgeLabel: Schema.optionalKey(Schema.String),
  /** Lowercase hex SHA-256 of the canonical item terms (title, choices, rows, guard). */
  contentDigest: Schema.optionalKey(Schema.String),
  cardRevision: Schema.optionalKey(Schema.Number),
  contentChangedAt: Schema.optionalKey(Schema.Number),
  snoozeReason: Schema.optionalKey(DecisionInboxSnoozeReason),
  snoozedUntil: Schema.optionalKey(Schema.String),
  notes: Schema.optionalKey(Schema.Array(DecisionInboxNote)),
  sideChatRef: Schema.optionalKey(DecisionInboxSideChatRef),
  undoForMs: Schema.optionalKey(Schema.Number),
  status: DecisionInboxStatus,
});
export type DecisionInboxItem = typeof DecisionInboxItem.Type;

/** Items still waiting on the user. Deferred items count as `later`; closed ones do not count. */
export const DecisionInboxCounts = Schema.Struct({
  now: Schema.Number,
  today: Schema.Number,
  later: Schema.Number,
  total: Schema.Number,
});
export type DecisionInboxCounts = typeof DecisionInboxCounts.Type;

export const DecisionInboxListResponse = Schema.Struct({
  /** Opaque server token for this exact list, excluding observedAt. */
  digest: Schema.optionalKey(Schema.String),
  items: Schema.Array(DecisionInboxItem),
  counts: DecisionInboxCounts,
  observedAt: Schema.NullOr(Schema.String),
  /** Null when the environment has no decision inbox configured. */
  source: Schema.NullOr(Schema.String),
  seed: Schema.optionalKey(Schema.String),
});
export type DecisionInboxListResponse = typeof DecisionInboxListResponse.Type;

export const DecisionInboxSubscriptionUpdate = Schema.Union([
  DecisionInboxListResponse,
  Schema.Struct({
    type: Schema.Literal("unchanged"),
    digest: Schema.String,
    observedAt: Schema.NullOr(Schema.String),
  }),
]);
export type DecisionInboxSubscriptionUpdate = typeof DecisionInboxSubscriptionUpdate.Type;

export const DecisionInboxAnswerRequest = Schema.Struct({
  itemId: Schema.String,
  project: Schema.String,
  inReplyTo: Schema.optionalKey(Schema.String),
  /** Choice key to option id. */
  values: Schema.Record(Schema.String, Schema.String),
  /** Row group key to the selected row `v`s. */
  rows: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.String))),
  note: Schema.optionalKey(Schema.String),
  /** Lowercase hex SHA-256 of the NFC-normalized `guard.specifics`. Required on guarded items. */
  specificsHash: Schema.optionalKey(Schema.String),
  /** Lowercase hex SHA-256 of the canonical rendered choices. Checked for staleness when present. */
  choicesHash: Schema.optionalKey(Schema.String),
  /** Lowercase hex SHA-256 of the canonical rendered item terms. Checked for staleness when present. */
  contentDigest: Schema.optionalKey(Schema.String),
  cardRevision: Schema.optionalKey(Schema.Number),
  /** Stable client-generated idempotency key for retries of the same answer attempt. */
  submissionKey: Schema.optionalKey(Schema.String),
  threadId: Schema.optional(ThreadId),
  /** The answer as agent-readable text. The server writes it when omitted. */
  text: Schema.optionalKey(Schema.String),
});
export type DecisionInboxAnswerRequest = typeof DecisionInboxAnswerRequest.Type;

export const DecisionInboxAnswerResponse = Schema.Struct({
  ok: Schema.Boolean,
  itemId: Schema.String,
  recordedAt: Schema.String,
  specificsHash: Schema.optionalKey(Schema.String),
  receiptId: Schema.optionalKey(Schema.String),
  settlement: Schema.optionalKey(DecisionInboxSettlement),
  submissionKey: Schema.optionalKey(Schema.String),
  undoUntil: Schema.optionalKey(Schema.String),
});
export type DecisionInboxAnswerResponse = typeof DecisionInboxAnswerResponse.Type;

export const DecisionInboxDeferRequest = Schema.Struct({
  itemId: Schema.String,
  project: Schema.String,
  /** ISO time the item returns to open. Absent keeps it deferred until answered. */
  until: Schema.optionalKey(Schema.String),
});
export type DecisionInboxDeferRequest = typeof DecisionInboxDeferRequest.Type;

export const DecisionInboxDeferResponse = Schema.Struct({
  ok: Schema.Boolean,
  itemId: Schema.String,
  status: Schema.Literal("deferred"),
  recordedAt: Schema.String,
});
export type DecisionInboxDeferResponse = typeof DecisionInboxDeferResponse.Type;

export const DecisionInboxUndoRequest = Schema.Struct({
  itemId: Schema.String,
  project: Schema.String,
  submissionKey: Schema.String,
});
export type DecisionInboxUndoRequest = typeof DecisionInboxUndoRequest.Type;

export const DecisionInboxUndoResponse = Schema.Struct({
  ok: Schema.Boolean,
  itemId: Schema.String,
  status: Schema.Literal("open"),
  recordedAt: Schema.String,
});
export type DecisionInboxUndoResponse = typeof DecisionInboxUndoResponse.Type;

export const DecisionInboxSleepRequest = Schema.Struct({
  itemId: Schema.String,
  project: Schema.String,
  sideChatRef: DecisionInboxSideChatRef,
  wakeBy: Schema.optionalKey(Schema.String),
});
export type DecisionInboxSleepRequest = typeof DecisionInboxSleepRequest.Type;

export const DecisionInboxSleepResponse = Schema.Struct({
  ok: Schema.Boolean,
  itemId: Schema.String,
  status: Schema.Literal("deferred"),
  recordedAt: Schema.String,
  snoozedUntil: Schema.optionalKey(Schema.String),
});
export type DecisionInboxSleepResponse = typeof DecisionInboxSleepResponse.Type;

const DECISION_INBOX_UNAVAILABLE_MESSAGES = {
  read_failed: "The decision inbox file could not be read.",
  write_failed: "The response could not be saved to the decision inbox.",
  too_large: "The decision inbox file is too large to read.",
  command_failed: "The decision inbox command failed.",
  command_timed_out: "The decision inbox command took too long.",
  command_refused: "The decision inbox command did not accept the request.",
  invalid_output: "The decision inbox returned data T3 Code cannot read.",
  answer_unconfirmed:
    "A previous answer for this decision may already have been sent and could not be confirmed.",
} as const;

export class DecisionInboxUnavailableError extends Schema.TaggedError<DecisionInboxUnavailableError>()(
  "DecisionInboxUnavailableError",
  {
    operation: Schema.Literals(["list", "answer", "defer", "undo", "sleep"]),
    reason: Schema.Literals([
      "read_failed",
      "write_failed",
      "too_large",
      "command_failed",
      "command_timed_out",
      "command_refused",
      "invalid_output",
      "answer_unconfirmed",
    ]),
    exitCode: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return DECISION_INBOX_UNAVAILABLE_MESSAGES[this.reason];
  }
}
