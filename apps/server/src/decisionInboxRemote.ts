import {
  DecisionInboxUnavailableError,
  type DecisionInboxAnswerRequest,
  type DecisionInboxChoice,
  type DecisionInboxDeferRequest,
  type DecisionInboxFact,
  type DecisionInboxGuard,
  type DecisionInboxItem,
  type DecisionInboxNote,
  type DecisionInboxOption,
  type DecisionInboxSideChatRef,
  type DecisionInboxSleepRequest,
  type DecisionInboxSnoozeReason,
  type DecisionInboxStatus,
  type DecisionInboxUndoRequest,
  type DecisionInboxUrgency,
} from "@t3tools/contracts/decisionInbox";
import { hashDecisionContent } from "@t3tools/shared/decisionInbox";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  DecisionInboxAnswerInvalidError,
  DecisionInboxGuardError,
  DecisionInboxItemClosedError,
  DecisionInboxItemNotFoundError,
  DecisionInboxSideChatError,
  DecisionInboxStaleError,
  DecisionInboxUndoTooLateError,
  type DecisionInboxSnapshot,
} from "./decisionInboxSource.ts";
import type { SideChatEditPatch } from "./decisionSideChat.ts";
import {
  isValidDecisionSideChatSecret,
  mintDecisionSideChatToken,
} from "./decisionSideChatToken.ts";

const REMOTE_URL_ENV = "T3CODE_DECISION_INBOX_URL";
const REMOTE_TOKEN_ENV = "T3CODE_DECISION_INBOX_TOKEN";
const REMOTE_SIDE_CHAT_SECRET_ENV = "T3CODE_DECISION_INBOX_SIDE_CHAT_SECRET";
const REMOTE_ACCESS_CLIENT_ID_ENV = "T3CODE_DECISION_INBOX_ACCESS_CLIENT_ID";
const REMOTE_ACCESS_CLIENT_SECRET_ENV = "T3CODE_DECISION_INBOX_ACCESS_CLIENT_SECRET";

const LIST_PAGE_SIZE = 200;
const MAX_LIST_PAGES_PER_VIEW = 10;
const DEFAULT_SNOOZE_DURATION_MS = 86_400_000;
const DEFAULT_PING_INTERVAL_MS = 25_000;
const DEFAULT_BACKOFF_SCHEDULE_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000] as const;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

const decodeJsonOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeJsonEffect = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

type Operation = DecisionInboxUnavailableError["operation"];
type RawRecord = Record<string, unknown>;

export interface RemoteDecisionInboxConfig {
  readonly baseUrl: string;
  readonly token: string;
  readonly sideChatSecret?: string;
  readonly accessHeaders?: Readonly<Record<string, string>>;
}

export type RemoteDecisionInboxConfigResolution =
  | { readonly _tag: "unconfigured" }
  | {
      readonly _tag: "invalid";
      readonly reason: "invalid_url" | "missing_token" | "incomplete_access_headers";
    }
  | { readonly _tag: "configured"; readonly config: RemoteDecisionInboxConfig };

export function resolveRemoteDecisionInboxConfig(
  readEnv: (name: string) => string | undefined,
): RemoteDecisionInboxConfigResolution {
  const rawUrl = readEnv(REMOTE_URL_ENV)?.trim();
  if (!rawUrl) return { _tag: "unconfigured" };

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { _tag: "invalid", reason: "invalid_url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { _tag: "invalid", reason: "invalid_url" };
  }

  const token = readEnv(REMOTE_TOKEN_ENV)?.trim();
  if (!token) {
    return { _tag: "invalid", reason: "missing_token" };
  }

  const accessClientId = readEnv(REMOTE_ACCESS_CLIENT_ID_ENV)?.trim();
  const accessClientSecret = readEnv(REMOTE_ACCESS_CLIENT_SECRET_ENV)?.trim();
  if (Boolean(accessClientId) !== Boolean(accessClientSecret)) {
    return { _tag: "invalid", reason: "incomplete_access_headers" };
  }
  const accessHeaders =
    accessClientId && accessClientSecret
      ? {
          "cf-access-client-id": accessClientId,
          "cf-access-client-secret": accessClientSecret,
        }
      : undefined;

  const rawSecret = readEnv(REMOTE_SIDE_CHAT_SECRET_ENV);
  const sideChatSecret = isValidDecisionSideChatSecret(rawSecret) ? rawSecret : undefined;

  return {
    _tag: "configured",
    config: {
      baseUrl: rawUrl.replace(/\/+$/u, ""),
      token,
      ...(sideChatSecret === undefined ? {} : { sideChatSecret }),
      ...(accessHeaders === undefined ? {} : { accessHeaders }),
    },
  };
}

export interface RemoteCardChoiceOption {
  readonly value: string;
  readonly label: string;
  readonly then?: string | null;
}

export interface RemoteCardRow {
  readonly key: string;
  readonly label: string;
  readonly suggest?: string | null;
  readonly options: ReadonlyArray<RemoteCardChoiceOption>;
}

export interface RemoteCardNote {
  readonly at: number | string;
  readonly author:
    | { readonly _tag: "SideChatAgent"; readonly threadId: string }
    | { readonly _tag: string; readonly [key: string]: unknown };
  readonly body: string;
}

interface RemoteSubmissionReceipt {
  readonly submissionKey: string;
  readonly receiptId: string;
  readonly saidInChat?: SaidInChat;
  readonly undoneAt?: number | string | null;
  readonly undone?: boolean;
}

export interface SaidInChat {
  readonly threadId: string;
  readonly messageId: string;
  readonly delegated: boolean;
}

export interface EditSnapshot {
  readonly title: string;
  readonly statusSummary?: string;
  readonly why?: string | null;
  readonly facts?: ReadonlyArray<DecisionInboxFact> | null;
  readonly choices: ReadonlyArray<RemoteCardChoiceOption>;
}

export interface PersonEdit {
  readonly at?: number;
  readonly note?: string;
  readonly saidInChat: SaidInChat;
  readonly before?: EditSnapshot;
  readonly after?: EditSnapshot;
  readonly takesBack?: string | null;
}

interface EditInput {
  readonly target: string;
  readonly cardRevision: number;
  readonly contentDigest: string;
  readonly contentChangedAt: number;
  readonly receiptId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly note: string;
}

export interface RemoteCardRecord {
  readonly id: string;
  readonly ownerDesk: string;
  readonly state: string;
  readonly bucket?: string;
  readonly need?: string;
  readonly title: string;
  readonly why?: string | null;
  readonly body?: string;
  readonly statusSummary?: string;
  readonly stakes?: string;
  readonly dueBy?: string | number | null;
  readonly openedAt?: string | number | null;
  readonly createdAt?: string | number | null;
  readonly updatedAt?: string | number | null;
  readonly answeredAt?: string | number | null;
  readonly defaultOption?: string | null;
  readonly suggest?: string | null;
  readonly choices?: ReadonlyArray<RemoteCardChoiceOption>;
  readonly rows?: ReadonlyArray<RemoteCardRow>;
  readonly guard?: { readonly class: string; readonly specifics: string } | null;
  readonly specificsHash?: string | null;
  readonly reversible?: unknown;
  readonly assumes?: ReadonlyArray<string>;
  readonly refs?: ReadonlyArray<unknown>;
  readonly facts?: ReadonlyArray<unknown> | null;
  readonly notes?: ReadonlyArray<RemoteCardNote>;
  readonly sideChatRef?: DecisionInboxSideChatRef | null;
  readonly snoozeReason?: string | null;
  readonly snoozedUntil?: number | string | null;
  readonly cardRevision?: number;
  readonly contentDigest?: string;
  readonly contentChangedAt?: number | null;
  readonly undoForMs?: number;
  readonly undoUntil?: number | string | null;
  readonly receipts?: ReadonlyArray<RemoteSubmissionReceipt> | null;
  readonly personEdits?: ReadonlyArray<PersonEdit> | null;
  readonly submissions?: ReadonlyArray<{
    readonly provenance?: { readonly saidInChat?: SaidInChat };
  }>;
  readonly personNotes?: ReadonlyArray<{
    readonly noteId: string;
    readonly receiptId: string;
    readonly body: string;
    readonly cardRevision: number;
    readonly saidInChat?: SaidInChat;
    readonly withdrawn?: boolean;
  }> | null;
  readonly closing?: { readonly withdrawn?: boolean; readonly quote?: string } | null;
  readonly answer?: {
    readonly submissionKey?: string;
    readonly provenance?: {
      readonly receiptId: string;
      readonly surface?: string;
      readonly saidInChat?: SaidInChat;
    };
    readonly values?: Readonly<Record<string, RemoteCardChoiceOption>>;
    readonly rows?: Readonly<Record<string, RemoteCardChoiceOption>>;
    readonly note?: string;
    readonly submittedAt?: number | string | null;
    readonly executableAt?: number | string | null;
  } | null;
  readonly source?: string;
  readonly badgeLabel?: string;
  readonly group?: { readonly key: string; readonly name: string } | string;
  readonly signed?: boolean;
  readonly supersedes?: string;
  readonly asker?: { readonly name: string; readonly messageId: string };
}

export interface RemoteDecisionAnswerResult {
  readonly recordedAt: string;
  readonly receiptId: string;
  readonly settlement: "recorded";
  readonly submissionKey: string;
  readonly undoUntil?: string;
}

export interface RemoteDecisionSleepResult {
  readonly recordedAt: string;
  readonly snoozedUntil?: string;
}

export interface RemoteDecisionSideChatMutationResult {
  readonly ok: true;
  readonly decisionId: string;
  readonly decision?: DecisionInboxItem;
}

export type RemoteWebSocketLike = {
  readonly readyState: number;
  send: (data: string) => void;
  close: (code?: number, reason?: string) => void;
  addEventListener: (type: string, listener: (event: unknown) => void) => void;
  removeEventListener: (type: string, listener: (event: unknown) => void) => void;
};

export type RemoteWebSocketConstructor = new (
  url: string,
  options?: { readonly headers?: Readonly<Record<string, string>> },
) => RemoteWebSocketLike;

export interface RemoteDecisionInboxOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly WebSocket?: RemoteWebSocketConstructor | null;
  readonly pingIntervalMs?: number;
  readonly backoffScheduleMs?: ReadonlyArray<number>;
  readonly requestTimeoutMs?: number;
}

function isRawRecord(value: unknown): value is RawRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function toIsoTime(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    const dt = DateTime.make(value);
    return dt._tag === "Some" ? DateTime.formatIso(dt.value) : undefined;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const dt = DateTime.make(value.trim());
    return dt._tag === "Some" ? DateTime.formatIso(dt.value) : undefined;
  }
  return undefined;
}

function splitLeadParagraph(text: string): { readonly lead: string; readonly rest: string } {
  const match = /\r?\n\s*\r?\n/u.exec(text);
  if (!match) return { lead: text, rest: "" };
  return {
    lead: text.slice(0, match.index).trim(),
    rest: text.slice(match.index + match[0].length).trim(),
  };
}

function remoteRowChoiceKey(rowKey: string): string {
  return rowKey === "choice" ? "row:choice" : rowKey;
}

function remoteAnswerFields(record: RemoteCardRecord, request: DecisionInboxAnswerRequest) {
  const choice = request.values.choice;
  const cardRows: ReadonlyArray<RemoteCardRow> = Array.isArray(record.rows) ? record.rows : [];
  const rows = Object.fromEntries(
    cardRows.flatMap(({ key }) => {
      const value = request.values[remoteRowChoiceKey(key)];
      return value === undefined ? [] : [[key, value] as const];
    }),
  );
  const note = request.note?.trim();
  return {
    values: choice === undefined ? {} : { choice },
    ...(Object.keys(rows).length > 0 ? { rows } : {}),
    ...(note ? { note } : {}),
  };
}

function matchesRemoteChoices(rendered: unknown, codes: Readonly<Record<string, string>>): boolean {
  if (!isRawRecord(rendered) || Object.keys(rendered).length !== Object.keys(codes).length)
    return false;
  return Object.entries(codes).every(([key, value]) => {
    const option = rendered[key];
    return isRawRecord(option) && option.value === value;
  });
}

// The service compares provenance on resubmit. A fresh receipt id would conflict with the saved tap.
export function recoverRemoteAnswer(
  record: RemoteCardRecord,
  request: DecisionInboxAnswerRequest,
): RemoteDecisionAnswerResult | "undone" | undefined {
  const { submissionKey } = request;
  if (!submissionKey) return undefined;
  if (record.receipts != null && !Array.isArray(record.receipts)) return undefined;
  const receipt = record.receipts?.find((entry) => entry?.submissionKey === submissionKey);
  if (receipt?.undone === true || receipt?.undoneAt != null) return "undone";
  const { answer } = record;
  if (answer?.submissionKey !== submissionKey) return undefined;
  const receiptId = readText(answer.provenance?.receiptId);
  const recordedAt = toIsoTime(answer.submittedAt);
  const undoUntil = toIsoTime(answer.executableAt);
  const fields = remoteAnswerFields(record, request);
  if (
    !receiptId ||
    (record.receipts != null && receipt?.receiptId !== receiptId) ||
    !recordedAt ||
    !undoUntil ||
    !matchesRemoteChoices(answer.values, fields.values) ||
    !matchesRemoteChoices(answer.rows ?? {}, fields.rows ?? {}) ||
    Object.keys(request.rows ?? {}).length > 0 ||
    answer.note !== fields.note
  )
    return undefined;
  return { recordedAt, receiptId, settlement: "recorded", submissionKey, undoUntil };
}

function mapRemoteOption(raw: unknown): DecisionInboxOption | null {
  if (!isRawRecord(raw)) return null;
  const id = readText(raw.value) ?? readText(raw.id);
  if (id === undefined) return null;
  return {
    id,
    label: readText(raw.label) ?? id,
    outcome: readText(raw.then) ?? readText(raw.outcome) ?? "",
  };
}

function mapRemoteGuard(raw: unknown): DecisionInboxGuard | null {
  if (!isRawRecord(raw)) return null;
  if (typeof raw.specifics !== "string" || raw.specifics.length === 0) return null;
  const normalizedClass =
    raw.class === "money" ? "money" : raw.class === "signature" ? "signature" : "outward";
  return {
    class: normalizedClass,
    specifics: raw.specifics,
  };
}

function mapRemoteFacts(raw: unknown): DecisionInboxFact[] {
  if (!Array.isArray(raw)) return [];
  const facts: DecisionInboxFact[] = [];
  for (const entry of raw) {
    if (!isRawRecord(entry)) continue;
    const k = readText(entry.k) ?? readText(entry.key) ?? readText(entry.label);
    const v = readText(entry.v) ?? readText(entry.value);
    if (k !== undefined && v !== undefined) facts.push({ k, v });
  }
  return facts;
}

function mapRemoteRefs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const refs: string[] = [];
  for (const entry of raw) {
    const label = Array.isArray(entry)
      ? readText(entry[0])
      : isRawRecord(entry)
        ? (readText(entry.label) ?? readText(entry.url))
        : readText(entry);
    if (label !== undefined) refs.push(label);
  }
  return refs;
}

function mapRemoteNotes(raw: unknown): DecisionInboxNote[] {
  if (!Array.isArray(raw)) return [];
  const notes: DecisionInboxNote[] = [];
  for (const entry of raw) {
    if (!isRawRecord(entry)) continue;
    const at = toIsoTime(entry.at);
    const body = typeof entry.body === "string" ? entry.body : undefined;
    const authorRecord = isRawRecord(entry.author) ? entry.author : undefined;
    if (at === undefined || body === undefined || authorRecord === undefined) continue;
    if (authorRecord._tag === "SideChatAgent") {
      const threadId = readText(authorRecord.threadId);
      notes.push({
        at,
        author: "side_chat",
        ...(threadId === undefined ? {} : { threadId }),
        body,
      });
    } else {
      notes.push({
        at,
        author: "coordinator",
        body,
      });
    }
  }
  return notes;
}

function mapRemoteSideChatRef(raw: unknown): DecisionInboxSideChatRef | undefined {
  if (!isRawRecord(raw)) return undefined;
  const environmentId = readText(raw.environmentId);
  const threadId = readText(raw.threadId);
  if (environmentId === undefined || threadId === undefined) return undefined;
  return { environmentId, threadId };
}

function mapRemoteStatus(state: string): DecisionInboxStatus {
  if (state === "open") return "open";
  if (state === "snoozed") return "deferred";
  if (state === "answered") return "answered";
  return "resolved";
}

function mapRemoteUrgency(bucket: string | undefined): DecisionInboxUrgency {
  if (bucket === "urgent") return "now";
  if (bucket === "waiting") return "today";
  return "later";
}

function mapRemoteKind(need: string | undefined): DecisionInboxItem["kind"] {
  if (need === "approval") return "approval";
  if (need === "hands") return "blocked";
  return "decision";
}

function mapRemoteSnoozeReason(raw: unknown): DecisionInboxSnoozeReason | undefined {
  return raw === "later" || raw === "investigating" ? raw : undefined;
}

export function mapRemoteReversible(mark: unknown) {
  if (mark == null) return;
  return isRawRecord(mark) && typeof mark.value === "boolean"
    ? { value: mark.value, why: readText(mark.why) ?? "" }
    : { value: false, why: "" };
}

export function mapRemoteCardRecord(record: RemoteCardRecord): DecisionInboxItem | null {
  if (record.state === "proposed") return null;
  const itemId = readText(record.id);
  const ownerDesk = readText(record.ownerDesk);
  const title = readText(record.title);
  if (itemId === undefined || ownerDesk === undefined || title === undefined) return null;

  let guard: DecisionInboxGuard | undefined;
  if (record.guard !== undefined && record.guard !== null) {
    const parsedGuard = mapRemoteGuard(record.guard);
    if (parsedGuard === null) return null;
    guard = parsedGuard;
  }

  const choices: DecisionInboxChoice[] = [];
  const rawPrimaryChoices = Array.isArray(record.choices) ? record.choices : [];
  if (rawPrimaryChoices.length > 0) {
    const options = rawPrimaryChoices
      .map(mapRemoteOption)
      .filter((opt): opt is DecisionInboxOption => opt !== null);
    if (options.length !== rawPrimaryChoices.length) return null;
    choices.push({
      key: "choice",
      label: "",
      suggest: readText(record.suggest) ?? "",
      options,
    });
  }

  const rawRows = Array.isArray(record.rows) ? record.rows : [];
  const usedKeys = new Set(choices.map((c) => c.key));
  for (const row of rawRows) {
    if (!isRawRecord(row) || !Array.isArray(row.options)) return null;
    const rowKey = readText(row.key);
    if (rowKey === undefined) return null;
    const exposedKey = remoteRowChoiceKey(rowKey);
    if (usedKeys.has(exposedKey)) return null;
    const options = row.options
      .map(mapRemoteOption)
      .filter((opt): opt is DecisionInboxOption => opt !== null);
    if (options.length === 0 || options.length !== row.options.length) return null;
    usedKeys.add(exposedKey);
    choices.push({
      key: exposedKey,
      label: readText(row.label) ?? rowKey,
      suggest: readText(row.suggest) ?? "",
      options,
    });
  }

  const rawWhy = readText(record.why) ?? "";
  const { lead: why, rest: whyOverflow } = splitLeadParagraph(rawWhy);
  const explicitBody = typeof record.body === "string" ? record.body.trim() : "";
  const body = [whyOverflow, explicitBody].filter((part) => part.length > 0).join("\n\n");

  const createdAt =
    toIsoTime(record.openedAt) ?? toIsoTime(record.createdAt) ?? toIsoTime(record.updatedAt) ?? "";
  const dueBy = toIsoTime(record.dueBy);
  const snoozedUntil = toIsoTime(record.snoozedUntil);
  const snoozeReason = mapRemoteSnoozeReason(record.snoozeReason);
  const sideChatRef = mapRemoteSideChatRef(record.sideChatRef);
  const notes = mapRemoteNotes(record.notes);
  const facts = mapRemoteFacts(record.facts);
  const refs = mapRemoteRefs(record.refs);
  const assumes = Array.isArray(record.assumes)
    ? record.assumes.flatMap((entry) => readText(entry) ?? [])
    : [];
  const group =
    typeof record.group === "string"
      ? { key: record.group, name: record.group }
      : isRawRecord(record.group) &&
          readText(record.group.key) !== undefined &&
          readText(record.group.name) !== undefined
        ? { key: readText(record.group.key)!, name: readText(record.group.name)! }
        : undefined;
  const asker =
    isRawRecord(record.asker) &&
    readText(record.asker.name) !== undefined &&
    readText(record.asker.messageId) !== undefined
      ? { name: readText(record.asker.name)!, messageId: readText(record.asker.messageId)! }
      : undefined;
  const reversible = mapRemoteReversible(record.reversible);
  const supersedes = readText(record.supersedes);
  const defaultOption = readText(record.defaultOption);
  const stakes = readText(record.stakes);
  const source = readText(record.source);
  const statusSummary = readText(record.statusSummary);
  const badgeLabel = readText(record.badgeLabel);
  const contentDigest =
    readText(record.contentDigest) ??
    hashDecisionContent({
      title,
      choices,
      ...(guard === undefined ? {} : { guard }),
    });

  return {
    itemId,
    project: ownerDesk,
    desk: ownerDesk,
    kind: mapRemoteKind(record.need),
    title,
    why,
    body,
    choices,
    refs,
    createdAt,
    ...(supersedes === undefined ? {} : { supersedes }),
    ...(asker === undefined ? {} : { asker }),
    ...(dueBy === undefined ? {} : { dueBy }),
    urgency: mapRemoteUrgency(record.bucket),
    ...(defaultOption === undefined ? {} : { defaultOption }),
    ...(guard === undefined ? {} : { guard }),
    ...(stakes === undefined ? {} : { stakes }),
    ...(reversible === undefined ? {} : { reversible }),
    ...(assumes.length === 0 ? {} : { assumes }),
    ...(source === undefined ? {} : { source }),
    ...(group === undefined ? {} : { group }),
    ...(statusSummary === undefined ? {} : { statusSummary }),
    ...(facts.length === 0 ? {} : { facts }),
    ...(typeof record.signed === "boolean" ? { signed: record.signed } : {}),
    ...(badgeLabel === undefined ? {} : { badgeLabel }),
    contentDigest,
    ...(typeof record.cardRevision === "number" && Number.isFinite(record.cardRevision)
      ? { cardRevision: record.cardRevision }
      : {}),
    ...(typeof record.contentChangedAt === "number" && Number.isFinite(record.contentChangedAt)
      ? { contentChangedAt: record.contentChangedAt }
      : {}),
    ...(snoozeReason === undefined ? {} : { snoozeReason }),
    ...(snoozedUntil === undefined ? {} : { snoozedUntil }),
    ...(notes.length === 0 ? {} : { notes }),
    ...(sideChatRef === undefined ? {} : { sideChatRef }),
    ...(typeof record.undoForMs === "number" && Number.isFinite(record.undoForMs)
      ? { undoForMs: record.undoForMs }
      : {}),
    status: mapRemoteStatus(record.state),
  };
}

function normalizeEditFields(raw: RawRecord) {
  if (raw.why !== null && raw.facts !== null) return raw;
  const fields = { ...raw };
  if (fields.why === null) delete fields.why;
  if (fields.facts === null) delete fields.facts;
  return fields;
}

function parseRemoteCardRecord(raw: unknown): RemoteCardRecord | null {
  if (!isRawRecord(raw)) return null;
  if (
    typeof raw.id !== "string" ||
    typeof raw.ownerDesk !== "string" ||
    typeof raw.state !== "string" ||
    typeof raw.title !== "string"
  ) {
    return null;
  }
  const record = normalizeEditFields(raw);
  if (!Array.isArray(record.personEdits)) return record as unknown as RemoteCardRecord;
  const personEdits = record.personEdits.map((entry: unknown) => {
    if (!isRawRecord(entry)) return entry;
    const edit = { ...entry };
    if (edit.takesBack === null) delete edit.takesBack;
    if (isRawRecord(edit.before)) edit.before = normalizeEditFields(edit.before);
    if (isRawRecord(edit.after)) edit.after = normalizeEditFields(edit.after);
    return edit;
  });
  return { ...record, personEdits } as unknown as RemoteCardRecord;
}

function extractCommandRecord(payload: unknown): {
  readonly record: RemoteCardRecord | null;
  readonly undoUntil?: string;
} {
  if (!isRawRecord(payload)) return { record: null };
  const reply = isRawRecord(payload.reply) ? payload.reply : undefined;
  const rawRecord = reply?.record ?? payload.record;
  const record = parseRemoteCardRecord(rawRecord);
  const undoUntil =
    toIsoTime(reply?.undoUntil) ??
    toIsoTime(payload.undoUntil) ??
    toIsoTime(record?.answer?.executableAt) ??
    toIsoTime(record?.undoUntil);
  return {
    record,
    ...(undoUntil === undefined ? {} : { undoUntil }),
  };
}

function extractRejectionTag(body: unknown): string | undefined {
  if (!isRawRecord(body)) return undefined;
  if (typeof body._tag === "string") return body._tag;
  if (isRawRecord(body.error) && typeof body.error._tag === "string") return body.error._tag;
  return undefined;
}

function extractClosedStatus(body: unknown): "answered" | "resolved" {
  if (isRawRecord(body)) {
    if (body.state === "resolved" || body.state === "closed" || body.status === "resolved") {
      return "resolved";
    }
    if (
      isRawRecord(body.record) &&
      (body.record.state === "closed" || body.record.state === "resolved")
    ) {
      return "resolved";
    }
  }
  return "answered";
}

function toWebSocketBaseUrl(httpBaseUrl: string): string {
  if (httpBaseUrl.startsWith("https://")) return `wss://${httpBaseUrl.slice("https://".length)}`;
  if (httpBaseUrl.startsWith("http://")) return `ws://${httpBaseUrl.slice("http://".length)}`;
  return httpBaseUrl;
}

export interface RemoteDecisionInboxClient {
  readonly load: (
    operation: Operation,
    options?: { readonly forceRefresh?: boolean },
  ) => Effect.Effect<DecisionInboxSnapshot, DecisionInboxUnavailableError>;
  readonly getDecision: (
    operation: Operation,
    decisionId: string,
    project: string,
  ) => Effect.Effect<
    { readonly record: RemoteCardRecord; readonly item: DecisionInboxItem },
    DecisionInboxUnavailableError | DecisionInboxItemNotFoundError
  >;
  readonly sideChatEnabled: (
    capability: "sideChatAnswers" | "sideChatClose" | "sideChatEdits",
  ) => Effect.Effect<boolean>;
  readonly editDecision: (
    input: EditInput & { readonly patch: SideChatEditPatch },
  ) => Effect.Effect<RemoteCardRecord, DecisionInboxSideChatError>;
  readonly takeBackEdit: (
    input: EditInput & { readonly editMessageId: string },
  ) => Effect.Effect<RemoteCardRecord, DecisionInboxSideChatError>;
  readonly closeDecision: (input: {
    readonly target: string;
    readonly body: string;
    readonly cardRevision: number;
    readonly contentChangedAt?: number;
    readonly idempotencyKey: string;
    readonly receiptId: string;
    readonly threadId: string;
    readonly messageId: string;
  }) => Effect.Effect<RemoteCardRecord, DecisionInboxSideChatError>;
  readonly submitDecision: (input: {
    readonly record: RemoteCardRecord;
    readonly request: DecisionInboxAnswerRequest;
    readonly receiptId: string;
    readonly submissionKey: string;
    readonly t3MessageId?: string;
    readonly saidInChat?: SaidInChat;
    readonly guardSeen?: string;
  }) => Effect.Effect<
    RemoteDecisionAnswerResult,
    | DecisionInboxUnavailableError
    | DecisionInboxItemClosedError
    | DecisionInboxItemNotFoundError
    | DecisionInboxStaleError
    | DecisionInboxGuardError
    | DecisionInboxAnswerInvalidError
  >;
  readonly undoDecision: (
    request: DecisionInboxUndoRequest,
  ) => Effect.Effect<
    { readonly recordedAt: string },
    | DecisionInboxUnavailableError
    | DecisionInboxItemClosedError
    | DecisionInboxItemNotFoundError
    | DecisionInboxUndoTooLateError
    | DecisionInboxAnswerInvalidError
  >;
  readonly snoozeDecision: (
    request: DecisionInboxDeferRequest,
  ) => Effect.Effect<
    { readonly recordedAt: string },
    DecisionInboxUnavailableError | DecisionInboxItemClosedError | DecisionInboxItemNotFoundError
  >;
  readonly sleepForInvestigation: (
    request: DecisionInboxSleepRequest,
  ) => Effect.Effect<
    RemoteDecisionSleepResult,
    DecisionInboxUnavailableError | DecisionInboxItemClosedError | DecisionInboxItemNotFoundError
  >;
  readonly isSideChatConfigured: () => boolean;
  readonly sideChatGetDecision: (input: {
    readonly threadId: string;
    readonly decisionId?: string;
  }) => Effect.Effect<
    { readonly record: RemoteCardRecord; readonly item: DecisionInboxItem },
    DecisionInboxSideChatError
  >;
  readonly sideChatAnnotateDecision: (input: {
    readonly threadId: string;
    readonly body: string;
    readonly wake?: boolean;
    readonly idempotencyKey?: string;
    readonly decisionId?: string;
  }) => Effect.Effect<RemoteDecisionSideChatMutationResult, DecisionInboxSideChatError>;
  readonly sideChatWakeDecision: (input: {
    readonly threadId: string;
    readonly summary?: string;
    readonly idempotencyKey?: string;
    readonly decisionId?: string;
  }) => Effect.Effect<RemoteDecisionSideChatMutationResult, DecisionInboxSideChatError>;
  readonly runLiveStream: (onChange: () => void) => Effect.Effect<void>;
  readonly getCachedSnapshot: () => DecisionInboxSnapshot | null;
}

export function createRemoteDecisionInboxClient(
  config: RemoteDecisionInboxConfig,
  options?: RemoteDecisionInboxOptions,
): RemoteDecisionInboxClient {
  const fetchImpl = options?.fetch ?? globalThis.fetch;
  const WebSocketCtor: RemoteWebSocketConstructor | undefined =
    options?.WebSocket === null
      ? undefined
      : (options?.WebSocket ??
        (typeof globalThis.WebSocket === "function"
          ? (globalThis.WebSocket as unknown as RemoteWebSocketConstructor)
          : undefined));
  const pingIntervalMs = options?.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
  const backoffScheduleMs = options?.backoffScheduleMs ?? DEFAULT_BACKOFF_SCHEDULE_MS;
  const requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const records = new Map<string, RemoteCardRecord>();
  const localSleepBindings = new Map<string, string>();
  let lastCursor: string | null = null;
  let lastObservedAt: string | null = null;
  let hasSyncedSnapshot = false;
  let liveStreamSynced = false;
  const liveListeners = new Set<() => void>();

  const currentIsoNow = Effect.map(DateTime.now, DateTime.formatIso);
  const nowIsoUnsafe = () => DateTime.formatIso(DateTime.nowUnsafe());

  const syncSideChatBindingFromRecord = (record: RemoteCardRecord) => {
    const ref = mapRemoteSideChatRef(record.sideChatRef);
    if (ref !== undefined) {
      localSleepBindings.set(ref.threadId, record.id);
    }
  };

  const buildSnapshot = (observedAt: string): DecisionInboxSnapshot => {
    const items: DecisionInboxItem[] = [];
    let rejectedCount = 0;
    for (const record of records.values()) {
      if (record.state === "proposed") continue;
      const mapped = mapRemoteCardRecord(record);
      if (mapped === null) {
        rejectedCount += 1;
        continue;
      }
      items.push(mapped);
    }
    return {
      items,
      observedAt,
      source: "remote",
      rejectedCount,
    };
  };

  const notifyLiveListeners = (observedAt: string) => {
    lastObservedAt = observedAt;
    hasSyncedSnapshot = true;
    for (const listener of liveListeners) {
      listener();
    }
  };

  const upsertRecord = (record: RemoteCardRecord, observedAt: string) => {
    records.set(record.id, record);
    syncSideChatBindingFromRecord(record);
    notifyLiveListeners(observedAt);
  };

  const replaceRecords = (nextRecords: ReadonlyArray<RemoteCardRecord>, observedAt: string) => {
    records.clear();
    for (const record of nextRecords) {
      records.set(record.id, record);
      syncSideChatBindingFromRecord(record);
    }
    notifyLiveListeners(observedAt);
  };

  const applyStreamFrame = (frame: unknown, observedAt: string): boolean => {
    if (!isRawRecord(frame)) return false;
    const kind = readText(frame._tag) ?? readText(frame.type);
    if (frame.cursor !== undefined && frame.cursor !== null) {
      const nextCursor = String(frame.cursor);
      if (nextCursor.length > 0) lastCursor = nextCursor;
    }
    if (kind === "SnapshotResync") {
      if (!Array.isArray(frame.records)) return false;
      const parsed: RemoteCardRecord[] = [];
      for (const entry of frame.records) {
        const record = parseRemoteCardRecord(entry);
        if (record !== null) parsed.push(record);
      }
      replaceRecords(parsed, observedAt);
      return true;
    }
    if (kind === "InboxChanged") {
      const deletedId = readText(frame.deletedId);
      if (deletedId !== undefined) {
        records.delete(deletedId);
        notifyLiveListeners(observedAt);
        return true;
      }
      const record = parseRemoteCardRecord(frame.record);
      if (record !== null) {
        upsertRecord(record, observedAt);
        return true;
      }
    }
    return false;
  };

  const requestJson = Effect.fn("DecisionInboxRemote.requestJson")(function* (input: {
    readonly path: string;
    readonly bearerToken: string;
    readonly body?: unknown;
    readonly operation: Operation;
  }) {
    const serialized =
      input.body === undefined
        ? undefined
        : yield* encodeJsonEffect(input.body).pipe(
            Effect.mapError(
              (cause) =>
                new DecisionInboxUnavailableError({
                  operation: input.operation,
                  reason: "write_failed",
                  cause,
                }),
            ),
          );

    const outcome = yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetchImpl(`${config.baseUrl}${input.path}`, {
          method: serialized === undefined ? "GET" : "POST",
          headers: {
            ...config.accessHeaders,
            authorization: `Bearer ${input.bearerToken}`,
            "content-type": "application/json",
          },
          ...(serialized === undefined
            ? { cache: "no-store", redirect: "error" }
            : { body: serialized }),
          ...(["/person/NoteDecision", "/person/EditDecision", "/person/TakeBackEdit"].includes(
            input.path,
          )
            ? { redirect: "error" }
            : {}),
          signal,
        });
        const text = await response.text();
        const json =
          text.trim().length > 0 ? Option.getOrUndefined(decodeJsonOption(text)) : undefined;
        return { status: response.status, ok: response.ok, json, text };
      },
      catch: (cause) =>
        new DecisionInboxUnavailableError({
          operation: input.operation,
          reason: "read_failed",
          cause,
        }),
    }).pipe(Effect.timeoutOption(Duration.millis(requestTimeoutMs)));

    if (Option.isNone(outcome)) {
      return yield* new DecisionInboxUnavailableError({
        operation: input.operation,
        reason: "command_timed_out",
      });
    }
    return outcome.value;
  });

  const sideChatEnabled: RemoteDecisionInboxClient["sideChatEnabled"] = Effect.fn(
    "DecisionInboxRemote.sideChatEnabled",
  )((capability) =>
    requestJson({
      path: "/person/capabilities",
      bearerToken: config.token,
      operation: "answer",
    }).pipe(
      Effect.map(({ ok, json }) => ok && isRawRecord(json) && json[capability] === true),
      Effect.orElseSucceed(() => false),
    ),
  );

  const fetchViewPages = Effect.fn("DecisionInboxRemote.fetchViewPages")(function* (
    operation: Operation,
    view: "open" | "snoozed",
  ) {
    const collected: RemoteCardRecord[] = [];
    let after: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES_PER_VIEW; page += 1) {
      const response = yield* requestJson({
        path: "/person/ListInbox",
        bearerToken: config.token,
        operation,
        body: {
          input: { view },
          take: LIST_PAGE_SIZE,
          ...(after === undefined ? {} : { after }),
        },
      });
      if (!response.ok) {
        return yield* new DecisionInboxUnavailableError({
          operation,
          reason:
            response.status === 401 || response.status === 403 ? "command_refused" : "read_failed",
        });
      }
      if (!isRawRecord(response.json) || !Array.isArray(response.json.entries)) {
        return yield* new DecisionInboxUnavailableError({
          operation,
          reason: "invalid_output",
        });
      }
      for (const entry of response.json.entries) {
        const record = parseRemoteCardRecord(entry);
        if (record !== null) collected.push(record);
      }
      const nextCursor =
        typeof response.json.cursor === "string" && response.json.cursor.length > 0
          ? response.json.cursor
          : undefined;
      if (nextCursor === undefined || nextCursor === after) break;
      after = nextCursor;
    }
    return collected;
  });

  const refreshFromListInbox = Effect.fn("DecisionInboxRemote.refreshFromListInbox")(function* (
    operation: Operation,
  ) {
    const openEntries = yield* fetchViewPages(operation, "open");
    const snoozedEntries = yield* fetchViewPages(operation, "snoozed");
    const merged = new Map<string, RemoteCardRecord>();
    for (const entry of [...openEntries, ...snoozedEntries]) {
      merged.set(entry.id, entry);
    }
    const observedAt = yield* currentIsoNow;
    replaceRecords([...merged.values()], observedAt);
    return buildSnapshot(observedAt);
  });

  const load: RemoteDecisionInboxClient["load"] = Effect.fn("DecisionInboxRemote.load")(
    function* (operation, loadOptions) {
      if (
        !loadOptions?.forceRefresh &&
        liveStreamSynced &&
        hasSyncedSnapshot &&
        lastObservedAt !== null
      ) {
        return buildSnapshot(lastObservedAt);
      }
      return yield* refreshFromListInbox(operation);
    },
  );

  const getDecision: RemoteDecisionInboxClient["getDecision"] = Effect.fn(
    "DecisionInboxRemote.getDecision",
  )(function* (operation, decisionId, project) {
    const response = yield* requestJson({
      path: "/person/GetDecision",
      bearerToken: config.token,
      operation,
      body: { input: { decisionId } },
    });
    if (!response.ok) {
      const tag = extractRejectionTag(response.json);
      if (tag === "NotFound" || response.status === 404) {
        return yield* new DecisionInboxItemNotFoundError({ project, itemId: decisionId });
      }
      return yield* new DecisionInboxUnavailableError({
        operation,
        reason:
          response.status === 401 || response.status === 403 ? "command_refused" : "read_failed",
      });
    }
    const rawRecord =
      isRawRecord(response.json) && isRawRecord(response.json.record)
        ? response.json.record
        : response.json;
    const record = parseRemoteCardRecord(rawRecord);
    if (record === null) {
      return yield* new DecisionInboxUnavailableError({ operation, reason: "invalid_output" });
    }
    const mapped = mapRemoteCardRecord(record);
    if (mapped === null) {
      return yield* new DecisionInboxItemNotFoundError({ project, itemId: decisionId });
    }
    records.set(record.id, record);
    syncSideChatBindingFromRecord(record);
    return { record, item: mapped };
  });

  const sendEdit = Effect.fn("DecisionInboxRemote.sendEdit")(function* (
    request:
      | Parameters<RemoteDecisionInboxClient["editDecision"]>[0]
      | Parameters<RemoteDecisionInboxClient["takeBackEdit"]>[0],
  ) {
    const {
      target,
      cardRevision,
      contentDigest,
      contentChangedAt,
      receiptId,
      threadId,
      messageId,
      note,
    } = request;
    if (!Number.isSafeInteger(contentChangedAt) || contentChangedAt < 0)
      return yield* new DecisionInboxSideChatError({ code: "stale_read" });
    const action = "patch" in request ? "EditDecision" : "TakeBackEdit";
    const change =
      "patch" in request
        ? {
            patch: {
              ...request.patch,
              facts:
                request.patch.facts?.map(({ label, value }) => ({ k: label, v: value })) ??
                request.patch.facts,
            },
          }
        : { editMessageId: request.editMessageId };
    const response = yield* requestJson({
      path: "/person/" + action,
      operation: "answer",
      bearerToken: config.token,
      body: {
        target,
        input: {
          cardRevision,
          contentDigest,
          contentChangedAt,
          note,
          ...change,
          provenance: {
            _tag: "PersonTap",
            surface: "side-chat",
            receiptId,
            saidInChat: { threadId, messageId, delegated: false },
          },
        },
      },
    }).pipe(
      Effect.mapError(
        (cause) => new DecisionInboxSideChatError({ code: "outcome_unknown", cause }),
      ),
    );
    if (!response.ok && response.status < 500) {
      if (response.status === 401 || response.status === 403)
        return yield* new DecisionInboxSideChatError({ code: "edit_unauthorized" });
      switch (extractRejectionTag(response.json)) {
        case "AlreadyClosed":
          return yield* new DecisionInboxSideChatError({
            code:
              isRawRecord(response.json) &&
              isRawRecord(response.json.record) &&
              response.json.record.state === "answered"
                ? "answered"
                : "closed",
          });
        case "SubmissionConflict":
          return yield* new DecisionInboxSideChatError({ code: "edit_conflict" });
        case "Incomplete":
          return yield* new DecisionInboxSideChatError({
            code: "invalid_request",
            refusal: "invalid_edit",
          });
        case "NotFound":
          return yield* new DecisionInboxSideChatError({ code: "not_found" });
        case "Unauthorized":
          return yield* new DecisionInboxSideChatError({ code: "edit_unauthorized" });
      }
    }
    const { record } = extractCommandRecord(response.json);
    if (
      !response.ok ||
      !record ||
      record.id !== target ||
      !Array.isArray(record.personEdits) ||
      !record.personEdits.some(
        (entry) =>
          entry?.saidInChat?.threadId === threadId &&
          entry.saidInChat.messageId === messageId &&
          entry.saidInChat.delegated === false &&
          entry.before &&
          entry.after &&
          ("editMessageId" in request
            ? entry.takesBack === request.editMessageId
            : entry.takesBack == null),
      )
    )
      return yield* new DecisionInboxSideChatError({ code: "outcome_unknown" });
    upsertRecord(record, yield* currentIsoNow);
    return record;
  });

  const closeDecision: RemoteDecisionInboxClient["closeDecision"] = Effect.fn(
    "DecisionInboxRemote.closeDecision",
  )(function* ({
    target,
    body,
    cardRevision,
    contentChangedAt,
    idempotencyKey,
    receiptId,
    threadId,
    messageId,
  }) {
    const response = yield* requestJson({
      path: "/person/NoteDecision",
      bearerToken: config.token,
      operation: "answer",
      body: {
        target,
        input: {
          body,
          close: true,
          cardRevision,
          ...(contentChangedAt !== undefined ? { contentChangedAt } : {}),
          idempotencyKey,
          provenance: {
            _tag: "PersonTap",
            surface: "side-chat",
            receiptId,
            saidInChat: { threadId, messageId, delegated: false },
          },
        },
      },
    }).pipe(
      Effect.mapError(
        (cause) => new DecisionInboxSideChatError({ code: "outcome_unknown", cause }),
      ),
    );
    if (!response.ok) {
      if (response.status === 401 || response.status === 403)
        return yield* new DecisionInboxSideChatError({ code: "close_unauthorized" });
      switch (extractRejectionTag(response.json)) {
        case "AlreadyClosed":
          return yield* new DecisionInboxSideChatError({ code: "closed" });
        case "SubmissionConflict":
          return yield* new DecisionInboxSideChatError({ code: "close_conflict" });
        case "Incomplete":
          return yield* new DecisionInboxSideChatError({ code: "invalid_request" });
        case "NotFound":
          return yield* new DecisionInboxSideChatError({ code: "not_found" });
        case "Unauthorized":
          return yield* new DecisionInboxSideChatError({ code: "close_unauthorized" });
      }
      return yield* new DecisionInboxSideChatError({
        code:
          response.status >= 400 && response.status < 500 && response.status !== 408
            ? "invalid_request"
            : "outcome_unknown",
      });
    }
    const { record } = extractCommandRecord(response.json);
    if (!record || record.id !== target || record.state !== "closed")
      return yield* new DecisionInboxSideChatError({ code: "outcome_unknown" });
    upsertRecord(record, yield* currentIsoNow);
    return record;
  });

  const submitDecision: RemoteDecisionInboxClient["submitDecision"] = Effect.fn(
    "DecisionInboxRemote.submitDecision",
  )(function* (input) {
    const { record, request, receiptId, submissionKey, t3MessageId, guardSeen } = input;
    const response = yield* requestJson({
      path: "/person/SubmitDecision",
      bearerToken: config.token,
      operation: "answer",
      body: {
        target: record.id,
        input: {
          decisionId: record.id,
          ...remoteAnswerFields(record, request),
          ...(record.contentDigest === undefined ? {} : { contentDigest: record.contentDigest }),
          ...(record.cardRevision === undefined ? {} : { cardRevision: record.cardRevision }),
          ...(guardSeen === undefined ? {} : { guardSeen }),
          submissionKey,
          provenance: {
            _tag: "PersonTap",
            ...(input.saidInChat === undefined
              ? { surface: "t3" }
              : { surface: "side-chat", saidInChat: input.saidInChat }),
            receiptId,
            ...(t3MessageId === undefined || input.saidInChat ? {} : { t3MessageId }),
          },
        },
      },
    });
    if (!response.ok) {
      const tag = extractRejectionTag(response.json);
      switch (tag) {
        case "AlreadyClosed":
          return yield* new DecisionInboxItemClosedError({
            itemId: record.id,
            status: extractClosedStatus(response.json),
          });
        case "NotFound":
          return yield* new DecisionInboxItemNotFoundError({
            project: request.project,
            itemId: record.id,
          });
        case "ChoicesChanged":
        case "SubmissionConflict":
          return yield* new DecisionInboxStaleError({ itemId: record.id });
        case "SpecificsChanged":
          return yield* new DecisionInboxGuardError({ itemId: record.id, problem: "mismatch" });
        case "GuardRequired":
          return yield* new DecisionInboxGuardError({ itemId: record.id, problem: "missing" });
        case "Incomplete":
          return yield* new DecisionInboxAnswerInvalidError({
            itemId: record.id,
            problem: "incomplete",
          });
        case "Unauthorized":
          return yield* new DecisionInboxUnavailableError({
            operation: "answer",
            reason: "command_refused",
          });
        default:
          return yield* new DecisionInboxUnavailableError({
            operation: "answer",
            reason:
              response.status === 401 || response.status === 403
                ? "command_refused"
                : "write_failed",
          });
      }
    }

    const observedAt = yield* currentIsoNow;
    const { record: updatedRecord, undoUntil: explicitUndoUntil } = extractCommandRecord(
      response.json,
    );
    if (updatedRecord !== null) {
      upsertRecord(updatedRecord, observedAt);
    }
    const recordedAt =
      toIsoTime(updatedRecord?.answer?.submittedAt) ??
      toIsoTime(updatedRecord?.answeredAt) ??
      toIsoTime(updatedRecord?.updatedAt) ??
      observedAt;
    const undoForMs = updatedRecord?.undoForMs ?? record.undoForMs ?? 10_000;
    const undoUntil =
      explicitUndoUntil ??
      (typeof undoForMs === "number" && Number.isFinite(undoForMs) && undoForMs > 0
        ? toIsoTime(Date.parse(recordedAt) + undoForMs)
        : undefined);
    return {
      recordedAt,
      receiptId,
      settlement: "recorded" as const,
      submissionKey,
      ...(undoUntil === undefined ? {} : { undoUntil }),
    };
  });

  const undoDecision: RemoteDecisionInboxClient["undoDecision"] = Effect.fn(
    "DecisionInboxRemote.undoDecision",
  )(function* (request) {
    const response = yield* requestJson({
      path: "/person/UndoDecision",
      bearerToken: config.token,
      operation: "undo",
      body: {
        target: request.itemId,
        input: { decisionId: request.itemId, submissionKey: request.submissionKey },
      },
    });
    if (!response.ok) {
      const tag = extractRejectionTag(response.json);
      switch (tag) {
        case "UndoTooLate":
          return yield* new DecisionInboxUndoTooLateError({ itemId: request.itemId });
        case "AlreadyClosed":
          return yield* new DecisionInboxItemClosedError({
            itemId: request.itemId,
            status: extractClosedStatus(response.json),
          });
        case "NotFound":
          return yield* new DecisionInboxItemNotFoundError({
            project: request.project,
            itemId: request.itemId,
          });
        case "SubmissionConflict":
          return yield* new DecisionInboxAnswerInvalidError({
            itemId: request.itemId,
            problem: "empty",
          });
        case "Unauthorized":
          return yield* new DecisionInboxUnavailableError({
            operation: "undo",
            reason: "command_refused",
          });
        default:
          return yield* new DecisionInboxUnavailableError({
            operation: "undo",
            reason:
              response.status === 401 || response.status === 403
                ? "command_refused"
                : "write_failed",
          });
      }
    }
    const observedAt = yield* currentIsoNow;
    const { record: updatedRecord } = extractCommandRecord(response.json);
    if (updatedRecord !== null) {
      upsertRecord(updatedRecord, observedAt);
    }
    return { recordedAt: toIsoTime(updatedRecord?.updatedAt) ?? observedAt };
  });

  const snoozeDecision: RemoteDecisionInboxClient["snoozeDecision"] = Effect.fn(
    "DecisionInboxRemote.snoozeDecision",
  )(function* (request) {
    const nowMs = yield* Clock.currentTimeMillis;
    const snoozedUntilMs =
      request.until !== undefined ? Date.parse(request.until) : nowMs + DEFAULT_SNOOZE_DURATION_MS;
    const response = yield* requestJson({
      path: "/person/SnoozeDecision",
      bearerToken: config.token,
      operation: "defer",
      body: {
        target: request.itemId,
        input: { decisionId: request.itemId, snoozedUntil: snoozedUntilMs },
      },
    });
    if (!response.ok) {
      const tag = extractRejectionTag(response.json);
      switch (tag) {
        case "AlreadyClosed":
          return yield* new DecisionInboxItemClosedError({
            itemId: request.itemId,
            status: extractClosedStatus(response.json),
          });
        case "NotFound":
          return yield* new DecisionInboxItemNotFoundError({
            project: request.project,
            itemId: request.itemId,
          });
        case "Unauthorized":
          return yield* new DecisionInboxUnavailableError({
            operation: "defer",
            reason: "command_refused",
          });
        default:
          return yield* new DecisionInboxUnavailableError({
            operation: "defer",
            reason:
              response.status === 401 || response.status === 403
                ? "command_refused"
                : "write_failed",
          });
      }
    }
    const observedAt = yield* currentIsoNow;
    const { record: updatedRecord } = extractCommandRecord(response.json);
    if (updatedRecord !== null) {
      upsertRecord(updatedRecord, observedAt);
    }
    return { recordedAt: toIsoTime(updatedRecord?.updatedAt) ?? observedAt };
  });

  const sleepForInvestigation: RemoteDecisionInboxClient["sleepForInvestigation"] = Effect.fn(
    "DecisionInboxRemote.sleepForInvestigation",
  )(function* (request) {
    const wakeByMs = request.wakeBy !== undefined ? Date.parse(request.wakeBy) : undefined;
    const response = yield* requestJson({
      path: "/person/SleepForInvestigation",
      bearerToken: config.token,
      operation: "sleep",
      body: {
        target: request.itemId,
        input: {
          decisionId: request.itemId,
          sideChatRef: request.sideChatRef,
          ...(wakeByMs === undefined ? {} : { wakeBy: wakeByMs }),
        },
      },
    });
    if (!response.ok) {
      const tag = extractRejectionTag(response.json);
      switch (tag) {
        case "AlreadyClosed":
          return yield* new DecisionInboxItemClosedError({
            itemId: request.itemId,
            status: extractClosedStatus(response.json),
          });
        case "NotFound":
          return yield* new DecisionInboxItemNotFoundError({
            project: request.project,
            itemId: request.itemId,
          });
        case "Unauthorized":
          return yield* new DecisionInboxUnavailableError({
            operation: "sleep",
            reason: "command_refused",
          });
        default:
          return yield* new DecisionInboxUnavailableError({
            operation: "sleep",
            reason:
              response.status === 401 || response.status === 403
                ? "command_refused"
                : "write_failed",
          });
      }
    }
    localSleepBindings.set(request.sideChatRef.threadId, request.itemId);
    const observedAt = yield* currentIsoNow;
    const { record: updatedRecord } = extractCommandRecord(response.json);
    if (updatedRecord !== null) {
      upsertRecord(updatedRecord, observedAt);
    }
    const snoozedUntil = toIsoTime(updatedRecord?.snoozedUntil) ?? request.wakeBy;
    return {
      recordedAt: toIsoTime(updatedRecord?.updatedAt) ?? observedAt,
      ...(snoozedUntil === undefined ? {} : { snoozedUntil }),
    };
  });

  const isSideChatConfigured = () => config.sideChatSecret !== undefined;

  const findBoundDecisionIdInCache = (threadId: string): string | undefined => {
    for (const record of records.values()) {
      const ref = mapRemoteSideChatRef(record.sideChatRef);
      if (ref?.threadId === threadId) return record.id;
    }
    return localSleepBindings.get(threadId);
  };

  const resolveSideChatDecisionId = Effect.fn("DecisionInboxRemote.resolveSideChatDecisionId")(
    function* (threadId: string, requestedDecisionId?: string) {
      let boundId = findBoundDecisionIdInCache(threadId);
      if (boundId === undefined) {
        yield* refreshFromListInbox("list").pipe(
          Effect.mapError(
            (cause) => new DecisionInboxSideChatError({ code: "unavailable", cause }),
          ),
        );
        boundId = findBoundDecisionIdInCache(threadId);
      }
      if (boundId === undefined) {
        return yield* new DecisionInboxSideChatError({ code: "unbound_thread" });
      }
      const trimmedRequested = requestedDecisionId?.trim();
      if (
        trimmedRequested !== undefined &&
        trimmedRequested.length > 0 &&
        trimmedRequested !== boundId
      ) {
        return yield* new DecisionInboxSideChatError({
          code: "decision_mismatch",
          decisionId: trimmedRequested,
        });
      }
      return boundId;
    },
  );

  const callSideChatEndpoint = Effect.fn("DecisionInboxRemote.callSideChatEndpoint")(
    function* (input: {
      readonly threadId: string;
      readonly requestedDecisionId?: string;
      readonly path: string;
      readonly buildBody: (decisionId: string) => unknown;
    }) {
      if (config.sideChatSecret === undefined) {
        return yield* new DecisionInboxSideChatError({ code: "not_configured" });
      }
      const decisionId = yield* resolveSideChatDecisionId(
        input.threadId,
        input.requestedDecisionId,
      );
      const nowMs = yield* Clock.currentTimeMillis;
      const jwt = yield* Effect.try({
        try: () =>
          mintDecisionSideChatToken({
            secret: config.sideChatSecret!,
            decisionId,
            threadId: input.threadId,
            nowMs,
          }),
        catch: (cause) =>
          new DecisionInboxSideChatError({ code: "not_configured", decisionId, cause }),
      });
      const response = yield* requestJson({
        path: input.path,
        bearerToken: jwt,
        operation: "list",
        body: input.buildBody(decisionId),
      }).pipe(
        Effect.mapError(
          (cause) => new DecisionInboxSideChatError({ code: "unavailable", decisionId, cause }),
        ),
      );
      if (!response.ok) {
        const tag = extractRejectionTag(response.json);
        if (tag === "NotFound" || response.status === 404) {
          return yield* new DecisionInboxSideChatError({ code: "not_found", decisionId });
        }
        if (tag === "AlreadyClosed") {
          return yield* new DecisionInboxSideChatError({ code: "closed", decisionId });
        }
        if (tag === "Unauthorized" || response.status === 401 || response.status === 403) {
          return yield* new DecisionInboxSideChatError({ code: "decision_mismatch", decisionId });
        }
        if (response.status >= 400 && response.status < 500) {
          return yield* new DecisionInboxSideChatError({ code: "invalid_request", decisionId });
        }
        return yield* new DecisionInboxSideChatError({ code: "unavailable", decisionId });
      }
      return { decisionId, json: response.json };
    },
  );

  const sideChatGetDecision: RemoteDecisionInboxClient["sideChatGetDecision"] = Effect.fn(
    "DecisionInboxRemote.sideChatGetDecision",
  )(function* (input) {
    const { decisionId, json } = yield* callSideChatEndpoint({
      threadId: input.threadId,
      ...(input.decisionId === undefined ? {} : { requestedDecisionId: input.decisionId }),
      path: "/side-chat/GetDecision",
      buildBody: (id) => ({ input: { decisionId: id } }),
    });
    const rawRecord = isRawRecord(json) && isRawRecord(json.record) ? json.record : json;
    const record = parseRemoteCardRecord(rawRecord);
    const mapped = record === null ? null : mapRemoteCardRecord(record);
    if (record === null || record.id !== decisionId || mapped === null) {
      return yield* new DecisionInboxSideChatError({ code: "unavailable", decisionId });
    }
    records.set(record.id, record);
    syncSideChatBindingFromRecord(record);
    return { record, item: mapped };
  });

  const sideChatAnnotateDecision: RemoteDecisionInboxClient["sideChatAnnotateDecision"] = Effect.fn(
    "DecisionInboxRemote.sideChatAnnotateDecision",
  )(function* (input) {
    const body = input.body.trim();
    if (body.length === 0) {
      return yield* new DecisionInboxSideChatError({ code: "invalid_request" });
    }
    const { decisionId, json } = yield* callSideChatEndpoint({
      threadId: input.threadId,
      ...(input.decisionId === undefined ? {} : { requestedDecisionId: input.decisionId }),
      path: "/side-chat/AnnotateDecision",
      buildBody: (id) => ({
        target: id,
        input: {
          decisionId: id,
          body,
          ...(input.wake === undefined ? {} : { wake: input.wake }),
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        },
      }),
    });
    const observedAt = yield* currentIsoNow;
    const { record } = extractCommandRecord(json);
    let decision: DecisionInboxItem | undefined;
    if (record !== null) {
      upsertRecord(record, observedAt);
      decision = mapRemoteCardRecord(record) ?? undefined;
    }
    return {
      ok: true as const,
      decisionId,
      ...(decision === undefined ? {} : { decision }),
    };
  });

  const sideChatWakeDecision: RemoteDecisionInboxClient["sideChatWakeDecision"] = Effect.fn(
    "DecisionInboxRemote.sideChatWakeDecision",
  )(function* (input) {
    const summary = input.summary?.trim();
    const { decisionId, json } = yield* callSideChatEndpoint({
      threadId: input.threadId,
      ...(input.decisionId === undefined ? {} : { requestedDecisionId: input.decisionId }),
      path: "/side-chat/WakeDecision",
      buildBody: (id) => ({
        target: id,
        input: {
          decisionId: id,
          ...(summary ? { summary } : {}),
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        },
      }),
    });
    const observedAt = yield* currentIsoNow;
    const { record } = extractCommandRecord(json);
    let decision: DecisionInboxItem | undefined;
    if (record !== null) {
      upsertRecord(record, observedAt);
      decision = mapRemoteCardRecord(record) ?? undefined;
    }
    return {
      ok: true as const,
      decisionId,
      ...(decision === undefined ? {} : { decision }),
    };
  });

  // Untraced: called inside the long-lived remote live-stream loop.
  const runWebSocketOnce = Effect.fnUntraced(function* () {
    if (WebSocketCtor === undefined) return { opened: false };
    const ticketRes = yield* requestJson({
      path: "/ws-ticket",
      bearerToken: config.token,
      operation: "list",
      body: {},
    }).pipe(Effect.option);
    if (Option.isNone(ticketRes) || !ticketRes.value.ok) {
      return { opened: false };
    }
    const ticket = isRawRecord(ticketRes.value.json)
      ? readText(ticketRes.value.json.ticket)
      : undefined;
    if (ticket === undefined) return { opened: false };

    const wsBase = toWebSocketBaseUrl(config.baseUrl);
    const sinceParam = lastCursor !== null ? `&since=${encodeURIComponent(lastCursor)}` : "";
    const wsUrl = `${wsBase}/ws?ticket=${encodeURIComponent(ticket)}${sinceParam}`;

    const wsOption = yield* Effect.try({
      try: () =>
        config.accessHeaders !== undefined
          ? new WebSocketCtor(wsUrl, { headers: config.accessHeaders })
          : new WebSocketCtor(wsUrl),
      catch: () => "ws_open_failed" as const,
    }).pipe(Effect.option);
    if (Option.isNone(wsOption)) return { opened: false };
    const ws = wsOption.value;

    let opened = false;
    const pingFiber = yield* Effect.sleep(Duration.millis(pingIntervalMs)).pipe(
      Effect.andThen(
        Effect.sync(() => {
          if (!opened) return;
          try {
            ws.send("ping");
          } catch {
            // Next close/error event triggers reconnect.
          }
        }),
      ),
      Effect.forever,
      Effect.forkChild,
    );

    return yield* Effect.callback<{ readonly opened: boolean }>((resume) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        liveStreamSynced = false;
        resume(Effect.succeed({ opened }));
      };

      ws.addEventListener("open", () => {
        opened = true;
      });
      ws.addEventListener("message", (event) => {
        const rawData = isRawRecord(event) && "data" in event ? event.data : undefined;
        const text =
          typeof rawData === "string"
            ? rawData
            : rawData instanceof Uint8Array
              ? new TextDecoder().decode(rawData)
              : rawData instanceof ArrayBuffer
                ? new TextDecoder().decode(new Uint8Array(rawData))
                : undefined;
        if (text === undefined || text === "pong" || text.trim().length === 0) return;
        const parsed = decodeJsonOption(text);
        if (Option.isSome(parsed) && applyStreamFrame(parsed.value, nowIsoUnsafe())) {
          liveStreamSynced = true;
        }
      });
      ws.addEventListener("error", () => {
        liveStreamSynced = false;
        try {
          ws.close();
        } catch {
          // Ignore close errors during teardown.
        }
        finish();
      });
      ws.addEventListener("close", () => {
        finish();
      });

      return Effect.sync(() => {
        liveStreamSynced = false;
        try {
          ws.close();
        } catch {
          // Ignore close errors during interruption.
        }
      });
    }).pipe(Effect.ensuring(Fiber.interrupt(pingFiber)));
  });

  // Untraced: called inside the long-lived remote live-stream loop.
  const runSseOnce = Effect.fnUntraced(function* () {
    const sinceQuery = lastCursor !== null ? `?since=${encodeURIComponent(lastCursor)}` : "";
    const headers: Record<string, string> = {
      ...config.accessHeaders,
      authorization: `Bearer ${config.token}`,
      accept: "text/event-stream",
    };
    if (lastCursor !== null) {
      headers["last-event-id"] = lastCursor;
    }

    return yield* Effect.tryPromise({
      try: async (signal) => {
        const response = await fetchImpl(`${config.baseUrl}/stream${sinceQuery}`, {
          method: "GET",
          headers,
          signal,
        });
        if (!response.ok || response.body === null) {
          return { connected: false };
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        try {
          while (!signal.aborted) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            for (;;) {
              const sepMatch = /\r?\n\r?\n/u.exec(buffer);
              if (!sepMatch) break;
              const block = buffer.slice(0, sepMatch.index);
              buffer = buffer.slice(sepMatch.index + sepMatch[0].length);
              const dataLines: string[] = [];
              let eventId: string | undefined;
              for (const line of block.split(/\r?\n/u)) {
                if (line.startsWith(":")) continue;
                if (line.startsWith("data:")) {
                  dataLines.push(line.slice(5).trimStart());
                } else if (line.startsWith("id:")) {
                  const id = line.slice(3).trim();
                  if (id.length > 0) eventId = id;
                }
              }
              if (eventId !== undefined) lastCursor = eventId;
              const payload = dataLines.join("\n").trim();
              if (payload.length === 0) continue;
              const parsed = decodeJsonOption(payload);
              if (Option.isSome(parsed) && applyStreamFrame(parsed.value, nowIsoUnsafe())) {
                liveStreamSynced = true;
              }
            }
          }
        } catch {
          // Stream aborted or disconnected.
        } finally {
          liveStreamSynced = false;
          try {
            await reader.cancel();
          } catch {
            // Ignore cancellation errors on shutdown.
          }
        }
        return { connected: true };
      },
      catch: () => ({ connected: false }),
    }).pipe(Effect.orElseSucceed(() => ({ connected: false })));
  });

  const runLiveStream: RemoteDecisionInboxClient["runLiveStream"] = Effect.fn(
    "DecisionInboxRemote.runLiveStream",
  )(function* (onChange) {
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        liveListeners.add(onChange);
      }),
      () =>
        Effect.sync(() => {
          liveListeners.delete(onChange);
          if (liveListeners.size === 0) {
            liveStreamSynced = false;
          }
        }),
    );

    let consecutiveWsFailures = 0;
    let backoffIndex = 0;

    for (;;) {
      let connected = false;
      if (WebSocketCtor !== undefined && consecutiveWsFailures < 2) {
        const wsResult = yield* runWebSocketOnce();
        connected = wsResult.opened;
        if (wsResult.opened) {
          consecutiveWsFailures = 0;
          backoffIndex = 0;
        } else {
          consecutiveWsFailures += 1;
        }
      } else {
        const sseResult = yield* runSseOnce();
        connected = sseResult.connected;
        if (sseResult.connected) {
          backoffIndex = 0;
        } else {
          yield* refreshFromListInbox("list").pipe(Effect.ignore);
          if (WebSocketCtor !== undefined) {
            consecutiveWsFailures = 0;
          }
        }
      }

      const delayMs =
        backoffScheduleMs[Math.min(backoffIndex, backoffScheduleMs.length - 1)] ?? 1_000;
      if (!connected) {
        backoffIndex = Math.min(backoffIndex + 1, backoffScheduleMs.length - 1);
      }
      yield* Effect.sleep(Duration.millis(delayMs));
    }
  }, Effect.scoped);

  const getCachedSnapshot: RemoteDecisionInboxClient["getCachedSnapshot"] = () =>
    hasSyncedSnapshot && lastObservedAt !== null ? buildSnapshot(lastObservedAt) : null;

  return {
    load,
    getDecision,
    sideChatEnabled,
    editDecision: sendEdit,
    takeBackEdit: sendEdit,
    closeDecision,
    submitDecision,
    undoDecision,
    snoozeDecision,
    sleepForInvestigation,
    isSideChatConfigured,
    sideChatGetDecision,
    sideChatAnnotateDecision,
    sideChatWakeDecision,
    runLiveStream,
    getCachedSnapshot,
  };
}
