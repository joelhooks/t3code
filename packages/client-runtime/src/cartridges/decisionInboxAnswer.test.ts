import type { DecisionInboxItem, DecisionInboxListResponse } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { groupDecisionInboxItems } from "./decisionInbox.ts";
import {
  buildDecisionAnswerRequest,
  canConfirmDecision,
  classifyDecisionInboxFailure,
  decisionAfter,
  decisionDraftKey,
  decisionItemKey,
  formatDecisionDueDate,
  initialDecisionAnswerDraft,
  offersDecisionInbox,
  resolveDecisionSelection,
  toggleDecisionRow,
  withDecisionStatus,
} from "./decisionInboxAnswer.ts";

const NOW_MS = Date.parse("2026-06-01T12:00:00.000Z");

const guarded: DecisionInboxItem = {
  itemId: "item-1",
  project: "billing",
  kind: "decision",
  title: "Pay the invoice",
  why: "",
  body: "",
  choices: [
    {
      key: "direction",
      label: "Choose direction",
      suggest: "pay",
      options: [
        { id: "pay", label: "Pay", outcome: "Sends the money" },
        { id: "hold", label: "Hold", outcome: "" },
      ],
    },
  ],
  refs: [],
  createdAt: "2026-06-01T10:00:00.000Z",
  asker: { name: "Billing", messageId: "message-1" },
  urgency: "now",
  guard: { class: "money", specifics: "  Amount: $240\n" },
  status: "open",
};

const inbox = (items: ReadonlyArray<DecisionInboxItem>): DecisionInboxListResponse => ({
  items,
  counts: { now: 0, today: 0, later: 0, total: 0 },
  observedAt: null,
  source: "file",
});

describe("decision answers", () => {
  it("never treats a suggestion as the user's pick", () => {
    const draft = initialDecisionAnswerDraft(guarded);
    expect(draft.values).toEqual({});
    expect(canConfirmDecision(guarded, draft)).toBe(false);
    expect(canConfirmDecision(guarded, { ...draft, note: "Go ahead" })).toBe(false);
    expect(canConfirmDecision(guarded, { ...draft, values: { direction: "hold" } })).toBe(true);
    expect(canConfirmDecision(guarded, { ...draft, values: { direction: "gone" } })).toBe(false);
  });

  it("drops a pick once what it confirmed changes", () => {
    const changed = { ...guarded, guard: { class: "money", specifics: "Amount: $900" } } as const;
    expect(decisionDraftKey(changed)).not.toBe(decisionDraftKey(guarded));
    expect(decisionItemKey(changed)).toBe(decisionItemKey(guarded));
    expect(decisionDraftKey({ ...guarded, status: "deferred" })).toBe(decisionDraftKey(guarded));
  });

  it("sends the picks, rows, note and hash the user confirmed", () => {
    const item: DecisionInboxItem = {
      ...guarded,
      rows: {
        key: "accounts",
        label: "Accounts",
        items: [
          { v: "a", label: "A", on: true },
          { v: "b", label: "B", on: false },
        ],
      },
    };
    const toggled = toggleDecisionRow(
      toggleDecisionRow(initialDecisionAnswerDraft(item), "a"),
      "b",
    );
    expect(
      buildDecisionAnswerRequest(
        item,
        { ...toggled, values: { direction: "hold" }, note: "  Next week " },
        "abc123",
      ),
    ).toEqual({
      itemId: "item-1",
      project: "billing",
      inReplyTo: "message-1",
      values: { direction: "hold" },
      rows: { accounts: ["b"] },
      note: "Next week",
      specificsHash: "abc123",
    });
  });

  it("needs a note when there is nothing to pick", () => {
    const blocked: DecisionInboxItem = { ...guarded, kind: "blocked", choices: [] };
    const draft = initialDecisionAnswerDraft(blocked);
    expect(canConfirmDecision(blocked, draft)).toBe(false);
    expect(canConfirmDecision(blocked, { ...draft, note: "Done" })).toBe(true);
    expect(canConfirmDecision({ ...blocked, kind: "fyi" }, draft)).toBe(true);
  });
});

describe("decision inbox state", () => {
  it.each([
    [{ reason: "decision_specifics_hash_mismatch" }, "specifics-changed"],
    [{ reason: "decision_specifics_hash_required" }, "specifics-changed"],
    [{ reason: "decision_closed" }, "closed"],
    [{ reason: "decision_inbox_unavailable" }, "unavailable"],
    [{ _tag: "RemoteEnvironmentAuthTimeoutError" }, "unconfirmed"],
    [{ reason: "decision_answer_invalid" }, "rejected"],
    [undefined, "rejected"],
  ] as const)("classifies %j as %s", (error, expected) => {
    expect(classifyDecisionInboxFailure(error)).toBe(expected);
  });

  it("offers an inbox that is failing, but not one the environment never had", () => {
    const unavailable = { reason: "decision_inbox_unavailable" };
    const oldServer = { _tag: "RemoteEnvironmentAuthUndeclaredStatusError", status: 404 };
    expect(offersDecisionInbox({ response: null, error: unavailable })).toBe(true);
    expect(offersDecisionInbox({ response: inbox([]), error: null })).toBe(true);
    expect(offersDecisionInbox({ response: null, error: null })).toBe(false);
    expect(offersDecisionInbox({ response: null, error: oldServer })).toBe(false);
    expect(offersDecisionInbox({ response: { ...inbox([]), source: null }, error: null })).toBe(
      false,
    );
  });

  it("moves on once an item closes", () => {
    const second: DecisionInboxItem = {
      ...guarded,
      itemId: "item-2",
      createdAt: "2026-06-01T11:00:00.000Z",
    };
    const later: DecisionInboxItem = { ...guarded, itemId: "item-3", urgency: "later" };
    const response = inbox([guarded, second, later]);
    const picked = { bucket: "now", itemKey: decisionItemKey(second) } as const;
    const selection = resolveDecisionSelection(groupDecisionInboxItems(response.items), picked)!;
    expect(selection.item).toBe(second);
    expect(decisionAfter(selection)).toBe(guarded);

    const closed = withDecisionStatus(
      withDecisionStatus(response, second, "answered"),
      guarded,
      "answered",
    );
    const remaining = resolveDecisionSelection(groupDecisionInboxItems(closed.items), picked);
    expect(remaining).toMatchObject({ bucket: "later", index: 0, item: { itemId: "item-3" } });
  });

  it("keeps a bare due date on its own day", () => {
    expect(formatDecisionDueDate("2026-12-31", NOW_MS, "en-US")).toBe("Dec 31");
    expect(formatDecisionDueDate("before the call", NOW_MS, "en-US")).toBe("before the call");
  });
});
