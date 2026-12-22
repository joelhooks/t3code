import type {
  DecisionInboxAnswerRequest,
  DecisionInboxItem,
  DecisionInboxListResponse,
} from "@t3tools/contracts";
import { hashDecisionSpecifics } from "@t3tools/shared/decisionInbox";
import { describe, expect, it } from "vite-plus/test";

import {
  canAnswerDecision,
  classifyDecisionInboxFailure,
  decisionInboxAvailability,
  resolveDecisionDraft,
  signDecision,
} from "./decisionInbox.logic";

const ITEM: DecisionInboxItem = {
  itemId: "cap",
  project: "acme",
  kind: "approval",
  title: "Approve the cap",
  why: "",
  body: "",
  choices: [
    {
      key: "direction",
      label: "Choose direction",
      suggest: "approve",
      options: [
        { id: "approve", label: "Approve", outcome: "Papers go out" },
        { id: "hold", label: "Hold", outcome: "" },
      ],
    },
  ],
  refs: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  urgency: "now",
  guard: { class: "money", specifics: "  Cap: $240,000\n" },
  status: "open",
};

describe("decision draft", () => {
  it("never starts from the recommended option, and drops choices when the terms change", () => {
    const fresh = resolveDecisionDraft(ITEM, undefined);
    expect(fresh.values).toEqual({});
    expect(canAnswerDecision(ITEM, fresh)).toBe(false);

    const chosen = { ...fresh, values: { direction: "approve" }, note: "ok" };
    expect(resolveDecisionDraft(ITEM, chosen)).toBe(chosen);

    const changed = { ...ITEM, guard: { class: "money" as const, specifics: "Cap: $340,000" } };
    expect(resolveDecisionDraft(changed, chosen)).toMatchObject({ values: {}, note: "ok" });
  });

  it("signs only a selected option, against the hash of the verbatim terms", async () => {
    const sent: DecisionInboxAnswerRequest[] = [];
    const send = async (request: DecisionInboxAnswerRequest) => {
      sent.push(request);
      return "sent" as const;
    };
    const fresh = resolveDecisionDraft(ITEM, undefined);
    const held = { ...fresh, values: { direction: "hold" } };

    expect(await signDecision(ITEM, fresh, send)).toBe("unanswered");
    const unhashable = { ...ITEM, guard: { class: "money" as const, specifics: "\ud800" } };
    expect(await signDecision(unhashable, held, send)).toBe("unhashable");
    expect(sent).toEqual([]);

    expect(await signDecision(ITEM, held, send)).toBe("sent");
    expect(sent).toEqual([
      {
        itemId: "cap",
        project: "acme",
        values: { direction: "hold" },
        specificsHash: hashDecisionSpecifics("  Cap: $240,000\n"),
      },
    ]);
  });
});

describe("decisionInboxAvailability", () => {
  const response = (source: string | null): DecisionInboxListResponse => ({
    items: [],
    counts: { now: 0, today: 0, later: 0, total: 0 },
    observedAt: null,
    source,
  });

  it.each([
    ["not read yet", undefined, "unknown"],
    ["not configured", { response: response(null), failure: null }, "absent"],
    ["configured and empty", { response: response("file"), failure: null }, "available"],
    ["never loaded", { response: null, failure: "unavailable" }, "available"],
    ["an older server", { response: null, failure: "unsupported" }, "absent"],
    [
      "failing after a good read",
      { response: response("file"), failure: "unavailable" },
      "available",
    ],
  ] as const)("%s", (_name, snapshot, expected) => {
    expect(decisionInboxAvailability(snapshot)).toBe(expected);
  });
});

it.each([
  [{ reason: "decision_specifics_hash_mismatch" }, "changed"],
  [{ reason: "decision_closed" }, "closed"],
  [{ reason: "decision_inbox_unavailable" }, "unavailable"],
  [{ _tag: "RemoteEnvironmentAuthInvalidJsonError" }, "unsupported"],
  [{ _tag: "RemoteEnvironmentAuthTimeoutError" }, "unconfirmed"],
])("classifies %o as %s", (error, expected) => {
  expect(classifyDecisionInboxFailure(error)).toBe(expected);
});
