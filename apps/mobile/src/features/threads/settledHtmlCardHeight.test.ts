import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { HTML_RENDER_MIN_HEIGHT, htmlRenderFrameHeight } from "@t3tools/shared/htmlRender";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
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

it("shrinks only the settled answer at its measured width", () => {
  const store = createHtmlCardHeightStore();
  const page = store.createPage();
  const report = (width: number, height: number) => {
    page.measure(render, width, answer, { width, height });
    return htmlCardFrameHeight(render, width, answer, store.getSnapshot(thread));
  };
  const full = htmlRenderFrameHeight(render, 360);
  page.measure(render, 360, null, { width: 360, height: 120 });
  expect(htmlCardFrameHeight(render, 360, null, store.getSnapshot(thread))).toBe(full);
  expect(report(360, 120)).toBe(120);
  page.measure(render, 720, answer, { width: 360, height: 120 });
  expect(htmlCardFrameHeight(render, 720, answer, store.getSnapshot(thread))).toBe(
    htmlRenderFrameHeight(render, 720),
  );
  expect(report(720, 20)).toBe(HTML_RENDER_MIN_HEIGHT);
  expect(htmlCardFrameHeight(render, 360, answer, store.getSnapshot(thread))).toBe(120);
  expect(htmlCardFrameHeight(render, 360, null, store.getSnapshot(thread))).toBe(full);
});

it("restores the height on remount and accepts an unchanged measurement for a second answer", () => {
  const store = createHtmlCardHeightStore();
  const page = store.createPage();
  const size = { width: 360, height: 120 };
  const firstFeed = vi.fn();
  const unmount = store.subscribe(firstFeed);
  page.measure(render, 360, answer, size);
  unmount();
  const secondFeed = vi.fn();
  const unsubscribe = store.subscribe(secondFeed);
  expect(htmlCardFrameHeight(render, 360, answer, store.getSnapshot(thread))).toBe(120);
  const again = { ...answer, sentAt: "2026-01-01T00:01:00Z" };
  const reopened = store.createPage();
  reopened.measure(render, 360, again, size);
  reopened.measure(render, 360, again, size);
  expect(htmlCardFrameHeight(render, 360, again, store.getSnapshot(thread))).toBe(120);
  expect(firstFeed).toHaveBeenCalledTimes(1);
  expect(secondFeed).toHaveBeenCalledTimes(1);
  unsubscribe();
});

it("evicts the oldest of 201 measurements across threads and keeps the latest", () => {
  const store = createHtmlCardHeightStore();
  const page = store.createPage();
  const other = { ...answer, threadId: ThreadId.make("other") };
  const otherThread = scopedThreadKey(other.environmentId, other.threadId);
  page.measure(render, 360, answer, { width: 360, height: 120 });
  const first = store.getSnapshot(thread);
  for (let width = 360; width < 559; width++) {
    page.measure(render, width, other, { width, height: 150 });
  }
  expect(store.getSnapshot(thread)).toBe(first);
  page.measure(render, 559, other, { width: 559, height: 180 });
  expect(htmlCardFrameHeight(render, 360, answer, store.getSnapshot(thread))).toBe(
    htmlRenderFrameHeight(render, 360),
  );
  expect(store.getSnapshot(otherThread).size).toBe(200);
  expect(htmlCardFrameHeight(render, 559, other, store.getSnapshot(otherThread))).toBe(180);
});

function cachedCard() {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const store = createHtmlCardHeightStore();
  const open = () => {
    const page = store.createPage();
    return {
      reset: page.reset,
      report: (height: number, settled: typeof answer | null = answer) =>
        page.measure(render, 360, settled, { width: 360, height }),
    };
  };
  open().report(120);
  return {
    store,
    open,
    height: () => htmlCardFrameHeight(render, 360, answer, store.getSnapshot(thread)),
  };
}

it("keeps a short card still across three rapid reopens while its controls collapse", () => {
  const card = cachedCard();
  const resized = vi.fn();
  const unsubscribe = card.store.subscribe(resized);
  for (let i = 0; i < 3; i++) {
    const page = card.open();
    page.report(248);
    vi.advanceTimersByTime(180);
    expect(card.height()).toBe(120);
    page.report(120);
    expect(vi.getTimerCount()).toBe(0);
    page.reset();
  }
  expect(resized).not.toHaveBeenCalled();
  unsubscribe();
});

it("waits for steady growth, ignoring duplicate reports and capping the accepted height", () => {
  const card = cachedCard();
  const page = card.open();
  page.report(220);
  vi.advanceTimersByTime(200);
  page.report(260);
  vi.advanceTimersByTime(200);
  page.report(260);
  vi.advanceTimersByTime(99);
  expect(card.height()).toBe(120);
  vi.advanceTimersByTime(1);
  expect(card.height()).toBe(260);
  page.report(800);
  vi.advanceTimersByTime(300);
  expect(card.height()).toBe(htmlRenderFrameHeight(render, 360));
  expect(vi.getTimerCount()).toBe(0);
});

it("releases the oscillation guard on a new page load", () => {
  const card = cachedCard();
  const page = card.open();
  for (const height of [120, 200, 120, 200, 120, 200, 120]) page.report(height);
  vi.advanceTimersByTime(300);
  expect(card.height()).toBe(200);
  page.report(120);
  expect(card.height()).toBe(200);
  page.reset();
  page.report(120);
  expect(card.height()).toBe(120);
  expect(vi.getTimerCount()).toBe(0);
});

it("cancels growth on shrink, withdrawal and page teardown", () => {
  const card = cachedCard();
  const page = card.open();
  const { report } = page;
  report(260);
  report(100);
  expect(card.height()).toBe(100);
  expect(vi.getTimerCount()).toBe(0);
  report(260);
  report(260, null);
  expect(vi.getTimerCount()).toBe(0);
  report(260);
  expect(vi.getTimerCount()).toBe(1);
  page.reset();
  expect(vi.getTimerCount()).toBe(0);
  // A page that grows on every resize can still have a delayed measurement in flight.
  for (let height = 101; height <= 109; height++) report(height);
  page.reset();
  vi.runAllTimers();
  expect(card.height()).toBe(100);
});
