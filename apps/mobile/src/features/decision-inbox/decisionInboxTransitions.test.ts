import {
  buildDecisionInboxQueue,
  canConfirmDecision,
  inlineDecisionStatus,
  withDecisionStatus,
  decisionContextKind,
  decisionItemKey,
  decisionDraftStoreKey,
  findDecisionQueueItemById,
  resolveInlineDecision,
  initialDecisionAnswerDraft,
  prepareDecisionAnswerRequest,
  resolveDecisionAction,
  resolveDecisionAnswerDraft,
  resolveDecisionQueueSelection,
} from "@t3tools/client-runtime/cartridges";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DecisionInboxItem } from "@t3tools/contracts/decisionInbox";
import { describe, expect, it } from "vite-plus/test";

import {
  INITIAL_DECISION_TRANSITION,
  applyDecisionNavigationTransition,
  clearPinnedSelectionIfMatches,
  pinAcceptedTransition,
  preparePendingTransition,
  resolveActiveDecisionSelection,
  resolveFoldedDetailDismissStyle,
  shouldAnimateDecisionCardEnter,
} from "./decisionInboxTransitions";

const environmentId = EnvironmentId.make("phone");

function makeItem(itemId: string, overrides: Partial<DecisionInboxItem> = {}): DecisionInboxItem {
  return {
    project: "demo",
    itemId,
    kind: "decision",
    title: `Decision ${itemId}`,
    why: "Needs review",
    body: "",
    urgency: "now",
    status: "open",
    createdAt: "2026-12-23T00:00:00Z",
    choices: [],
    refs: [],
    ...overrides,
  };
}

describe("decisionInboxTransitions", () => {
  it("keeps Later in chat on the same Inbox item and accepts a pick after deferral", () => {
    const threadId = ThreadId.make("chat");
    const item = makeItem("release", {
      choices: [
        {
          key: "ship",
          label: "Release?",
          suggest: "",
          options: [{ id: "go", label: "Ship now", outcome: "" }],
        },
      ],
    });
    const other = makeItem("next");
    const openItemKey = decisionItemKey(item);
    const defer = resolveDecisionAction(item, "defer", threadId);
    expect(defer).toEqual({
      action: "defer",
      advance: false,
      input: { project: item.project, itemId: item.itemId },
    });
    expect(resolveDecisionAction(item, "defer")?.advance).toBe(true);
    const response = withDecisionStatus(
      {
        items: [item, other],
        source: "file",
        observedAt: null,
        counts: { now: 2, today: 0, later: 0, total: 2 },
      },
      item,
      "deferred",
    );
    const selected = resolveActiveDecisionSelection({
      environmentId,
      openItemKey,
      queue: buildDecisionInboxQueue(response.items),
      split: true,
      submissions: {},
      pinnedSelection: null,
    });
    expect(selected?.key).toBe(openItemKey);
    const inline = resolveInlineDecision({ status: "live", response }, item, "local");
    if (inline.kind !== "ordinary") throw new Error("expected an answerable decision");
    const deferred = inline.selection.item;
    expect(inlineDecisionStatus(deferred.status)).toBe("Deferred");
    expect(resolveDecisionAction(deferred, "defer", threadId)).toBeNull();
    const draft = initialDecisionAnswerDraft(deferred);
    expect(canConfirmDecision(deferred, draft)).toBe(false);
    expect(canConfirmDecision(deferred, { ...draft, values: { ship: "go" } })).toBe(true);
    expect(resolveDecisionAction(deferred, "answer", threadId)).toEqual({
      action: "answer",
      advance: false,
    });
  });

  it("releases the accepted phone card on Undo and submits a new pick at the live revision", async () => {
    const item = makeItem("release", {
      cardRevision: 3,
      choices: [
        {
          key: "ship",
          label: "Release?",
          suggest: "",
          options: [
            { id: "go", label: "Ship now", outcome: "" },
            { id: "wait", label: "Wait", outcome: "" },
          ],
        },
      ],
    });
    const key = decisionItemKey(item);
    const accepted = pinAcceptedTransition(
      environmentId,
      resolveDecisionQueueSelection(buildDecisionInboxQueue([item]), key)!,
    );
    const restored = clearPinnedSelectionIfMatches(accepted, key);
    const selection = resolveActiveDecisionSelection({
      environmentId,
      openItemKey: key,
      queue: buildDecisionInboxQueue([{ ...item, cardRevision: 4 }]),
      split: false,
      submissions: {},
      pinnedSelection: restored.pinnedSelection,
    })!;
    const draft = resolveDecisionAnswerDraft(selection.item, {
      ...initialDecisionAnswerDraft(item),
      values: { ship: "go" },
    });
    expect(canConfirmDecision(selection.item, draft)).toBe(false);
    expect(
      await prepareDecisionAnswerRequest(selection.item, { ...draft, values: { ship: "wait" } }),
    ).toMatchObject({
      ok: true,
      request: { cardRevision: 4, values: { ship: "wait" } },
    });
  });

  it("shows revised guarded terms and requires a fresh pick in the open phone card", () => {
    const original = makeItem("item-1", {
      kind: "approval",
      body: "Exact text",
      guard: { class: "outward", specifics: "Hi {{Chris}}" },
      choices: [
        {
          key: "action",
          label: "Send?",
          suggest: "send",
          options: [{ id: "send", label: "Send", outcome: "" }],
        },
      ],
    });
    const pinned = pinAcceptedTransition(
      environmentId,
      resolveDecisionQueueSelection(
        buildDecisionInboxQueue([original]),
        decisionItemKey(original),
      )!,
    );
    const updated = makeItem(original.itemId, {
      ...original,
      guard: { class: "outward", specifics: "Hi Chris" },
    });
    const items = [makeItem(original.itemId, { project: "different" }), updated];
    const inline = resolveInlineDecision(
      {
        status: "live",
        response: {
          items,
          observedAt: null,
          source: "file",
          counts: { now: 2, today: 0, later: 0, total: 2 },
        },
      },
      original,
      "local",
    );
    expect(inline).toMatchObject({ kind: "guarded", specifics: "Hi Chris" });
    if (inline.kind !== "guarded") throw new Error("expected Inbox jump");
    expect(inline).not.toHaveProperty("selection");
    expect(resolveDecisionAction(updated, "defer", ThreadId.make("chat"))).toBeNull();
    const target = findDecisionQueueItemById(buildDecisionInboxQueue(items), inline.key);
    expect(target?.item).toBe(updated);
    const selection = resolveActiveDecisionSelection({
      environmentId,
      queue: buildDecisionInboxQueue(items),
      openItemKey: target?.key ?? null,
      split: false,
      submissions: {},
      pinnedSelection: pinned.pinnedSelection,
    })!;
    expect(selection.item.guard?.specifics).toBe("Hi Chris");
    expect(decisionContextKind(selection.item)).toBe("context");
    const draft = { ...initialDecisionAnswerDraft(original), values: { action: "send" } };
    expect(resolveDecisionAnswerDraft(selection.item, draft).values).toEqual({});
  });

  it("pins the accepted selection across live WebSocket removal in folded mode so detail never bounces", () => {
    const first = makeItem("item-1");
    const second = makeItem("item-2");
    const initialQueue = buildDecisionInboxQueue([first, second]);
    const firstKey = decisionItemKey(first);
    const secondKey = decisionItemKey(second);
    const initialSelection = resolveDecisionQueueSelection(initialQueue, firstKey)!;

    const pinned = pinAcceptedTransition(environmentId, initialSelection);
    const submissions = { [decisionDraftStoreKey(environmentId, first)]: { tag: "accepted" } };

    // Live WS removes item-1 before the 220ms accepted hold finishes.
    const liveQueueAfterRemoval = buildDecisionInboxQueue([second]);
    const heldSelection = resolveActiveDecisionSelection({
      environmentId,
      queue: liveQueueAfterRemoval,
      openItemKey: firstKey,
      split: false,
      submissions,
      pinnedSelection: pinned.pinnedSelection,
    });
    expect(heldSelection).toBe(initialSelection);
    expect(
      resolveActiveDecisionSelection({
        environmentId: EnvironmentId.make("other"),
        queue: liveQueueAfterRemoval,
        openItemKey: firstKey,
        split: false,
        submissions,
        pinnedSelection: pinned.pinnedSelection,
      }),
    ).toBeNull();

    // Once the hold ends, navigation clears the pin and lands directly on item-2.
    const advanced = applyDecisionNavigationTransition({
      kind: "advance",
      fromKey: firstKey,
      toKey: secondKey,
    });
    const nextSelection = resolveActiveDecisionSelection({
      environmentId,
      queue: liveQueueAfterRemoval,
      openItemKey: secondKey,
      split: false,
      submissions: {},
      pinnedSelection: advanced.pinnedSelection,
    });
    expect(nextSelection?.key).toBe(secondKey);
    expect(advanced.kind).toBe("advance");
    expect(advanced.dismissStyle).toBe("slide");
  });

  it("pins the accepted selection in split mode even when openItemKey is null via fallback", () => {
    const first = makeItem("item-1");
    const second = makeItem("item-2");
    const initialQueue = buildDecisionInboxQueue([first, second]);
    const firstSelection = resolveDecisionQueueSelection(initialQueue, null, {
      fallbackToFirstUrgent: true,
    })!;
    const firstKey = decisionItemKey(first);

    const pinned = pinAcceptedTransition(environmentId, firstSelection);
    const liveQueueAfterRemoval = buildDecisionInboxQueue([second]);

    const heldSelection = resolveActiveDecisionSelection({
      environmentId,
      queue: liveQueueAfterRemoval,
      openItemKey: null,
      split: true,
      submissions: { [decisionDraftStoreKey(environmentId, first)]: { tag: "accepted" } },
      pinnedSelection: pinned.pinnedSelection,
    });
    expect(heldSelection).toBe(firstSelection);

    // Manually picking item-2 during the hold immediately releases the pin.
    const manualSelect = applyDecisionNavigationTransition({
      kind: "select",
      fromKey: firstKey,
      toKey: decisionItemKey(second),
    });
    const picked = resolveActiveDecisionSelection({
      environmentId,
      queue: liveQueueAfterRemoval,
      openItemKey: decisionItemKey(second),
      split: true,
      submissions: { [decisionDraftStoreKey(environmentId, first)]: { tag: "accepted" } },
      pinnedSelection: manualSelect.pinnedSelection,
    });
    expect(picked?.key).toBe(decisionItemKey(second));
  });

  it("holds the final item during accepted beat, then marks dismissal as complete", () => {
    const only = makeItem("last-1");
    const onlyKey = decisionItemKey(only);
    const initialQueue = buildDecisionInboxQueue([only]);
    const initialSelection = resolveDecisionQueueSelection(initialQueue, onlyKey)!;

    const pinned = pinAcceptedTransition(environmentId, initialSelection);
    const emptyQueue = buildDecisionInboxQueue([]);

    expect(
      resolveActiveDecisionSelection({
        environmentId,
        queue: emptyQueue,
        openItemKey: onlyKey,
        split: false,
        submissions: { [decisionDraftStoreKey(environmentId, only)]: { tag: "accepted" } },
        pinnedSelection: pinned.pinnedSelection,
      }),
    ).toBe(initialSelection);

    const drained = applyDecisionNavigationTransition({
      kind: "advance",
      fromKey: onlyKey,
      toKey: null,
    });
    expect(drained.dismissStyle).toBe("complete");
    expect(
      resolveFoldedDetailDismissStyle({
        transition: drained,
        retainedSelection: initialSelection,
      }),
    ).toBe("complete");
  });

  it("uses completion dismiss when the target next item also disappeared remotely", () => {
    const first = makeItem("item-1");
    const firstKey = decisionItemKey(first);
    const initialSelection = resolveDecisionQueueSelection(
      buildDecisionInboxQueue([first]),
      firstKey,
    )!;

    const advanceToVanishedNext = applyDecisionNavigationTransition({
      kind: "advance",
      fromKey: firstKey,
      toKey: "demo:item-2",
    });
    expect(advanceToVanishedNext.dismissStyle).toBe("slide");
    expect(
      resolveFoldedDetailDismissStyle({
        transition: advanceToVanishedNext,
        retainedSelection: initialSelection,
      }),
    ).toBe("complete");

    const backSlide = applyDecisionNavigationTransition({
      kind: "select",
      fromKey: firstKey,
      toKey: null,
    });
    expect(
      resolveFoldedDetailDismissStyle({
        transition: backSlide,
        retainedSelection: initialSelection,
      }),
    ).toBe("slide");
  });

  it("gates card entrance animation cleanly across folded, split, restore, and reduceMotion", () => {
    expect(
      shouldAnimateDecisionCardEnter({
        reduceMotion: false,
        split: false,
        transition: INITIAL_DECISION_TRANSITION,
      }),
    ).toBe(false);

    const foldedPush = applyDecisionNavigationTransition({
      kind: "select",
      fromKey: null,
      toKey: "demo:item-1",
    });
    expect(
      shouldAnimateDecisionCardEnter({
        reduceMotion: false,
        split: false,
        transition: foldedPush,
      }),
    ).toBe(false);

    const advance = applyDecisionNavigationTransition({
      kind: "advance",
      fromKey: "demo:item-1",
      toKey: "demo:item-2",
    });
    expect(
      shouldAnimateDecisionCardEnter({
        reduceMotion: false,
        split: false,
        transition: advance,
      }),
    ).toBe(true);
    expect(
      shouldAnimateDecisionCardEnter({
        reduceMotion: true,
        split: false,
        transition: advance,
      }),
    ).toBe(false);

    const splitRestoreFromEmpty = applyDecisionNavigationTransition({
      kind: "restore",
      fromKey: null,
      toKey: "demo:item-1",
    });
    expect(
      shouldAnimateDecisionCardEnter({
        reduceMotion: false,
        split: true,
        transition: splitRestoreFromEmpty,
      }),
    ).toBe(true);
    expect(
      shouldAnimateDecisionCardEnter({
        reduceMotion: false,
        split: false,
        transition: splitRestoreFromEmpty,
      }),
    ).toBe(false);
  });

  it("preserves or clears pinned selection cleanly on pending transitions and pin release", () => {
    const first = makeItem("item-1");
    const firstKey = decisionItemKey(first);
    const selection = resolveDecisionQueueSelection(buildDecisionInboxQueue([first]), firstKey)!;
    const pinned = pinAcceptedTransition(environmentId, selection);

    const prepared = preparePendingTransition(pinned, "restore");
    expect(prepared.kind).toBe("restore");
    expect(prepared.pinnedSelection).toBe(selection);

    expect(clearPinnedSelectionIfMatches(prepared, "demo:other")).toBe(prepared);
    const cleared = clearPinnedSelectionIfMatches(prepared, firstKey);
    expect(cleared.pinnedSelection).toBeNull();
  });
});
