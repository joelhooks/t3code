import {
  buildDecisionInboxQueue,
  decisionContextKind,
  decisionItemKey,
  initialDecisionAnswerDraft,
  resolveDecisionAnswerDraft,
  resolveDecisionQueueSelection,
} from "@t3tools/client-runtime/cartridges";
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
      resolveDecisionQueueSelection(
        buildDecisionInboxQueue([original]),
        decisionItemKey(original),
      )!,
    );
    const updated = makeItem(original.itemId, {
      ...original,
      guard: { class: "outward", specifics: "Hi Chris" },
    });
    const selection = resolveActiveDecisionSelection({
      queue: buildDecisionInboxQueue([updated]),
      openItemKey: decisionItemKey(original),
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

    const pinned = pinAcceptedTransition(initialSelection);
    const submissions = { [firstKey]: { tag: "accepted" } };

    // Live WS removes item-1 before the 220ms accepted hold finishes.
    const liveQueueAfterRemoval = buildDecisionInboxQueue([second]);
    const heldSelection = resolveActiveDecisionSelection({
      queue: liveQueueAfterRemoval,
      openItemKey: firstKey,
      split: false,
      submissions,
      pinnedSelection: pinned.pinnedSelection,
    });
    expect(heldSelection).toBe(initialSelection);

    // Once the hold ends, navigation clears the pin and lands directly on item-2.
    const advanced = applyDecisionNavigationTransition({
      kind: "advance",
      fromKey: firstKey,
      toKey: secondKey,
    });
    const nextSelection = resolveActiveDecisionSelection({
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

    const pinned = pinAcceptedTransition(firstSelection);
    const liveQueueAfterRemoval = buildDecisionInboxQueue([second]);

    const heldSelection = resolveActiveDecisionSelection({
      queue: liveQueueAfterRemoval,
      openItemKey: null,
      split: true,
      submissions: { [firstKey]: { tag: "accepted" } },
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
      queue: liveQueueAfterRemoval,
      openItemKey: decisionItemKey(second),
      split: true,
      submissions: { [firstKey]: { tag: "accepted" } },
      pinnedSelection: manualSelect.pinnedSelection,
    });
    expect(picked?.key).toBe(decisionItemKey(second));
  });

  it("holds the final item during accepted beat, then marks dismissal as complete", () => {
    const only = makeItem("last-1");
    const onlyKey = decisionItemKey(only);
    const initialQueue = buildDecisionInboxQueue([only]);
    const initialSelection = resolveDecisionQueueSelection(initialQueue, onlyKey)!;

    const pinned = pinAcceptedTransition(initialSelection);
    const emptyQueue = buildDecisionInboxQueue([]);

    expect(
      resolveActiveDecisionSelection({
        queue: emptyQueue,
        openItemKey: onlyKey,
        split: false,
        submissions: { [onlyKey]: { tag: "accepted" } },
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
    const pinned = pinAcceptedTransition(selection);

    const prepared = preparePendingTransition(pinned, "restore");
    expect(prepared.kind).toBe("restore");
    expect(prepared.pinnedSelection).toBe(selection);

    expect(clearPinnedSelectionIfMatches(prepared, "demo:other")).toBe(prepared);
    const cleared = clearPinnedSelectionIfMatches(prepared, firstKey);
    expect(cleared.pinnedSelection).toBeNull();
  });
});
