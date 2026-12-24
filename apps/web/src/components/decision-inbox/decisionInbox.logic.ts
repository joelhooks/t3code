import type { DecisionInboxFailure } from "@t3tools/client-runtime/cartridges";
import type {
  DecisionInboxItem,
  DecisionInboxListResponse,
  DecisionInboxSettlement,
} from "@t3tools/contracts/decisionInbox";
import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

export interface DecisionInboxSnapshot {
  readonly response: DecisionInboxListResponse | null;
  readonly failure: DecisionInboxFailure | null;
}

export type DecisionInboxAvailability = "unknown" | "absent" | "available";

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

const LONG_LEAD_CHARS = 260;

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
    case "specifics-changed":
      return resolve(
        msg("The terms changed after you opened this. Review them again before you confirm."),
      );
    case "specifics-unreadable":
      return resolve(msg("The exact terms contain invalid text, so they can't be confirmed here."));
    case "closed":
      return resolve(msg("This decision is already closed, so nothing was sent."));
    case "rejected":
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
