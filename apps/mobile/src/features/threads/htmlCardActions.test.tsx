import {
  beginHtmlCardPress,
  createHtmlCardHeightObserver,
  acceptHtmlCardPress,
  visibleCardRect,
  createHtmlCardMovement,
  lastOfferedHtmlCardIndex,
  htmlCardBar,
} from "@t3tools/client-runtime/html-card-actions";
import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
  htmlCardBarIds,
  htmlRenderRowHeight,
  rowsChangedThroughCard,
} from "./thread-feed-item-size";

it("keeps the fixed frame and chrome height unless this attachment has a native bar", () => {
  const card = {
    type: "html-render",
    turnItemId: TurnItemId.make("tool"),
    render: { attachmentId: "page" },
  };
  const other = { attachmentId: "other" };
  const height = (ids: ReadonlySet<string>) => htmlRenderRowHeight(card.render, 200, ids);
  expect(height(htmlCardBarIds(undefined, undefined, []))).toBe(240);
  expect(height(htmlCardBarIds([other], [other], [{ htmlCardAction: other }]))).toBe(240);
  expect(height(htmlCardBarIds([card.render], undefined, []))).toBeUndefined();
  expect(height(htmlCardBarIds(undefined, [card.render], []))).toBeUndefined();
  expect(
    height(htmlCardBarIds(undefined, undefined, [{ htmlCardAction: card.render }])),
  ).toBeUndefined();
});

it("detects fixed row insertions and removals only through the last offered card", () => {
  const rows = [{ id: "first" }, { id: "offer" }, { id: "stream" }];
  const extra = { id: "extra" };
  const above = [extra, ...rows];
  const below = [...rows, extra];
  expect(rowsChangedThroughCard(rows, above, 2)).toBe(true);
  expect(rowsChangedThroughCard(above, rows, 1)).toBe(true);
  expect(rowsChangedThroughCard(rows, below, 1)).toBe(false);
  expect(rowsChangedThroughCard(below, rows, 1)).toBe(false);
});

it("Mobile blocks for 500 ms on growth through an offer or at the end, but allows streaming below it", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const movement = createHtmlCardMovement();
  const unsubscribe = movement.subscribe(() => {});
  try {
    const offers = [{ attachmentId: "first" }, { attachmentId: "last" }];
    const entries = [
      { type: "html-render", render: offers[0] },
      { type: "message" },
      { type: "html-render", render: offers[1] },
      { type: "message" },
      { type: "html-render", render: { attachmentId: "plain" } },
    ];
    const last = lastOfferedHtmlCardIndex(entries, offers, (entry) => entry.render?.attachmentId);
    expect(last).toBe(2);
    vi.advanceTimersByTime(500);
    for (let frame = 0; frame < 60; frame++) {
      movement.rowChanged(3, last, false);
      vi.advanceTimersByTime(16);
      expect(movement.blocked()).toBe(false);
    }
    for (const index of [1, 2, 3]) {
      movement.rowChanged(index, last, index === 3);
      expect(movement.blocked()).toBe(true);
      vi.advanceTimersByTime(499);
      expect(movement.blocked()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(movement.blocked()).toBe(false);
    }
  } finally {
    unsubscribe();
    vi.useRealTimers();
  }
});

it("measures at press-in and release, never during 120 scroll frames, and blocks late height changes away from the bottom", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const movement = createHtmlCardMovement();
  const root = createRoot(document.createElement("div"));
  const render = vi.fn();
  const initial = { x: 10, y: 20, width: 150, height: 48 };
  let rect = initial;
  const measureInWindow = vi.fn((done: (visible: typeof rect | undefined) => void) =>
    done(visibleCardRect(rect, { width: 320, height: 600 })),
  );
  const presses = new Map<number, () => ReturnType<typeof beginHtmlCardPress>>();
  function Card({ id }: { id: number }) {
    const blocked = useSyncExternalStore(movement.subscribe, movement.blocked);
    render(id, blocked);
    presses.set(id, () => beginHtmlCardPress(movement, String(id), measureInWindow));
    return null;
  }
  try {
    act(() =>
      root.render(
        <>
          <Card id={1} />
          <Card id={2} />
          <Card id={3} />
        </>,
      ),
    );
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(vi.getTimerCount()).toBe(0);
    act(() => movement.moved());
    render.mockClear();
    for (let i = 0; i < 120; i++)
      act(() => {
        vi.advanceTimersByTime(16);
        movement.moved();
      });
    expect(render).not.toHaveBeenCalled();
    expect(measureInWindow).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    act(() => {
      vi.advanceTimersByTime(499);
    });
    expect(presses.get(1)!()).toBeNull();
    expect(await acceptHtmlCardPress(movement, "1", undefined)).toBe(false);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(render).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    // VoiceOver invokes onPress without onPressIn.
    expect(await acceptHtmlCardPress(movement, "1", undefined)).toBe(true);
    const press = presses.get(1)!()!;
    expect(measureInWindow).toHaveBeenCalledOnce();
    expect(await acceptHtmlCardPress(movement, "1", press)).toBe(true);
    expect(measureInWindow).toHaveBeenCalledTimes(2);
    for (const next of [{ x: 12 }, { y: 22 }, { width: 0 }, { y: 610 }]) {
      const start = presses.get(1)!();
      rect = { ...initial, ...next };
      expect(await acceptHtmlCardPress(movement, "1", start)).toBe(false);
      rect = initial;
    }
    const reportHeight = createHtmlCardHeightObserver();
    act(() => reportHeight(200, movement));
    act(() => {
      vi.advanceTimersByTime(500);
    });
    const inFlight = presses.get(1)!();
    act(() => reportHeight(248, movement));
    act(() => {
      vi.advanceTimersByTime(499);
    });
    act(() => reportHeight(248, movement));
    const blocked = presses.get(1)!();
    expect(blocked).toBeNull();
    expect(await acceptHtmlCardPress(movement, "1", undefined)).toBe(false);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(await acceptHtmlCardPress(movement, "1", inFlight)).toBe(false);
    expect(await acceptHtmlCardPress(movement, "1", blocked)).toBe(false);
    expect(await acceptHtmlCardPress(movement, "1", undefined)).toBe(true);
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("locks inherited, moved, unsupported, answered and locally pending cards", () => {
  const action = {
    attachmentId: "page",
    turnItemId: TurnItemId.make("tool"),
    expectedLabel: "Save [link](https://example.org)",
    cardRef: "abcdef12",
    actionIndex: 1,
    label: "Save [link](https://example.org)",
  };
  const input = {
    threadId: "thread",
    turnItemId: action.turnItemId,
    offers: [{ attachmentId: "page", cardRef: action.cardRef, actions: [action.label] }],
    sourceThreadId: "thread",
    visibility: "local",
    supported: true,
    answers: undefined,
    render: {
      attachmentId: action.attachmentId,
      cardRef: action.cardRef,
      actions: [action.label],
      height: 200,
      title: "File",
    },
  };
  expect(htmlCardBar(input)?.actions).toEqual([action]);
  expect(htmlCardBar({ ...input, offers: undefined })).toBeNull();
  for (const supported of [true, false])
    expect(htmlCardBar({ ...input, supported, turnItemId: undefined })).toBeNull();
  expect(htmlCardBar({ ...input, visibility: "inherited" })).toBeNull();
  expect(htmlCardBar({ ...input, sourceThreadId: "other" })).toBeNull();
  expect(
    htmlCardBar({ ...input, threadId: "thread:import:a", sourceThreadId: "thread:import:a" }),
  ).toBeNull();
  expect(htmlCardBar({ ...input, supported: false })).toBeNull();
  expect(htmlCardBar({ ...input, pending: action })).toMatchObject({
    actions: [],
    pending: action.label,
  });
  expect(
    htmlCardBar({
      ...input,
      supported: false,
      answers: [{ ...action, answeredAt: "2026-01-01T00:00:00.000Z" }],
    }),
  ).toMatchObject({ actions: [], answered: action.label, refText: "ref: abcdef12" });
});
