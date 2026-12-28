import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { useMenuTarget } from "./useMenuTarget";

function renderMenu() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const pin = vi.fn();
  let target: ReturnType<typeof useMenuTarget>;
  const cancelled = vi.fn<(view: ReturnType<typeof useMenuTarget>) => void>();
  function Row(props: { row: string; thread: object }) {
    target = useMenuTarget(
      {
        resetKey: props.row,
        onPressAction: () => pin(props.thread),
      },
      () => cancelled(target),
    );
    return <button key={target.generation} onTouchStart={target.remember} onClick={target.clear} />;
  }
  return {
    row: (row: string, thread: object, above = false) =>
      act(() =>
        root.render(
          <>
            {above && <div />}
            <Row row={row} thread={thread} />
          </>,
        ),
      ),
    remove: () => act(() => root.render(null)),
    target: () => target,
    cancelled,
    tap: () => act(() => container.querySelector("button")!.click()),
    pin,
    down() {
      const button = container.querySelector("button")!;
      act(() => {
        button.dispatchEvent(new Event("touchstart", { bubbles: true }));
      });
      return () => container.contains(button);
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    },
  };
}

const pinEvent = { nativeEvent: { event: "pin" } };

it("keeps the native view mounted when a row is reused after a completed tap", () => {
  using menu = renderMenu();
  menu.row("host:a", { id: "a" });
  const attached = menu.down();
  menu.tap();
  menu.row("host:b", { id: "b" });
  expect(attached()).toBe(true);
});

it("keeps the menu on the exact thread touched when another row moves above it", () => {
  using menu = renderMenu();
  const thread = { id: "a" };
  menu.row("host:a", thread);
  const attached = menu.down();
  menu.row("host:a", { ...thread });
  expect(menu.target().begin()).toBe(true);
  menu.row("host:a", { ...thread }, true);
  expect(attached()).toBe(true);
  expect(menu.target().begin()).toBe(true);
  menu.target().select(pinEvent);
  expect(menu.pin.mock.calls[0]?.[0]).toBe(thread);
});

it("binds a non-touch menu at interaction start and keeps that action through open", () => {
  using menu = renderMenu();
  const thread = { id: "a" };
  menu.row("host:a", thread);
  expect(menu.target().begin()).toBe(true);
  menu.row("host:a", { ...thread });
  expect(menu.target().begin()).toBe(true);
  menu.target().select(pinEvent);
  expect(menu.pin.mock.calls[0]?.[0]).toBe(thread);
});

it("delivers a late selection after close and refreshes the action on the next non-touch open", () => {
  using menu = renderMenu();
  const first = { id: "a", position: 1 };
  const next = { id: "a", position: 2 };
  menu.row("host:a", first);
  expect(menu.target().begin()).toBe(true);
  menu.target().close();
  menu.row("host:a", next);
  menu.target().select(pinEvent);
  expect(menu.pin.mock.calls[0]?.[0]).toBe(first);
  expect(menu.target().begin()).toBe(true);
  menu.target().select(pinEvent);
  expect(menu.pin.mock.calls[1]?.[0]).toBe(next);
});

it("ignores late recognition after the pressed row leaves the list", () => {
  using menu = renderMenu();
  menu.row("host:a", { id: "a" });
  const attached = menu.down();
  const held = menu.target();
  menu.remove();
  expect(attached()).toBe(false);
  expect(held.begin()).toBe(false);
  held.select(pinEvent);
  expect(menu.pin).not.toHaveBeenCalled();
});

it("rejects late events from the recycled view but allows a fresh non-touch menu", () => {
  using menu = renderMenu();
  menu.row("host:a", { id: "a" });
  const attached = menu.down();
  const held = menu.target();
  const next = { id: "b" };
  menu.row("host:b", next);
  expect(attached()).toBe(false);
  // The old view can receive the new props before its replacement mounts.
  const retiring = menu.cancelled.mock.calls[0]![0];
  for (const late of [held, retiring]) {
    expect(late.remember()).toBe(false);
    expect(late.begin()).toBe(false);
    expect(late.close()).toBe(false);
    expect(late.begin()).toBe(false);
    late.select(pinEvent);
  }
  menu.target().select(pinEvent);
  expect(menu.pin).not.toHaveBeenCalled();
  expect(menu.target().begin()).toBe(true);
  menu.target().select(pinEvent);
  expect(menu.pin.mock.calls[0]?.[0]).toBe(next);
});

it("dismisses an open menu and drops its selection even after the replacement is touched", () => {
  using menu = renderMenu();
  menu.row("host:a", { id: "a" });
  const attached = menu.down();
  const open = menu.target();
  expect(open.begin()).toBe(true);
  menu.row("host:b", { id: "b" });
  expect(attached()).toBe(false);
  menu.row("host:a", { id: "a" });
  menu.down();
  open.select(pinEvent);
  expect(menu.pin).not.toHaveBeenCalled();
});
