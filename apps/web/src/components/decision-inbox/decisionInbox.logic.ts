import {
  computeDecisionChoicesHash,
  computeDecisionContentDigest,
  computeDecisionSpecificsHash,
  groupDecisionInboxItems,
} from "@t3tools/client-runtime/cartridges";
import type {
  DecisionInboxAnswerRequest,
  DecisionInboxItem,
  DecisionInboxListResponse,
  DecisionInboxSettlement,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

export type DecisionInboxFailure =
  | "unsupported"
  | "unavailable"
  | "changed"
  | "unhashable"
  | "closed"
  | "invalid"
  | "denied"
  | "unconfirmed";

export interface DecisionInboxSnapshot {
  readonly response: DecisionInboxListResponse | null;
  readonly failure: DecisionInboxFailure | null;
}

export type DecisionInboxAvailability = "unknown" | "absent" | "available";

export function classifyDecisionInboxFailure(error: unknown): DecisionInboxFailure {
  const { _tag: tag, reason, status } = (error ?? {}) as Record<string, unknown>;
  // Servers without this endpoint answer 404, or 200 with the web app's HTML, which fails to decode.
  if (tag === "RemoteEnvironmentAuthInvalidJsonError") return "unsupported";
  if (tag === "RemoteEnvironmentAuthUndeclaredStatusError" && status === 404) return "unsupported";
  if (tag === "EnvironmentScopeRequiredError") return "denied";
  switch (reason) {
    case "decision_specifics_hash_mismatch":
    case "decision_specifics_hash_required":
      return "changed";
    case "decision_specifics_unhashable":
      return "unhashable";
    case "decision_closed":
    case "decision_not_found":
      return "closed";
    case "decision_answer_invalid":
      return "invalid";
    case "decision_inbox_unavailable":
      return "unavailable";
    default:
      return "unconfirmed";
  }
}

export function decisionInboxAvailability(
  snapshot: DecisionInboxSnapshot | undefined,
): DecisionInboxAvailability {
  if (snapshot === undefined) return "unknown";
  if (snapshot.response === null)
    return snapshot.failure === "unsupported" ? "absent" : "available";
  const { source, items } = snapshot.response;
  return snapshot.failure !== null || source !== null || items.length > 0 ? "available" : "absent";
}

/** What the tab counts: urgent decisions only, without lower-priority waiting items. */
export const dueDecisionCount = (response: DecisionInboxListResponse | null | undefined): number =>
  response == null ? 0 : response.counts.now;

export const decisionKey = (item: Pick<DecisionInboxItem, "itemId" | "project">): string =>
  JSON.stringify([item.project, item.itemId]);

/** Changes whenever what the user is asked to agree to does. */
const decisionTerms = (item: DecisionInboxItem): string =>
  JSON.stringify([
    item.title,
    item.stakes ?? null,
    item.guard ?? null,
    item.choices,
    item.rows ?? null,
  ]);

export interface DecisionDraft {
  readonly terms: string;
  readonly values: Readonly<Record<string, string>>;
  readonly rows: ReadonlyArray<string>;
  readonly note: string;
}

/** Selections last only while the terms they were made against do; a typed note is kept. */
export function resolveDecisionDraft(
  item: DecisionInboxItem,
  saved: DecisionDraft | undefined,
): DecisionDraft {
  const terms = decisionTerms(item);
  if (saved?.terms === terms) return saved;
  return {
    terms,
    values: {},
    rows: item.rows?.items.filter((row) => row.on).map((row) => row.v) ?? [],
    note: saved?.note ?? "",
  };
}

/** Requires every offered choice to be answered; a note alone only answers choice-free items. */
export function canAnswerDecision(item: DecisionInboxItem, draft: DecisionDraft): boolean {
  if (item.choices.length > 0) {
    return item.choices.every((choice) =>
      choice.options.some((option) => option.id === draft.values[choice.key]),
    );
  }
  if (item.rows !== undefined || item.kind === "done" || item.kind === "fyi") return true;
  return draft.note.trim().length > 0;
}

function buildDecisionAnswer(
  item: DecisionInboxItem,
  draft: DecisionDraft,
  specificsHash: string | null,
  choicesHash: string,
  contentDigest: string,
  submissionKey?: string,
): DecisionInboxAnswerRequest {
  const note = draft.note.trim();
  return {
    itemId: item.itemId,
    project: item.project,
    values: draft.values,
    ...(item.asker?.messageId ? { inReplyTo: item.asker.messageId } : {}),
    ...(item.rows ? { rows: { [item.rows.key]: draft.rows } } : {}),
    ...(note ? { note } : {}),
    ...(specificsHash === null ? {} : { specificsHash }),
    choicesHash,
    contentDigest,
    ...(submissionKey === undefined ? {} : { submissionKey }),
  };
}

/** Sends only a complete answer, bound to the hash of the very terms `item` shows. */
export async function signDecision<Result>(
  item: DecisionInboxItem,
  draft: DecisionDraft,
  send: (request: DecisionInboxAnswerRequest) => Promise<Result>,
  submissionKey?: string,
): Promise<Result | "unanswered" | "unhashable"> {
  if (!canAnswerDecision(item, draft)) return "unanswered";
  const [choicesHash, contentDigest] = await Promise.all([
    computeDecisionChoicesHash(item.choices),
    computeDecisionContentDigest(item),
  ]);
  if (item.guard === undefined) {
    return send(buildDecisionAnswer(item, draft, null, choicesHash, contentDigest, submissionKey));
  }
  const hash = await computeDecisionSpecificsHash(item.guard.specifics);
  return hash === null
    ? "unhashable"
    : send(buildDecisionAnswer(item, draft, hash, choicesHash, contentDigest, submissionKey));
}

export type DecisionSection = "urgent" | "waiting";

export interface WaitingDecisionGroup {
  readonly key: string;
  readonly name: string | null;
  readonly kind: "named" | "deferred" | "other";
  readonly items: ReadonlyArray<DecisionInboxItem>;
}

export interface DecisionInboxQueue {
  readonly urgent: ReadonlyArray<DecisionInboxItem>;
  readonly waiting: ReadonlyArray<DecisionInboxItem>;
  readonly waitingGroups: ReadonlyArray<WaitingDecisionGroup>;
}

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

  const waitingGroups: WaitingDecisionGroup[] = [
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

export interface DecisionSelection {
  readonly section: DecisionSection;
  readonly key: string | null;
  readonly index: number;
}

/**
 * Keeps the chosen item or advances within its section. Once urgent empties, returns null so the
 * view stops on "All caught up" instead of falling into Waiting.
 */
export function resolveDecisionSelection(
  queue: Pick<DecisionInboxQueue, "urgent" | "waiting">,
  chosen: DecisionSelection | null,
): (DecisionSelection & { readonly item: DecisionInboxItem }) | null {
  if (chosen === null || chosen.section === "urgent") {
    if (queue.urgent.length === 0) return null;
    const found =
      chosen === null
        ? -1
        : queue.urgent.findIndex((candidate) => decisionKey(candidate) === chosen.key);
    const neighbor = chosen === null ? 0 : Math.min(chosen.index, queue.urgent.length - 1);
    const index = found === -1 ? neighbor : found;
    const item = queue.urgent[index];
    return item === undefined ? null : { section: "urgent", key: decisionKey(item), index, item };
  }

  if (queue.waiting.length > 0) {
    const found = queue.waiting.findIndex((candidate) => decisionKey(candidate) === chosen.key);
    const neighbor = Math.min(chosen.index, queue.waiting.length - 1);
    const index = found === -1 ? neighbor : found;
    const item = queue.waiting[index];
    if (item !== undefined) {
      return { section: "waiting", key: decisionKey(item), index, item };
    }
  }

  if (queue.urgent.length > 0) {
    const item = queue.urgent[0]!;
    return { section: "urgent", key: decisionKey(item), index: 0, item };
  }
  return null;
}

const EXACT_TEXT_PATTERN = /\bexact text\b/iu;
const LONG_LEAD_CHARS = 260;

export function shouldExpandDecisionContext(item: DecisionInboxItem): boolean {
  if (item.kind === "approval") return true;
  return EXACT_TEXT_PATTERN.test(item.why) || EXACT_TEXT_PATTERN.test(item.body);
}

export function hasDecisionContextPanel(item: DecisionInboxItem): boolean {
  return (
    item.body.trim().length > 0 ||
    Boolean(item.source) ||
    item.refs.length > 0 ||
    Boolean(item.assumes?.length) ||
    item.why.trim().length > LONG_LEAD_CHARS
  );
}

export function decisionSettledLabel(
  settlement: DecisionInboxSettlement | undefined,
  resolve: MessageResolver,
): string {
  return settlement === "recorded" ? resolve(msg("Recorded")) : resolve(msg("Sent"));
}

export function decisionFailureText(
  failure: DecisionInboxFailure,
  resolve: MessageResolver,
): string {
  switch (failure) {
    case "changed":
      return resolve(
        msg("The terms changed after you opened this. Review them again before you confirm."),
      );
    case "unhashable":
      return resolve(msg("The exact terms contain invalid text, so they can't be confirmed here."));
    case "closed":
      return resolve(msg("This decision is already closed, so nothing was sent."));
    case "invalid":
      return resolve(msg("The options changed. Choose again, then confirm."));
    case "denied":
      return resolve(msg("This connection cannot answer decisions."));
    case "unsupported":
    case "unavailable":
    case "unconfirmed":
      return resolve(
        msg("The inbox didn't confirm this, so it may not be recorded. Refresh before you retry."),
      );
  }
}
