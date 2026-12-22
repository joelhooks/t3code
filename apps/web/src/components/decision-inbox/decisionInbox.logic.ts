import { computeDecisionSpecificsHash } from "@t3tools/client-runtime/cartridges";
import type {
  DecisionInboxAnswerRequest,
  DecisionInboxItem,
  DecisionInboxListResponse,
  DecisionInboxUrgency,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

export const DECISION_URGENCIES = ["now", "today", "later"] as const;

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

/** What the tab counts: decisions that are due, without the ones that can wait. */
export const dueDecisionCount = (response: DecisionInboxListResponse | null | undefined): number =>
  response == null ? 0 : response.counts.now + response.counts.today;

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

export function canAnswerDecision(item: DecisionInboxItem, draft: DecisionDraft): boolean {
  if (draft.note.trim().length > 0) return true;
  return item.choices.every((choice) =>
    choice.options.some((option) => option.id === draft.values[choice.key]),
  );
}

function buildDecisionAnswer(
  item: DecisionInboxItem,
  draft: DecisionDraft,
  specificsHash: string | null,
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
  };
}

/** Sends only a complete answer, bound to the hash of the very terms `item` shows. */
export async function signDecision<Result>(
  item: DecisionInboxItem,
  draft: DecisionDraft,
  send: (request: DecisionInboxAnswerRequest) => Promise<Result>,
): Promise<Result | "unanswered" | "unhashable"> {
  if (!canAnswerDecision(item, draft)) return "unanswered";
  if (item.guard === undefined) return send(buildDecisionAnswer(item, draft, null));
  const hash = await computeDecisionSpecificsHash(item.guard.specifics);
  return hash === null ? "unhashable" : send(buildDecisionAnswer(item, draft, hash));
}

type DecisionGroups = Record<DecisionInboxUrgency, ReadonlyArray<DecisionInboxItem>>;

export interface DecisionSelection {
  readonly urgency: DecisionInboxUrgency;
  readonly key: string | null;
  readonly index: number;
}

/** Keeps the chosen item, else its neighbor in the same tab, else the most urgent tab with work. */
export function resolveDecisionSelection(
  groups: DecisionGroups,
  chosen: DecisionSelection | null,
): (DecisionSelection & { readonly item: DecisionInboxItem }) | null {
  const urgency =
    chosen !== null && groups[chosen.urgency].length > 0
      ? chosen.urgency
      : DECISION_URGENCIES.find((candidate) => groups[candidate].length > 0);
  if (urgency === undefined) return null;
  const items = groups[urgency];
  const found =
    chosen === null ? -1 : items.findIndex((candidate) => decisionKey(candidate) === chosen.key);
  const neighbor = chosen?.urgency === urgency ? Math.min(chosen.index, items.length - 1) : 0;
  const index = found === -1 ? neighbor : found;
  const item = items[index];
  return item === undefined ? null : { urgency, key: decisionKey(item), index, item };
}

export function decisionFailureText(
  failure: DecisionInboxFailure,
  resolve: MessageResolver,
): string {
  switch (failure) {
    case "changed":
      return resolve(
        msg("The terms changed after you opened this. Review them again before you sign."),
      );
    case "unhashable":
      return resolve(msg("The exact terms contain invalid text, so they can't be signed here."));
    case "closed":
      return resolve(msg("This decision is already closed, so nothing was sent."));
    case "invalid":
      return resolve(msg("The options changed. Choose again, then sign."));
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
