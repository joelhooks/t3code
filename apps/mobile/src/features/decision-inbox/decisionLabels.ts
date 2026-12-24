import {
  decisionAgeWholeDays,
  type DecisionInboxFailure,
} from "@t3tools/client-runtime/cartridges";
import type { DecisionInboxGuardClass, DecisionInboxItem } from "@t3tools/contracts/decisionInbox";
import { msg, type Msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

type Label = string | Msg;

const GUARD_BADGES: Record<DecisionInboxGuardClass, Label> = {
  money: msg("Money guard"),
  signature: msg("Signature guard"),
  outward: msg("Outward guard"),
};

const IRREVERSIBLE_BADGES: Record<DecisionInboxGuardClass, Label> = {
  money: msg("Irreversible · Money guard"),
  signature: msg("Irreversible · Signature guard"),
  outward: msg("Irreversible · Outward guard"),
};

export function decisionRiskBadge(item: DecisionInboxItem): Label | null {
  // A guarded item counts as irreversible unless the asker says otherwise.
  if (item.guard)
    return (item.reversible?.value === true ? GUARD_BADGES : IRREVERSIBLE_BADGES)[item.guard.class];
  return item.reversible?.value === false ? msg("Irreversible") : null;
}

export function decisionDeskLabel(item: Pick<DecisionInboxItem, "desk" | "project">): string {
  const desk = item.desk?.trim();
  return desk && desk.length > 0 ? desk : item.project;
}

/** Whole-day age formatted as `today`, `1d`, `2w`. */
export function formatDecisionAge(
  createdAt: string,
  nowMs: number,
  resolve: MessageResolver,
): string | null {
  const days = decisionAgeWholeDays(createdAt, nowMs);
  if (days === null) return null;
  if (days < 1) return resolve(msg({ context: "item created today" })`today`);
  if (days < 14) return resolve(msg({ context: "age in days, e.g. 3d" })`${{ days }}d`);
  const weeks = Math.floor(days / 7);
  return resolve(msg({ context: "age in weeks, e.g. 2w" })`${{ weeks }}w`);
}

export const FAILURE_NOTICES: Record<DecisionInboxFailure, Label> = {
  unsupported: msg(
    "The inbox didn't confirm this, so it may not be recorded. Check before you retry.",
  ),
  denied: msg("This connection cannot submit answers."),
  "specifics-changed": msg(
    "The details changed after they were shown to you. Read them again before you confirm.",
  ),
  "specifics-unreadable": msg(
    "These details contain text that can't be verified, so they can't be confirmed here.",
  ),
  closed: msg("Answered elsewhere first."),
  unavailable: msg(
    "The inbox didn't confirm this, so it may not be recorded. Check before you retry.",
  ),
  unconfirmed: msg(
    "The inbox didn't confirm this, so it may not be recorded. Check before you retry.",
  ),
  rejected: msg(
    "The inbox didn't confirm this, so it may not be recorded. Check before you retry.",
  ),
};
