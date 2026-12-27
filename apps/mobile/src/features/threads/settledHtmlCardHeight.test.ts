import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { HTML_RENDER_MIN_HEIGHT, htmlRenderFrameHeight } from "@t3tools/shared/htmlRender";
import { expect, it, vi } from "vite-plus/test";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { createHtmlCardHeightStore, htmlCardFrameHeight } from "./settledHtmlCardHeight";

const render = {
  attachmentId: "card",
  title: "Choices",
  height: 600,
  heights: [
    [360, 440],
    [720, 320],
  ],
} as const;
const answer = {
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  attachmentId: render.attachmentId,
  sentAt: "2026-01-01T00:00:00Z",
};
const thread = scopedThreadKey(answer.environmentId, answer.threadId);

it("shrinks only the settled answer at its measured width and holds a shaking page still", () => {
  const store = createHtmlCardHeightStore();
  const report = (width: number, height: number) => {
    store.measure(render, width, answer, { width, height }, 0);
    return htmlCardFrameHeight(render, width, answer, store.getSnapshot(thread));
  };
  const full = htmlRenderFrameHeight(render, 360);
  store.measure(render, 360, null, { width: 360, height: 120 }, 0);
  expect(htmlCardFrameHeight(render, 360, null, store.getSnapshot(thread))).toBe(full);
  expect(report(360, 120)).toBe(120);
  store.measure(render, 720, answer, { width: 360, height: 120 }, 0);
  expect(htmlCardFrameHeight(render, 720, answer, store.getSnapshot(thread))).toBe(
    htmlRenderFrameHeight(render, 720),
  );
  expect(report(720, 20)).toBe(HTML_RENDER_MIN_HEIGHT);
  expect(htmlCardFrameHeight(render, 360, answer, store.getSnapshot(thread))).toBe(120);
  expect(report(360, 800)).toBe(full);
  for (const height of [120, 200, 120, 200]) report(360, height);
  expect(report(360, 120)).toBe(200);
  expect(htmlCardFrameHeight(render, 360, null, store.getSnapshot(thread))).toBe(full);
});

it("restores the height on remount and accepts an unchanged measurement for a second answer", () => {
  const store = createHtmlCardHeightStore();
  const size = { width: 360, height: 120 };
  const firstFeed = vi.fn();
  const unmount = store.subscribe(firstFeed);
  store.measure(render, 360, answer, size, 0);
  unmount();
  const secondFeed = vi.fn();
  const unsubscribe = store.subscribe(secondFeed);
  expect(htmlCardFrameHeight(render, 360, answer, store.getSnapshot(thread))).toBe(120);
  const again = { ...answer, sentAt: "2026-01-01T00:01:00Z" };
  store.measure(render, 360, again, size, 1);
  store.measure(render, 360, again, size, 2);
  expect(htmlCardFrameHeight(render, 360, again, store.getSnapshot(thread))).toBe(120);
  expect(firstFeed).toHaveBeenCalledTimes(1);
  expect(secondFeed).toHaveBeenCalledTimes(1);
  unsubscribe();
});

it("evicts the oldest of 201 measurements across threads and keeps the latest", () => {
  const store = createHtmlCardHeightStore();
  const other = { ...answer, threadId: ThreadId.make("other") };
  const otherThread = scopedThreadKey(other.environmentId, other.threadId);
  store.measure(render, 360, answer, { width: 360, height: 120 }, 0);
  const first = store.getSnapshot(thread);
  for (let width = 360; width < 559; width++) {
    store.measure(render, width, other, { width, height: 150 }, 0);
  }
  expect(store.getSnapshot(thread)).toBe(first);
  store.measure(render, 559, other, { width: 559, height: 180 }, 0);
  expect(htmlCardFrameHeight(render, 360, answer, store.getSnapshot(thread))).toBe(
    htmlRenderFrameHeight(render, 360),
  );
  expect(store.getSnapshot(otherThread).size).toBe(200);
  expect(htmlCardFrameHeight(render, 559, other, store.getSnapshot(otherThread))).toBe(180);
});
