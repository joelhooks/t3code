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
  function Row(props: { row: string; thread: object }) {
    target = useMenuTarget({
      resetKey: props.row,
      onPressAction: () => pin(props.thread),
    });
    return <button key={target.generation} onTouchStart={target.remember} onClick={target.clear} />;
  }
  return {
    row: (row: string, thread: object) => act(() => root.render(<Row row={row} thread={thread} />)),
    remove: () => act(() => root.render(null)),
    target: () => target,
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

it("keeps the native view mounted when a row moves after a completed tap", () => {
  using menu = renderMenu();
  const thread = { id: "a" };
  menu.row("host:a:1", thread);
  const attached = menu.down();
  menu.tap();
  menu.row("host:a:2", thread);
  expect(attached()).toBe(true);
});

it("keeps the exact thread from touch-down through recognition and selection", () => {
  using menu = renderMenu();
  const thread = { id: "a" };
  menu.row("host:a:1", thread);
  const attached = menu.down();
  menu.row("host:a:1", { ...thread });
  expect(attached()).toBe(true);
  expect(menu.target().matches()).toBe(true);
  menu.target().select(pinEvent);
  expect(menu.pin.mock.calls[0]?.[0]).toBe(thread);
});

it.each([null, "host:b:1", "host:a:2"])(
  "cancels recognition when the pressed row becomes %s",
  (key) => {
    using menu = renderMenu();
    menu.row("host:a:1", { id: "a" });
    const attached = menu.down();
    const held = menu.target();
    if (key === null) menu.remove();
    else menu.row(key, { id: key });
    expect(attached()).toBe(false);
    expect(held.matches()).toBe(false);
    expect(menu.target().matches()).toBe(false);
    held.select(pinEvent);
    menu.target().select(pinEvent);
    expect(menu.pin).not.toHaveBeenCalled();
  },
);

it("dismisses an open menu and drops its selection even after the replacement is touched", () => {
  using menu = renderMenu();
  menu.row("host:a:1", { id: "a" });
  const attached = menu.down();
  const open = menu.target();
  expect(open.matches()).toBe(true);
  menu.row("host:b:1", { id: "b" });
  expect(attached()).toBe(false);
  menu.row("host:a:1", { id: "a" });
  menu.down();
  open.select(pinEvent);
  expect(menu.pin).not.toHaveBeenCalled();
});
