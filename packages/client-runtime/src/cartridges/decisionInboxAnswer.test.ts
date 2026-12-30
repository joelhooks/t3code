import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DecisionInboxItem,
  DecisionInboxListResponse,
} from "@t3tools/contracts/decisionInbox";
import {
  hashDecisionChoices,
  hashDecisionContent,
  hashDecisionSpecifics,
} from "@t3tools/shared/decisionInbox";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildDecisionAnswerRequest,
  buildDecisionInboxQueue,
  canConfirmDecision,
  classifyDecisionInboxFailure,
  decisionAfterInSection,
  decisionAgeWholeDays,
  decisionAnswerSummaryLabel,
  decisionContextKind,
  decisionDisplayText,
  decisionDraftKey,
  decisionDraftStoreKey,
  decisionUndoAtom,
  offerDecisionUndo,
  resolveInlineDecision,
  inlineDecisionStatus,
  decisionItemKey,
  findDecisionQueueItemById,
  formatDecisionDueDate,
  initialDecisionAnswerDraft,
  offersDecisionInbox,
  prepareDecisionAnswerRequest,
  resolveDecisionAnswerDraft,
  resolveDecisionQueueSelection,
  toggleDecisionRow,
  unansweredDecisionChoiceCount,
  withDecisionReopened,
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
  stakes: "Wire transfer of $240",
  status: "open",
};

const inbox = (items: ReadonlyArray<DecisionInboxItem>): DecisionInboxListResponse => ({
  items,
  counts: { now: 0, today: 0, later: 0, total: 0 },
  observedAt: null,
  source: "file",
});

describe("decision answers", () => {
  it("offers Undo once per environment and item, ignoring superseded and expired actions", () => {
    vi.useFakeTimers();
    const registry = AtomRegistry.make();
    try {
      const first = decisionDraftStoreKey(EnvironmentId.make("first"), guarded);
      const second = decisionDraftStoreKey(EnvironmentId.make("second"), guarded);
      const undo = vi.fn();
      const stale = offerDecisionUndo(registry, first, 500, undo);
      const latest = offerDecisionUndo(registry, first, 1000, undo);
      const other = offerDecisionUndo(registry, second, 1500, undo);
      stale();
      vi.advanceTimersByTime(500);
      expect(undo).not.toHaveBeenCalled();
      registry.get(decisionUndoAtom(first))?.run();
      latest();
      expect(undo).toHaveBeenCalledTimes(1);
      expect(registry.get(decisionUndoAtom(second))?.run).toBe(other);
      vi.advanceTimersByTime(1000);
      other();
      expect(undo).toHaveBeenCalledTimes(1);
    } finally {
      registry.dispose();
      vi.useRealTimers();
    }
  });

  it("requires a live exact match, distinguishes closure from removal and reopens on Undo", () => {
    const other = { ...guarded, project: "other" };
    const show = (response: DecisionInboxListResponse) =>
      resolveInlineDecision({ status: "live", response }, guarded, "local");
    const open = inbox([other, guarded]);
    expect(resolveInlineDecision({ status: "pending" }, guarded, "local").kind).toBe("pending");
    expect(
      resolveInlineDecision(
        { status: "error", error: "offline", previousResponse: open },
        guarded,
        "local",
      ).kind,
    ).toBe("unavailable");
    expect(show(inbox([other])).kind).toBe("removed");
    const closed = withDecisionStatus(open, guarded, "answered");
    expect(show(closed).kind).toBe("answered");
    expect(show(withDecisionStatus(closed, guarded, "resolved")).kind).toBe("answered");
    const restored = show(withDecisionStatus(closed, guarded, "open"));
    expect(restored).toMatchObject({
      kind: "guarded",
      specifics: guarded.guard?.specifics,
      badge: "Irreversible · Money guard",
    });
    if (restored.kind !== "guarded") throw new Error("expected guarded decision");
    expect(restored).not.toHaveProperty("selection");
    expect(findDecisionQueueItemById(buildDecisionInboxQueue(open.items), restored.key)?.item).toBe(
      guarded,
    );
  });

  it("exposes only an Inbox jump and live status outside the originating thread", () => {
    const { guard: _guard, ...item } = guarded;
    const inherited = (response: DecisionInboxListResponse) =>
      resolveInlineDecision({ status: "live", response }, item, "inherited");
    for (const [status, label] of [
      ["open", "Waiting"],
      ["deferred", "Deferred"],
      ["answered", "Answered"],
      ["resolved", "Answered"],
    ] as const) {
      const card = inherited(inbox([{ ...item, status }]));
      expect(card).toEqual({
        kind: "inherited",
        title: item.title,
        key: decisionItemKey(item),
        status,
      });
      expect(inlineDecisionStatus(status)).toBe(label);
    }
    expect(inherited(inbox([{ ...item, project: "other" }]))).toMatchObject({
      status: "removed",
      key: decisionItemKey(item),
      title: item.itemId,
    });
    expect(
      resolveInlineDecision({ status: "live", response: inbox([guarded]) }, item, "synthetic"),
    ).toEqual({
      kind: "inherited",
      title: item.title,
      key: decisionItemKey(item),
      status: "open",
    });
  });

  it("drops picks on a revision-only edit and accepts a fresh answer after Undo", async () => {
    const { guard: _guard, ...ordinary } = guarded;
    const item = { ...ordinary, cardRevision: 1 };
    const picked = {
      ...initialDecisionAnswerDraft(item),
      values: { direction: "pay" },
      note: "Check",
    };
    const edited = { ...item, cardRevision: 2, why: "New due date" };
    expect(resolveDecisionAnswerDraft(edited, picked)).toMatchObject({ values: {}, note: "Check" });

    const answered = withDecisionStatus(inbox([item]), item, "answered");
    const reopened = withDecisionReopened(answered, item);
    const current = { ...reopened.items[0]!, cardRevision: 2 };
    expect(current.status).toBe("open");
    const fresh = resolveDecisionAnswerDraft(current, picked);
    expect(canConfirmDecision(current, fresh)).toBe(false);
    const threadId = ThreadId.make("chat");
    expect(
      await prepareDecisionAnswerRequest(
        current,
        { ...fresh, values: { direction: "hold" } },
        { threadId },
      ),
    ).toMatchObject({
      ok: true,
      request: { cardRevision: 2, values: { direction: "hold" }, threadId },
    });
  });

  it("binds an ordinary inline answer to its thread and displayed terms, keeping Inbox requests unscoped", async () => {
    const { guard: _guard, ...item } = guarded;
    const draft = { ...initialDecisionAnswerDraft(item), values: { direction: "hold" } };
    const threadId = ThreadId.make("chat");
    const options = { threadId, submissionKey: "tap" };
    expect(await prepareDecisionAnswerRequest(item, draft, options)).toMatchObject({
      ok: true,
      request: {
        ...options,
        choicesHash: hashDecisionChoices(item.choices),
        contentDigest: hashDecisionContent(item),
      },
    });
    expect(await prepareDecisionAnswerRequest(item, draft)).not.toHaveProperty("request.threadId");
    expect(
      (await prepareDecisionAnswerRequest({ ...item, title: "Changed" }, draft, options)).ok,
    ).toBe(false);
    expect(
      (
        await prepareDecisionAnswerRequest(
          guarded,
          { ...draft, terms: decisionDraftKey(guarded) },
          options,
        )
      ).ok,
    ).toBe(false);
    const first = decisionDraftStoreKey(EnvironmentId.make("a"), item);
    const second = decisionDraftStoreKey(EnvironmentId.make("b"), item);
    const drafts: Record<string, typeof draft> = { [first]: draft };
    expect(resolveDecisionAnswerDraft(item, drafts[second]).values).toEqual({});
    expect(first).not.toBe(
      decisionDraftStoreKey(EnvironmentId.make("a"), { ...item, project: "other" }),
    );
  });
  it("unwraps names only for display and submits the original values and hashes", async () => {
    const item = {
      ...guarded,
      title: "Ask {{Chris}}",
      why: "{{Emil}} asked {{Chris}}",
      statusSummary: "Waiting on {{Chris}}",
      facts: [{ k: "{{Emil}}", v: "{{Chris}}" }],
      guard: { class: "outward", specifics: "  Hi {{Chris}},\n" },
      choices: [
        {
          key: "recipient",
          label: "Send to",
          suggest: "{{Chris}}",
          options: [{ id: "{{Chris}}", label: "Send to {{Chris}}", outcome: "" }],
        },
      ],
    } as const;
    const draft = {
      ...initialDecisionAnswerDraft(item),
      values: { recipient: "{{Chris}}" },
      note: "For {{Emil}}",
    };
    const original = structuredClone(item);
    const before = await prepareDecisionAnswerRequest(item, draft);
    expect(
      [item.title, item.why, item.statusSummary, item.facts[0].k, item.facts[0].v].map(
        decisionDisplayText,
      ),
    ).toEqual(["Ask Chris", "Emil asked Chris", "Waiting on Chris", "Emil", "Chris"]);
    expect(item).toEqual(original);
    const after = await prepareDecisionAnswerRequest(item, draft);
    expect(after).toEqual(before);
    expect(after).toMatchObject({
      ok: true,
      request: {
        values: { recipient: "{{Chris}}" },
        note: "For {{Emil}}",
        specificsHash: hashDecisionSpecifics("  Hi {{Chris}},\n"),
        choicesHash: hashDecisionChoices(original.choices),
        contentDigest: hashDecisionContent(original),
      },
    });
  });

  it("calls out body-only terms and drops the pick when those terms change", () => {
    const { guard: _guard, stakes: _stakes, ...plain } = guarded;
    const approval = { ...plain, kind: "approval", body: "Send the invoice" } as const;
    expect(decisionContextKind(approval)).toBe("exact-text");
    expect(decisionContextKind({ ...approval, body: "  " })).toBeNull();
    expect(decisionContextKind({ ...guarded, kind: "approval", body: "Exact text" })).toBe(
      "context",
    );
    for (const field of ["title", "why", "body"]) {
      expect(decisionContextKind({ ...plain, body: "Draft", [field]: "Review Exact Text" })).toBe(
        "exact-text",
      );
    }
    expect(decisionContextKind({ ...plain, why: "Long lead ".repeat(100) })).toBeNull();
    for (const context of [
      { body: "Details" },
      { source: "Email" },
      { refs: ["ref"] },
      { assumes: ["Available"] },
      { statusSummary: "Pending" },
      { facts: [{ k: "Amount", v: "5" }] },
      { notes: [{ at: guarded.createdAt, author: "coordinator", body: "Update" }] },
      { stakes: "Payment" },
    ] as const) {
      expect(decisionContextKind({ ...plain, ...context })).toBe("context");
    }
    const picked = { ...initialDecisionAnswerDraft(approval), values: { direction: "pay" } };
    expect(
      resolveDecisionAnswerDraft({ ...approval, body: "Send a revised invoice" }, picked).values,
    ).toEqual({});
  });

  it("never treats a suggestion as the user's pick", () => {
    const draft = initialDecisionAnswerDraft(guarded);
    expect(draft.values).toEqual({});
    expect(canConfirmDecision(guarded, draft)).toBe(false);
    expect(canConfirmDecision(guarded, { ...draft, note: "Go ahead" })).toBe(false);
    expect(canConfirmDecision(guarded, { ...draft, values: { direction: "hold" } })).toBe(true);
    expect(canConfirmDecision(guarded, { ...draft, values: { direction: "gone" } })).toBe(false);
  });

  it("drops picks when title, specifics, or stakes change while keeping the typed note", () => {
    const fresh = resolveDecisionAnswerDraft(guarded, undefined);
    const chosen = { ...fresh, values: { direction: "pay" }, note: "Only if net 30" };
    expect(resolveDecisionAnswerDraft(guarded, chosen)).toBe(chosen);

    const changedSpecifics = {
      ...guarded,
      guard: { class: "money", specifics: "Amount: $900" },
    } as const;
    const renamed = { ...guarded, title: "Pay the revised invoice" } as const;
    const changedStakes = { ...guarded, stakes: "Wire transfer of $900" } as const;

    expect(decisionDraftKey(changedSpecifics)).not.toBe(decisionDraftKey(guarded));
    expect(decisionDraftKey(renamed)).not.toBe(decisionDraftKey(guarded));
    expect(decisionDraftKey(changedStakes)).not.toBe(decisionDraftKey(guarded));
    expect(decisionItemKey(changedSpecifics)).toBe(decisionItemKey(guarded));
    expect(decisionItemKey(renamed)).toBe(decisionItemKey(guarded));
    expect(decisionItemKey(changedStakes)).toBe(decisionItemKey(guarded));
    expect(decisionDraftKey({ ...guarded, status: "deferred" })).toBe(decisionDraftKey(guarded));

    expect(resolveDecisionAnswerDraft(changedSpecifics, chosen)).toEqual({
      terms: decisionDraftKey(changedSpecifics),
      values: {},
      rows: [],
      note: "Only if net 30",
    });
    expect(resolveDecisionAnswerDraft(changedStakes, chosen)).toEqual({
      terms: decisionDraftKey(changedStakes),
      values: {},
      rows: [],
      note: "Only if net 30",
    });
  });

  it("sends the picks, rows, note and hash the user confirmed", () => {
    const item: DecisionInboxItem = {
      ...guarded,
      cardRevision: 7,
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
        "choices456",
        { contentDigest: "digest789", submissionKey: "sub-1" },
      ),
    ).toEqual({
      itemId: "item-1",
      project: "billing",
      inReplyTo: "message-1",
      values: { direction: "hold" },
      rows: { accounts: ["b"] },
      note: "Next week",
      specificsHash: "abc123",
      choicesHash: "choices456",
      contentDigest: "digest789",
      cardRevision: 7,
      submissionKey: "sub-1",
    });
  });

  it("prepares hashed requests only for valid answers and rejects unhashable specifics", async () => {
    const fresh = initialDecisionAnswerDraft(guarded);
    const held = { ...fresh, values: { direction: "hold" } };

    expect(await prepareDecisionAnswerRequest(guarded, fresh)).toEqual({
      ok: false,
      reason: "unanswered",
    });

    const unhashable = { ...guarded, guard: { class: "money" as const, specifics: "\ud800" } };
    expect(await prepareDecisionAnswerRequest(unhashable, held)).toEqual({
      ok: false,
      reason: "specifics-unreadable",
    });

    expect(
      await prepareDecisionAnswerRequest({ ...guarded, cardRevision: 3 }, held, {
        submissionKey: "sub-1",
      }),
    ).toEqual({
      ok: true,
      request: {
        itemId: "item-1",
        project: "billing",
        inReplyTo: "message-1",
        values: { direction: "hold" },
        specificsHash: hashDecisionSpecifics("  Amount: $240\n"),
        choicesHash: hashDecisionChoices(guarded.choices),
        contentDigest: hashDecisionContent(guarded),
        cardRevision: 3,
        submissionKey: "sub-1",
      },
    });

    const { guard: _guard, ...unguarded } = guarded;
    expect(await prepareDecisionAnswerRequest(unguarded, held, { submissionKey: "sub-2" })).toEqual(
      {
        ok: true,
        request: {
          itemId: "item-1",
          project: "billing",
          inReplyTo: "message-1",
          values: { direction: "hold" },
          choicesHash: hashDecisionChoices(unguarded.choices),
          contentDigest: hashDecisionContent(unguarded),
          submissionKey: "sub-2",
        },
      },
    );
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
    [{ reason: "decision_specifics_unhashable" }, "specifics-unreadable"],
    [{ reason: "decision_closed" }, "closed"],
    [{ reason: "decision_not_found" }, "closed"],
    [{ reason: "decision_undo_too_late" }, "closed"],
    [{ reason: "decision_undo_unsupported" }, "unsupported"],
    [{ reason: "decision_inbox_unavailable" }, "unavailable"],
    [{ reason: "decision_inbox_not_configured" }, "unavailable"],
    [{ _tag: "RemoteEnvironmentAuthInvalidJsonError" }, "unsupported"],
    [{ _tag: "RemoteEnvironmentAuthUndeclaredStatusError", status: 404 }, "unsupported"],
    [{ _tag: "EnvironmentScopeRequiredError" }, "denied"],
    [{ _tag: "RemoteEnvironmentAuthTimeoutError" }, "unconfirmed"],
    [{ reason: "decision_answer_invalid" }, "rejected"],
    [undefined, "unconfirmed"],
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

  it("updates status and recalculates open counts", () => {
    const second: DecisionInboxItem = { ...guarded, itemId: "item-2", urgency: "today" };
    const response = inbox([guarded, second]);
    const answered = withDecisionStatus(response, guarded, "answered");
    expect(answered.counts).toEqual({ now: 0, today: 1, later: 0, total: 1 });
    const deferred = withDecisionStatus(response, guarded, "deferred");
    expect(deferred.counts).toEqual({ now: 0, today: 1, later: 1, total: 2 });
  });

  it("keeps a bare due date on its own day", () => {
    expect(formatDecisionDueDate("2026-12-31", NOW_MS, "en-US")).toBe("Dec 31");
    expect(formatDecisionDueDate("before the call", NOW_MS, "en-US")).toBe("before the call");
  });

  it("isolates deferred items in Waiting and never auto-jumps from empty Urgent into Waiting", () => {
    const secondUrgent: DecisionInboxItem = {
      ...guarded,
      itemId: "item-2",
      createdAt: "2026-06-01T11:00:00.000Z",
    };
    const waitingOps: DecisionInboxItem = {
      ...guarded,
      itemId: "wait-1",
      urgency: "today",
      group: { key: "ops", name: "Operations" },
    };
    const waitingUngrouped: DecisionInboxItem = {
      ...guarded,
      itemId: "wait-other",
      urgency: "today",
    };
    const deferredItem: DecisionInboxItem = {
      ...guarded,
      itemId: "wait-deferred",
      urgency: "now",
      status: "deferred",
      group: { key: "ops", name: "Operations" },
    };

    const queue = buildDecisionInboxQueue([
      guarded,
      secondUrgent,
      waitingOps,
      waitingUngrouped,
      deferredItem,
    ]);
    expect(queue.urgent.map((item) => item.itemId)).toEqual(["item-1", "item-2"]);
    expect(queue.waiting.map((item) => item.itemId)).toEqual([
      "wait-1",
      "wait-other",
      "wait-deferred",
    ]);
    expect(queue.waitingGroups).toEqual([
      { key: "ops", name: "Operations", kind: "named", items: [waitingOps] },
      { key: "__other__", name: null, kind: "other", items: [waitingUngrouped] },
      { key: "__deferred__", name: null, kind: "deferred", items: [deferredItem] },
    ]);

    // Folded queue starts with no item selected until tapped.
    expect(resolveDecisionQueueSelection(queue, null)).toBeNull();
    // Split / web view opens the first urgent item.
    const splitFirst = resolveDecisionQueueSelection(queue, null, { fallbackToFirstUrgent: true })!;
    expect(splitFirst).toMatchObject({ section: "urgent", index: 0, item: { itemId: "item-1" } });
    expect(decisionAfterInSection(splitFirst)?.itemId).toBe("item-2");

    // Section-scoped selection advances to the neighbor in urgent when the current item leaves.
    const afterFirst = buildDecisionInboxQueue([secondUrgent, waitingOps]);
    const second = resolveDecisionQueueSelection(afterFirst, splitFirst, {
      fallbackToFirstUrgent: true,
    })!;
    expect(second).toMatchObject({ section: "urgent", index: 0, item: { itemId: "item-2" } });
    expect(decisionAfterInSection(second)).toBeNull();

    // Once urgent is empty, both string and section-scoped resolution return null ("All caught up").
    const emptyUrgentQueue = buildDecisionInboxQueue([waitingOps, deferredItem]);
    expect(
      resolveDecisionQueueSelection(emptyUrgentQueue, second, { fallbackToFirstUrgent: true }),
    ).toBeNull();
    expect(
      resolveDecisionQueueSelection(emptyUrgentQueue, null, { fallbackToFirstUrgent: true }),
    ).toBeNull();

    // Tapping a waiting item selects it and advances within waiting.
    const waitingSelection = resolveDecisionQueueSelection(
      emptyUrgentQueue,
      decisionItemKey(waitingOps),
    )!;
    expect(waitingSelection).toMatchObject({ section: "waiting", index: 0 });
    expect(decisionAfterInSection(waitingSelection)?.itemId).toBe("wait-deferred");

    const nextWaiting = resolveDecisionQueueSelection(
      buildDecisionInboxQueue([deferredItem]),
      { section: "waiting", key: decisionItemKey(waitingOps), index: 0 },
      { fallbackToFirstUrgent: true },
    )!;
    expect(nextWaiting).toMatchObject({
      section: "waiting",
      index: 0,
      item: { itemId: "wait-deferred" },
    });
  });

  it("counts unanswered choices and computes whole-day age", () => {
    const multi: DecisionInboxItem = {
      ...guarded,
      choices: [
        {
          ...guarded.choices[0]!,
          key: "choice",
          label: "",
        },
        {
          key: "timing",
          label: "Timing",
          suggest: "",
          options: [{ id: "now", label: "Now", outcome: "" }],
        },
      ],
    };
    const draft = initialDecisionAnswerDraft(multi);
    expect(unansweredDecisionChoiceCount(multi, draft)).toBe(2);
    expect(canConfirmDecision(multi, draft)).toBe(false);
    expect(unansweredDecisionChoiceCount(multi, { ...draft, values: { choice: "pay" } })).toBe(1);
    expect(canConfirmDecision(multi, { ...draft, values: { choice: "pay" } })).toBe(false);
    expect(
      unansweredDecisionChoiceCount(multi, {
        ...draft,
        values: { choice: "pay", timing: "now" },
      }),
    ).toBe(0);
    expect(canConfirmDecision(multi, { ...draft, values: { choice: "pay", timing: "now" } })).toBe(
      true,
    );
    expect(decisionAnswerSummaryLabel(multi, { ...draft, values: { choice: "pay" } })).toBe("Pay");

    expect(decisionAgeWholeDays("2026-06-01T10:00:00.000Z", NOW_MS)).toBe(0);
    expect(decisionAgeWholeDays("2026-05-30T10:00:00.000Z", NOW_MS)).toBe(2);
    expect(decisionAgeWholeDays("2026-05-15T10:00:00.000Z", NOW_MS)).toBe(17);
    expect(decisionAgeWholeDays("not-a-date", NOW_MS)).toBeNull();
  });

  it("finds queued items by exact decisionItemKey or bare itemId across urgent and waiting sections", () => {
    const urgentItem: DecisionInboxItem = { ...guarded, itemId: "dec-urgent", project: "alpha" };
    const waitingItem: DecisionInboxItem = {
      ...guarded,
      itemId: "dec-waiting",
      project: "beta",
      urgency: "later",
    };
    const queue = buildDecisionInboxQueue([urgentItem, waitingItem]);

    expect(findDecisionQueueItemById(queue, decisionItemKey(urgentItem))?.item.itemId).toBe(
      "dec-urgent",
    );
    expect(findDecisionQueueItemById(queue, "dec-urgent")?.section).toBe("urgent");
    expect(findDecisionQueueItemById(queue, "dec-waiting")?.section).toBe("waiting");
    expect(findDecisionQueueItemById(queue, "missing")).toBeNull();
  });

  it("classifies 403 EnvironmentHttpForbiddenError as denied and keeps reversible guarded badges accurate", () => {
    expect(classifyDecisionInboxFailure({ _tag: "EnvironmentHttpForbiddenError" })).toBe("denied");
    const reversibleGuarded: DecisionInboxItem = {
      ...guarded,
      reversible: { value: true, why: "Can be refunded." },
    };
    const resolved = resolveInlineDecision(
      { status: "live", response: inbox([reversibleGuarded]) },
      reversibleGuarded,
      "local",
    );
    expect(resolved).toMatchObject({ kind: "guarded", badge: "Money guard" });
  });
});
