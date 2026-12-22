import type {
  DecisionInboxAnswerRequest,
  DecisionInboxItem,
  DecisionInboxListResponse,
} from "@t3tools/contracts";
import {
  hashDecisionChoices,
  hashDecisionContent,
  hashDecisionSpecifics,
} from "@t3tools/shared/decisionInbox";
import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import {
  buildDecisionInboxQueue,
  canAnswerDecision,
  classifyDecisionInboxFailure,
  decisionInboxAvailability,
  decisionKey,
  decisionSettledLabel,
  dueDecisionCount,
  hasDecisionContextPanel,
  resolveDecisionDraft,
  resolveDecisionSelection,
  shouldExpandDecisionContext,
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

const { guard: _guard, ...UNGUARDED_ITEM } = ITEM;

const makeItem = (overrides: Partial<DecisionInboxItem>): DecisionInboxItem => ({
  ...UNGUARDED_ITEM,
  kind: "decision",
  ...overrides,
});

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

  it("requires choices to be answered and does not let a note alone enable confirm", () => {
    const fresh = resolveDecisionDraft(ITEM, undefined);
    expect(canAnswerDecision(ITEM, { ...fresh, note: "Looks fine" })).toBe(false);

    const answered = { ...fresh, values: { direction: "approve" }, note: "Looks fine" };
    expect(canAnswerDecision(ITEM, answered)).toBe(true);

    const choiceFree = makeItem({ itemId: "free", choices: [] });
    const freeDraft = resolveDecisionDraft(choiceFree, undefined);
    expect(canAnswerDecision(choiceFree, freeDraft)).toBe(false);
    expect(canAnswerDecision(choiceFree, { ...freeDraft, note: "Go ahead" })).toBe(true);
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

    expect(await signDecision(ITEM, held, send, "sub-1")).toBe("sent");
    expect(await signDecision(UNGUARDED_ITEM, held, send, "sub-2")).toBe("sent");
    expect(sent).toEqual([
      {
        itemId: "cap",
        project: "acme",
        values: { direction: "hold" },
        specificsHash: hashDecisionSpecifics("  Cap: $240,000\n"),
        choicesHash: hashDecisionChoices(ITEM.choices),
        contentDigest: hashDecisionContent(ITEM),
        submissionKey: "sub-1",
      },
      {
        itemId: "cap",
        project: "acme",
        values: { direction: "hold" },
        choicesHash: hashDecisionChoices(UNGUARDED_ITEM.choices),
        contentDigest: hashDecisionContent(UNGUARDED_ITEM),
        submissionKey: "sub-2",
      },
    ]);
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

describe("queue and selection", () => {
  const urgentA = makeItem({ itemId: "u1", urgency: "now", title: "Urgent A" });
  const urgentB = makeItem({ itemId: "u2", urgency: "now", title: "Urgent B" });
  const waitingOps = makeItem({
    itemId: "w1",
    urgency: "today",
    group: { key: "ops", name: "Operations" },
    title: "Waiting ops",
  });
  const waitingSmall = makeItem({
    itemId: "w2",
    urgency: "today",
    group: { key: "small", name: "Small replies" },
    title: "Waiting small",
  });
  const deferredUrgent = makeItem({
    itemId: "d1",
    urgency: "now",
    status: "deferred",
    group: { key: "urgent", name: "Before deadline" },
    title: "Deferred urgent",
  });

  it("groups waiting items under group names and isolates deferred items", () => {
    const queue = buildDecisionInboxQueue([urgentA, waitingOps, waitingSmall, deferredUrgent]);
    expect(queue.urgent.map((item) => item.itemId)).toEqual(["u1"]);
    expect(queue.waiting.map((item) => item.itemId)).toEqual(["w1", "w2", "d1"]);
    expect(queue.waitingGroups).toEqual([
      { key: "ops", name: "Operations", kind: "named", items: [waitingOps] },
      { key: "small", name: "Small replies", kind: "named", items: [waitingSmall] },
      { key: "__deferred__", name: null, kind: "deferred", items: [deferredUrgent] },
    ]);
  });

  it("stops on null (All caught up) once urgent empties instead of falling into Waiting", () => {
    const initial = buildDecisionInboxQueue([urgentA, urgentB, waitingOps]);
    const first = resolveDecisionSelection(initial, null);
    expect(first?.section).toBe("urgent");
    expect(first?.item.itemId).toBe("u1");

    // Answering u1 advances to u2 inside urgent.
    const afterFirst = buildDecisionInboxQueue([urgentB, waitingOps]);
    const second = resolveDecisionSelection(afterFirst, first);
    expect(second?.section).toBe("urgent");
    expect(second?.item.itemId).toBe("u2");

    // Answering or deferring the last urgent item stops on All caught up instead of opening w1.
    const noUrgent = buildDecisionInboxQueue([waitingOps]);
    expect(resolveDecisionSelection(noUrgent, second)).toBeNull();
    expect(resolveDecisionSelection(noUrgent, null)).toBeNull();

    // Explicitly opening a waiting item selects it and advances within waiting.
    const chosenWaiting = resolveDecisionSelection(
      buildDecisionInboxQueue([waitingOps, waitingSmall]),
      { section: "waiting", key: decisionKey(waitingOps), index: 0 },
    );
    expect(chosenWaiting?.section).toBe("waiting");
    expect(chosenWaiting?.item.itemId).toBe("w1");

    const nextWaiting = resolveDecisionSelection(
      buildDecisionInboxQueue([waitingSmall]),
      chosenWaiting,
    );
    expect(nextWaiting?.section).toBe("waiting");
    expect(nextWaiting?.item.itemId).toBe("w2");
  });
});

describe("context auto-expand and settlement labels", () => {
  it("auto-expands Full context for approvals or items mentioning exact text", () => {
    expect(
      shouldExpandDecisionContext(makeItem({ kind: "approval", why: "Short", body: "" })),
    ).toBe(true);
    expect(
      shouldExpandDecisionContext(
        makeItem({ kind: "decision", why: "Review the exact text before sending.", body: "" }),
      ),
    ).toBe(true);
    expect(
      shouldExpandDecisionContext(
        makeItem({ kind: "decision", why: "Short lead", body: "Includes Exact Text below." }),
      ),
    ).toBe(true);
    expect(
      shouldExpandDecisionContext(
        makeItem({ kind: "decision", why: "Short lead", body: "Regular background details." }),
      ),
    ).toBe(false);
  });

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
