import type {
  DecisionInboxItem,
  DecisionInboxListResponse,
} from "@t3tools/contracts/decisionInbox";
import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import {
  decisionFailureText,
  decisionInboxAvailability,
  decisionSettledLabel,
  dueDecisionCount,
  hasDecisionContextPanel,
} from "./decisionInbox.logic";

const ITEM: DecisionInboxItem = {
  itemId: "cap",
  project: "acme",
  kind: "decision",
  title: "Approve the cap",
  why: "",
  body: "",
  choices: [],
  refs: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  urgency: "now",
  status: "open",
};

const makeItem = (overrides: Partial<DecisionInboxItem>): DecisionInboxItem => ({
  ...ITEM,
  ...overrides,
});

describe("dueDecisionCount", () => {
  it("counts urgent (now) items only and excludes today and later", () => {
    expect(dueDecisionCount(null)).toBe(0);
    expect(dueDecisionCount(undefined)).toBe(0);
    expect(
      dueDecisionCount({
        items: [],
        counts: { now: 3, today: 34, later: 2, total: 39 },
        observedAt: null,
        source: "file",
      }),
    ).toBe(3);
  });
});

describe("context panel and labels", () => {
  it("shows context panel whenever body, source, refs, assumes, or a long lead exist", () => {
    expect(hasDecisionContextPanel(makeItem({ why: "Short", body: "", refs: [] }))).toBe(false);
    expect(hasDecisionContextPanel(makeItem({ body: "More detail" }))).toBe(true);
    expect(hasDecisionContextPanel(makeItem({ source: "Email thread" }))).toBe(true);
    expect(hasDecisionContextPanel(makeItem({ refs: ["ref-1"] }))).toBe(true);
  });

  it("distinguishes Sent and Recorded by settlement", () => {
    expect(decisionSettledLabel("recorded", mSource)).toBe("Recorded");
    expect(decisionSettledLabel("admitted", mSource)).toBe("Sent");
    expect(decisionSettledLabel(undefined, mSource)).toBe("Sent");
  });

  it("maps shared failures to user-facing notices", () => {
    expect(decisionFailureText("specifics-changed", mSource)).toContain("terms changed");
    expect(decisionFailureText("unconfirmed", mSource)).toContain("may not be recorded");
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
