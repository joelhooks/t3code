import {
  DecisionInboxAnswerRequest,
  DecisionInboxDeferRequest,
  DecisionInboxGuardClass,
  DecisionInboxItemKind,
  DecisionInboxStatus,
  DecisionInboxUrgency,
  type DecisionInboxChoice,
  type DecisionInboxGuard,
  type DecisionInboxItem,
  type DecisionInboxOption,
  type DecisionInboxRowGroup,
  type DecisionInboxRowItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export interface DecisionInboxSnapshot {
  readonly items: ReadonlyArray<DecisionInboxItem>;
  readonly observedAt: string;
  readonly source: string | null;
  /** Entries left out because they could not be shown or answered faithfully. */
  readonly rejectedCount: number;
}

const isKind = Schema.is(DecisionInboxItemKind);
const isUrgency = Schema.is(DecisionInboxUrgency);
const isStatus = Schema.is(DecisionInboxStatus);
const isGuardClass = Schema.is(DecisionInboxGuardClass);

const INLINE_MARKER_PATTERN = /\{\{([^{}]+)\}\}/g;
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
  return Option.getOrUndefined(Option.map(DateTime.make(text), DateTime.formatIso));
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
  return { class: raw.class, specifics: unwrapInlineMarkers(raw.specifics) };
}

function normalizeRefs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(
    (ref) =>
      readDisplayText(Array.isArray(ref) ? ref[0] : isRawRecord(ref) ? ref.label : ref) ?? [],
  );
}

function reportBody(raw: RawRecord): string {
  const evidence = (heading: string, value: unknown) => {
    const lines = readDisplayTextList(value);
    return lines.length === 0
      ? []
      : [`${heading}:\n${lines.map((line) => `- ${line}`).join("\n")}`];
  };
  const timeline = readDisplayText(raw.timeline);
  const drafts = Array.isArray(raw.drafts) ? raw.drafts.filter(isRawRecord) : [];
  return [
    ...(timeline === undefined ? [] : [timeline]),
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
  const kind = isKind(raw.kind) ? raw.kind : "decision";
  const supersedes = readText(raw.supersedes);
  const dueBy = readIsoTime(raw.dueBy);
  const defaultOption = readText(raw.defaultOption, raw.default);
  const stakes = readDisplayText(raw.stakes);
  const assumes = readDisplayTextList(raw.assumes);
  const source = readDisplayText(raw.source);
  const badgeLabel =
    readDisplayText(raw.badgeLabel) ??
    (group === undefined ? undefined : defaults.groupNames.get(group));
  const asker = isRawRecord(raw.asker) ? raw.asker : {};
  const askerName = readDisplayText(asker.name);
  const messageId = readText(asker.messageId);
  const reversible = isRawRecord(raw.reversible) ? raw.reversible : {};

  return {
    itemId,
    project: readDisplayText(raw.project, raw.desk) ?? defaults.project ?? group ?? "inbox",
    kind,
    title,
    why: readDisplayText(raw.why) ?? "",
    body: typeof raw.body === "string" ? unwrapInlineMarkers(raw.body) : reportBody(raw),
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
    urgency: isUrgency(raw.urgency)
      ? raw.urgency
      : kind === "done" || kind === "fyi"
        ? "later"
        : group?.toLowerCase() === "urgent"
          ? "now"
          : "today",
    ...(defaultOption === undefined ? {} : { defaultOption }),
    ...(guard === undefined ? {} : { guard }),
    ...(stakes === undefined ? {} : { stakes }),
    ...(typeof reversible.value === "boolean"
      ? { reversible: { value: reversible.value, why: readDisplayText(reversible.why) ?? "" } }
      : {}),
    ...(assumes.length === 0 ? {} : { assumes }),
    ...(source === undefined ? {} : { source }),
    ...(typeof raw.signed === "boolean" ? { signed: raw.signed } : {}),
    ...(badgeLabel === undefined ? {} : { badgeLabel }),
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

  const items = new Map<string, DecisionInboxItem>();
  for (const raw of envelope.items) {
    const item = normalizeItem(raw, {
      project: readText(envelope.project),
      observedAt,
      groupNames,
    });
    if (item !== null && !items.has(decisionItemKey(item))) items.set(decisionItemKey(item), item);
  }
  return {
    items: [...items.values()],
    observedAt,
    source: readText(envelope.source) ?? null,
    rejectedCount: envelope.items.length - items.size,
  };
}

export const DecisionInboxLogEntry = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("answer"),
    recordedAt: Schema.String,
    receiptId: Schema.String,
    payload: DecisionInboxAnswerRequest,
  }),
  Schema.Struct({
    action: Schema.Literal("defer"),
    recordedAt: Schema.String,
    receiptId: Schema.String,
    payload: DecisionInboxDeferRequest,
  }),
]);
export type DecisionInboxLogEntry = typeof DecisionInboxLogEntry.Type;

/** An answer closes its item for good; otherwise the latest deferral decides. */
export function applyDecisionInboxLog(
  items: ReadonlyArray<DecisionInboxItem>,
  entries: ReadonlyArray<DecisionInboxLogEntry>,
  nowMs: number,
): ReadonlyArray<DecisionInboxItem> {
  const latest = new Map<string, DecisionInboxLogEntry>();
  for (const entry of entries) {
    const key = decisionItemKey(entry.payload);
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
