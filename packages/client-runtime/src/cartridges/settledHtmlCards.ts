import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  validActionKind,
  validOpaqueCardId,
  type HtmlRenderActionKind,
  type HtmlRenderSettledState,
} from "@t3tools/shared/htmlRender";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const MAX_PERSISTED_SETTLED_HTML_CARDS = 500;
const MAX_ATTACHMENT_ID_LENGTH = 256;
const MAX_SENT_AT_LENGTH = 64;

/**
 * Minimal non-sensitive settled index for HTML action cards safe to persist locally.
 * Never stores prompt text, draft copy, or message bodies.
 */
export interface SettledHtmlCardEntry {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly attachmentId: string;
  readonly cardId?: string;
  readonly actionId?: string;
  readonly actionKind?: HtmlRenderActionKind;
  readonly sentAt: string;
}

export type SettledHtmlCardsMap = Readonly<Record<string, SettledHtmlCardEntry>>;

export interface SettledHtmlCardLookup {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly attachmentId?: string | null | undefined;
  readonly cardId?: string | null | undefined;
}

const PersistedSettledHtmlCardEntrySchema = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  attachmentId: Schema.String,
  cardId: Schema.optionalKey(Schema.String),
  actionId: Schema.optionalKey(Schema.String),
  actionKind: Schema.optionalKey(Schema.String),
  sentAt: Schema.String,
});

const PersistedSettledHtmlCardsEnvelopeSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    entries: Schema.Array(Schema.Unknown),
  }),
);

const PersistedSettledHtmlCardsStoreSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    entries: Schema.Array(PersistedSettledHtmlCardEntrySchema),
  }),
);

const decodeEnvelope = Schema.decodeUnknownSync(PersistedSettledHtmlCardsEnvelopeSchema);
const decodeEntryOption = Schema.decodeUnknownOption(PersistedSettledHtmlCardEntrySchema);
const encodeStore = Schema.encodeSync(PersistedSettledHtmlCardsStoreSchema);

function settledHtmlCardKey(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  attachmentId: string,
): string {
  return `${environmentId}\0${threadId}\0${attachmentId}`;
}

export function settledHtmlCardSyncKey(entry: SettledHtmlCardEntry): string {
  return `${entry.environmentId}:${entry.threadId}:${entry.attachmentId}:${entry.cardId ?? ""}:${entry.actionId ?? ""}:${entry.actionKind ?? ""}:${entry.sentAt}`;
}

export function toHtmlRenderSettledState(entry: SettledHtmlCardEntry): HtmlRenderSettledState {
  return {
    ...(entry.cardId ? { cardId: entry.cardId } : {}),
    ...(entry.actionId ? { actionId: entry.actionId } : {}),
    ...(entry.actionKind ? { actionKind: entry.actionKind } : {}),
    sentAt: entry.sentAt,
  };
}

function compareSentAtNewestFirst(left: string, right: string): number {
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

function sanitizeSettledHtmlCardEntry(entry: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly attachmentId: string;
  readonly cardId?: unknown;
  readonly actionId?: unknown;
  readonly actionKind?: unknown;
  readonly sentAt: string;
}): SettledHtmlCardEntry | null {
  const attachmentId = entry.attachmentId.trim();
  const sentAt = entry.sentAt.trim();
  if (
    attachmentId.length === 0 ||
    attachmentId.length > MAX_ATTACHMENT_ID_LENGTH ||
    sentAt.length === 0 ||
    sentAt.length > MAX_SENT_AT_LENGTH
  ) {
    return null;
  }
  const cardId = validOpaqueCardId(entry.cardId);
  const actionId = validOpaqueCardId(entry.actionId);
  const actionKind = validActionKind(entry.actionKind);
  return {
    environmentId: entry.environmentId,
    threadId: entry.threadId,
    attachmentId,
    ...(cardId ? { cardId } : {}),
    ...(actionId ? { actionId } : {}),
    ...(actionKind ? { actionKind } : {}),
    sentAt,
  };
}

function entriesEqual(left: SettledHtmlCardEntry, right: SettledHtmlCardEntry): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.threadId === right.threadId &&
    left.attachmentId === right.attachmentId &&
    left.cardId === right.cardId &&
    left.actionId === right.actionId &&
    left.actionKind === right.actionKind &&
    left.sentAt === right.sentAt
  );
}

function normalizeSettledHtmlCards(
  entries: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly attachmentId: string;
    readonly cardId?: unknown;
    readonly actionId?: unknown;
    readonly actionKind?: unknown;
    readonly sentAt: string;
  }>,
): ReadonlyArray<SettledHtmlCardEntry> {
  const sanitized: SettledHtmlCardEntry[] = [];
  for (const entry of entries) {
    const clean = sanitizeSettledHtmlCardEntry(entry);
    if (clean !== null) sanitized.push(clean);
  }
  sanitized.sort((left, right) => compareSentAtNewestFirst(left.sentAt, right.sentAt));

  const seen = new Set<string>();
  const deduped: SettledHtmlCardEntry[] = [];
  for (const entry of sanitized) {
    const key = settledHtmlCardKey(entry.environmentId, entry.threadId, entry.attachmentId);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(entry);
    if (deduped.length >= MAX_PERSISTED_SETTLED_HTML_CARDS) break;
  }
  return deduped;
}

function toBoundedMap(entries: ReadonlyArray<SettledHtmlCardEntry>): SettledHtmlCardsMap {
  const next: Record<string, SettledHtmlCardEntry> = {};
  for (const entry of normalizeSettledHtmlCards(entries)) {
    next[settledHtmlCardKey(entry.environmentId, entry.threadId, entry.attachmentId)] = entry;
  }
  return next;
}

export function serializeSettledHtmlCards(entries: ReadonlyArray<SettledHtmlCardEntry>): string {
  return encodeStore({
    version: 1,
    entries: normalizeSettledHtmlCards(entries),
  });
}

export function parseSettledHtmlCards(
  raw: string | null | undefined,
): ReadonlyArray<SettledHtmlCardEntry> {
  if (!raw) return [];
  try {
    const envelope = decodeEnvelope(raw);
    const decoded: Array<typeof PersistedSettledHtmlCardEntrySchema.Type> = [];
    for (const candidate of envelope.entries) {
      const parsed = decodeEntryOption(candidate);
      if (Option.isSome(parsed)) decoded.push(parsed.value);
    }
    return normalizeSettledHtmlCards(decoded);
  } catch {
    return [];
  }
}

export function recordSettledHtmlCardInMap(
  current: SettledHtmlCardsMap,
  entry: SettledHtmlCardEntry,
): SettledHtmlCardsMap {
  const clean = sanitizeSettledHtmlCardEntry(entry);
  if (clean === null) return current;
  const key = settledHtmlCardKey(clean.environmentId, clean.threadId, clean.attachmentId);
  const existing = current[key];
  if (existing !== undefined && entriesEqual(existing, clean)) return current;
  const next: Record<string, SettledHtmlCardEntry> = { ...current, [key]: clean };
  if (Object.keys(next).length <= MAX_PERSISTED_SETTLED_HTML_CARDS) {
    return next;
  }
  return toBoundedMap(Object.values(next));
}

export function hydrateSettledHtmlCardsInMap(
  current: SettledHtmlCardsMap,
  persisted: ReadonlyArray<SettledHtmlCardEntry>,
): SettledHtmlCardsMap {
  if (persisted.length === 0) return current;
  let changed = false;
  const next: Record<string, SettledHtmlCardEntry> = { ...current };
  for (const entry of normalizeSettledHtmlCards(persisted)) {
    const key = settledHtmlCardKey(entry.environmentId, entry.threadId, entry.attachmentId);
    const existing = next[key];
    if (existing !== undefined && compareSentAtNewestFirst(existing.sentAt, entry.sentAt) <= 0) {
      continue;
    }
    next[key] = entry;
    changed = true;
  }
  if (!changed) return current;
  return Object.keys(next).length <= MAX_PERSISTED_SETTLED_HTML_CARDS
    ? next
    : toBoundedMap(Object.values(next));
}

export function findSettledHtmlCard(
  entries: SettledHtmlCardsMap,
  lookup: SettledHtmlCardLookup,
): SettledHtmlCardEntry | null {
  const attachmentId = lookup.attachmentId?.trim() ?? "";
  if (attachmentId.length > 0) {
    const direct = entries[settledHtmlCardKey(lookup.environmentId, lookup.threadId, attachmentId)];
    if (direct !== undefined) return direct;
  }
  const cardId = validOpaqueCardId(lookup.cardId);
  if (cardId === undefined) return null;
  let best: SettledHtmlCardEntry | null = null;
  for (const entry of Object.values(entries)) {
    if (
      entry.environmentId !== lookup.environmentId ||
      entry.threadId !== lookup.threadId ||
      entry.cardId !== cardId
    ) {
      continue;
    }
    if (best === null || compareSentAtNewestFirst(entry.sentAt, best.sentAt) < 0) {
      best = entry;
    }
  }
  return best;
}
