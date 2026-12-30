import type {
  DecisionInboxAnswerRequest,
  DecisionInboxChoice,
  DecisionInboxItem,
  DecisionInboxUrgency,
} from "@t3tools/contracts/decisionInbox";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";

// Older clients send these one-tap starters with the same stamp as a composed opening.
export const DECISION_SIDE_CHAT_STARTERS = [
  "Why is this needed?",
  "What's the tradeoff?",
  "Check the history on this",
] as const;

const LONE_SURROGATE = /[\uD800-\uDFFF]/u;

/** Null when `specifics` holds a lone surrogate, which has no UTF-8 encoding to hash. */
export function decisionSpecificsBytes(specifics: string): Uint8Array<ArrayBuffer> | null {
  if (LONE_SURROGATE.test(specifics)) return null;
  return new TextEncoder().encode(specifics.normalize("NFC"));
}

export function hashDecisionSpecifics(specifics: string): string | null {
  const bytes = decisionSpecificsBytes(specifics);
  return bytes === null ? null : bytesToHex(sha256(bytes));
}

export function decisionChoicesBytes(
  choices: ReadonlyArray<DecisionInboxChoice>,
): Uint8Array<ArrayBuffer> {
  const canonical = choices.map((choice) => ({
    key: String(choice.key ?? ""),
    options: choice.options.map((option) => ({
      id: String(option.id ?? ""),
      label: String(option.label ?? ""),
    })),
  }));
  return new TextEncoder().encode(JSON.stringify(canonical));
}

export function hashDecisionChoices(choices: ReadonlyArray<DecisionInboxChoice>): string {
  return bytesToHex(sha256(decisionChoicesBytes(choices)));
}

export type DecisionContentDigestInput = Pick<
  DecisionInboxItem,
  "title" | "choices" | "rows" | "guard"
>;

export function decisionContentBytes(item: DecisionContentDigestInput): Uint8Array<ArrayBuffer> {
  const canonical = {
    title: String(item.title ?? ""),
    choices: item.choices.map((choice) => ({
      key: String(choice.key ?? ""),
      label: String(choice.label ?? ""),
      options: choice.options.map((option) => ({
        id: String(option.id ?? ""),
        label: String(option.label ?? ""),
        outcome: String(option.outcome ?? ""),
      })),
    })),
    rows:
      item.rows === undefined
        ? null
        : {
            key: String(item.rows.key ?? ""),
            label: String(item.rows.label ?? ""),
            items: item.rows.items.map((row) => ({
              v: String(row.v ?? ""),
              label: String(row.label ?? ""),
              on: Boolean(row.on),
            })),
          },
    guard:
      item.guard === undefined
        ? null
        : {
            class: String(item.guard.class ?? ""),
            specifics: String(item.guard.specifics ?? "").normalize("NFC"),
          },
  };
  return new TextEncoder().encode(JSON.stringify(canonical));
}

export function hashDecisionContent(item: DecisionContentDigestInput): string {
  return bytesToHex(sha256(decisionContentBytes(item)));
}

/** Where a waiting item belongs, or null once it is closed. Counts and lists must agree on this. */
export function decisionInboxBucket(
  item: Pick<DecisionInboxItem, "status" | "urgency">,
): DecisionInboxUrgency | null {
  if (item.status === "open") return item.urgency;
  return item.status === "deferred" ? "later" : null;
}

function timeOr(iso: string | undefined, fallback: number): number {
  const time = iso === undefined ? Number.NaN : Date.parse(iso);
  return Number.isFinite(time) ? time : fallback;
}

/** Soonest due first, then oldest. */
export function compareWaitingDecisions(left: DecisionInboxItem, right: DecisionInboxItem): number {
  const leftDue = timeOr(left.dueBy, Number.MAX_SAFE_INTEGER);
  const rightDue = timeOr(right.dueBy, Number.MAX_SAFE_INTEGER);
  return leftDue - rightDue || timeOr(left.createdAt, 0) - timeOr(right.createdAt, 0);
}

export type DecisionAnswerSelection = Pick<DecisionInboxAnswerRequest, "values" | "rows" | "note">;

export function formatDecisionAnswerText(
  item: DecisionInboxItem,
  selection: DecisionAnswerSelection,
): string {
  const lines: string[] = [];
  const choiceParts: string[] = [];
  for (const choice of item.choices) {
    const option = choice.options.find(
      (candidate) => candidate.id === selection.values[choice.key],
    );
    if (option === undefined) continue;
    choiceParts.push(`${choice.key}=${option.id}`);
    const axis = item.choices.length > 1 ? `${choice.label}: ` : "";
    const recommended = option.id === choice.suggest ? " (your recommendation)" : "";
    lines.push(`Answer: ${axis}${option.label}${recommended}`);
  }
  const selectedRows = item.rows && selection.rows?.[item.rows.key];
  if (item.rows && selectedRows) {
    const labels = item.rows.items
      .filter((row) => selectedRows.includes(row.v))
      .map((row) => row.label);
    lines.push(`Answer: ${item.rows.label}: ${labels.length > 0 ? labels.join(", ") : "none"}`);
  }
  const note = selection.note?.trim();
  if (note)
    lines.push(`${lines.length === 0 && item.choices.length > 0 ? "Other" : "Note"}: ${note}`);
  if (lines.length === 0) lines.push("Skipped");
  const refLine = `[ref: ${[item.itemId, ...choiceParts].join(" ")}]`;
  return [`### Q1. ${item.title.replace(/\s+/gu, " ").trim()}`, ...lines, refLine].join("\n");
}
