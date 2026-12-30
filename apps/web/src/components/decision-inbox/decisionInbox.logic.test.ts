import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
} from "./decisionInbox.logic";
import {
  applyDecisionInboxResponse,
  markDecisionReopened,
  useDecisionInboxStore,
} from "./decisionInboxStore";

it("keeps the live revision when the Inbox refresh arrives before the Undo response", () => {
  const environmentId = EnvironmentId.make("undo");
  const item: DecisionInboxItem = {
    itemId: "ship",
    project: "app",
    title: "Ship?",
    kind: "decision",
    urgency: "now",
    status: "open",
    createdAt: "2026-01-01T00:00:00Z",
    refs: [],
    why: "",
    body: "",
    cardRevision: 1,
    choices: [],
  };
  applyDecisionInboxResponse(environmentId, {
    items: [{ ...item, cardRevision: 2 }],
    counts: { now: 1, today: 0, later: 0, total: 1 },
    observedAt: null,
    source: "remote",
  });
  markDecisionReopened(environmentId, item);
  expect(useDecisionInboxStore.getState().byEnvironment[environmentId]).toMatchObject({
    failure: null,
    response: { items: [{ status: "open", cardRevision: 2 }] },
  });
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

describe("decision labels", () => {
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
