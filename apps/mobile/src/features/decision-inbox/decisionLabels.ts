import type { DecisionInboxFailure } from "@t3tools/client-runtime/cartridges";
import type {
  DecisionInboxGuardClass,
  DecisionInboxItem,
  DecisionInboxItemKind,
  DecisionInboxUrgency,
} from "@t3tools/contracts";
import { msg, type Msg } from "gt-react-native";

type Label = string | Msg;

export const DECISION_BUCKETS = ["now", "today", "later"] as const;

export const BUCKET_LABELS: Record<DecisionInboxUrgency, Label> = {
  now: msg({ context: "decision urgency" })`Now`,
  today: msg({ context: "decision urgency" })`Today`,
  later: msg({ context: "decision urgency" })`Later`,
};

const KIND_LABELS: Record<DecisionInboxItemKind, Label> = {
  decision: msg({ context: "inbox item kind" })`Decision`,
  approval: msg({ context: "inbox item kind" })`Approval`,
  blocked: msg({ context: "inbox item kind" })`Blocked`,
  done: msg({ context: "inbox item kind" })`Done`,
  fyi: msg({ context: "inbox item kind" })`FYI`,
};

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

export function decisionBadge(item: DecisionInboxItem): Label {
  if (item.badgeLabel) return item.badgeLabel;
  return item.guard ? GUARD_BADGES[item.guard.class] : KIND_LABELS[item.kind];
}

export function decisionRiskBadge(item: DecisionInboxItem): Label | null {
  // A guarded item counts as irreversible unless the asker says otherwise.
  if (item.guard)
    return (item.reversible?.value === true ? GUARD_BADGES : IRREVERSIBLE_BADGES)[item.guard.class];
  return item.reversible?.value === false ? msg("Irreversible") : null;
}

export const FAILURE_NOTICES: Record<DecisionInboxFailure, Label> = {
  "specifics-changed": msg(
    "The details changed after they were shown to you. Read them again before you confirm.",
  ),
  "specifics-unreadable": msg(
    "These details contain text that can't be verified, so they can't be confirmed here.",
  ),
  closed: msg("That item was already answered."),
  unavailable: msg("The inbox is unavailable. Check the item before you try again."),
  unconfirmed: msg("Couldn't confirm that this was saved. Check the item before you try again."),
  rejected: msg("The inbox didn't accept this."),
};
