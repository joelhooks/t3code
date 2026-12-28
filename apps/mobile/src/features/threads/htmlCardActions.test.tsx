import {
  beginHtmlCardPress,
  createHtmlCardMovement,
  htmlCardBar,
} from "@t3tools/client-runtime/html-card-actions";
import { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

it("measures only at press-in and renders mounted cards only at the edges of a scroll", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const movement = createHtmlCardMovement();
  const root = createRoot(document.createElement("div"));
  const render = vi.fn();
  const measureInWindow = vi.fn((done: (visible: boolean) => void) => done(true));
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
    expect(presses.get(1)!()).toBeUndefined();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(render).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    const press = presses.get(1)!()!;
    expect(measureInWindow).toHaveBeenCalledOnce();
    expect(await press("2")).toBe(false);
    expect(await press("1")).toBe(true);
    act(() => movement.moved());
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(await press("1")).toBe(false);
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("locks inherited, moved, unsupported, answered and locally pending cards", () => {
  const action = {
    attachmentId: "page",
    cardRef: "abcdef12",
    actionIndex: 1,
    label: "Save [link](https://example.org)",
  };
  const input = {
    threadId: "thread",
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
