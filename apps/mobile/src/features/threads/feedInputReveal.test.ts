import { describe, expect, it } from "vite-plus/test";

import { feedInputRevealDelta, shouldShowScrollToEnd } from "./feedInputReveal";

it("hides the jump button only while an inline note has the keyboard", () => {
  const editing = {
    feedReady: true,
    isAtEnd: false,
    inlineNoteFocused: true,
    keyboardVisible: true,
  };
  expect(shouldShowScrollToEnd(editing)).toBe(false);
  expect(shouldShowScrollToEnd({ ...editing, inlineNoteFocused: false })).toBe(true);
  expect(shouldShowScrollToEnd({ ...editing, keyboardVisible: false })).toBe(true);
  expect(shouldShowScrollToEnd({ ...editing, keyboardVisible: false, isAtEnd: true })).toBe(false);
});

describe("feedInputRevealDelta", () => {
  const visible = { top: 74, bottom: 270 };

  it.each([
    ["covered by the composer and keyboard", { top: 395, bottom: 476 }, 206],
    ["pushed above the header", { top: -67, bottom: 14 }, -141],
    ["already visible", { top: 100, bottom: 144 }, 0],
    ["grown a line past the composer", { top: 189, bottom: 330 }, 60],
    ["taller than the room, typing at its end", { top: 10, bottom: 270 }, 0],
    ["taller than the room and pushed above the header", { top: -100, bottom: 160 }, -110],
  ])("%s", (_case, input, delta) => {
    expect(feedInputRevealDelta(input, visible)).toBe(delta);
  });
});
