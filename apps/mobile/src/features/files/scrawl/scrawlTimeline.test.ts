import { expect, it } from "vite-plus/test";
import type { ScrawlCapture } from "./ScrawlCanvas";
import { ScrawlTimeline } from "./scrawlTimeline";

function image(uri: string, y: number, markIds: readonly number[]): ScrawlCapture {
  return {
    uri,
    y,
    x: 0,
    width: 375,
    height: 800,
    zoom: 1,
    markIds,
    sizeBytes: 240_000,
    mimeType: "image/jpeg",
  };
}

it("removes undone ink from earlier views, including an image still being written", async () => {
  const late = Promise.withResolvers<ScrawlCapture>();
  const released: string[] = [];
  let next = Promise.resolve(image("first", 0, [1]));
  const timeline = new ScrawlTimeline(
    () => next,
    (uri) => released.push(uri),
  );
  await timeline.change({ reason: "draw", markIds: [1], tool: "arrow" }, 100);
  next = Promise.resolve(image("both", 0, [1, 2]));
  await timeline.change({ reason: "draw", markIds: [1, 2], tool: "pen" }, 400);
  next = late.promise;
  const capturing = timeline.capture(800);
  next = Promise.resolve(image("other", 950, []));
  const undo = timeline.change({ reason: "undo", markIds: [1] }, 900);
  late.resolve(image("clipped", 500, [2]));
  await Promise.all([capturing, undo]);
  const review = await timeline.finish();
  expect(review.frames.map((f) => [f.uri, f.marks])).toEqual([
    ["first", [{ atMs: 100, tool: "arrow" }]],
    ["other", []],
  ]);
  expect(released).toEqual(["both", "clipped"]);
  timeline.dispose();
  expect(released).toEqual(["both", "clipped", "first", "other"]);
});

it("does not resurrect a capture that finishes after clear or cancellation", async () => {
  const late = Promise.withResolvers<ScrawlCapture>();
  const released: string[] = [];
  let next = Promise.resolve(image("arrow", 0, [1]));
  const timeline = new ScrawlTimeline(
    () => next,
    (uri) => released.push(uri),
  );
  await timeline.change({ reason: "draw", markIds: [1], tool: "arrow" }, 100);
  next = late.promise;
  const clearing = timeline.change({ reason: "clear", markIds: [] }, 200);
  expect(released).toEqual(["arrow"]);
  timeline.dispose();
  late.resolve(image("empty", 0, []));
  await clearing;
  expect((await timeline.finish()).frames).toEqual([]);
  expect(released).toEqual(["arrow", "empty"]);
});

it("keeps original marked views and samples the whole recording despite repeated scrolls across the marks", async () => {
  const live = new Set<string>();
  let frame = image("map", 0, [1]);
  const timeline = new ScrawlTimeline(
    async () => {
      live.add(frame.uri);
      return frame;
    },
    (uri) => expect(live.delete(uri)).toBe(true),
  );
  await timeline.change({ reason: "draw", markIds: [1], tool: "pen" }, 200);
  for (let i = 1; i <= 48; i++) {
    frame = image(String(i), i % 2 ? 300 : i * 200, i < 20 ? [1] : []);
    await timeline.capture(i * 6000);
  }
  frame = image("end", 4000, [2]);
  await timeline.change({ reason: "draw", markIds: [1, 2], tool: "arrow" }, 299000);
  const review = await timeline.finish();
  expect(review.partial).toBe(true);
  expect(review.frames[0]?.uri).toBe("map");
  expect(review.frames.at(-1)?.uri).toBe("end");
  expect(review.frames.length).toBeLessThanOrEqual(16);
  for (let i = 1; i < review.frames.length; i++) {
    expect(review.frames[i]!.atMs - review.frames[i - 1]!.atMs).toBeLessThan(50_000);
  }
  expect(live.size).toBe(review.frames.length);
  timeline.dispose();
  expect(live.size).toBe(0);
});

it("skips an oversized image without making other reviewed frames unsendable", async () => {
  const released: string[] = [];
  let next = { ...image("oversized", 0, []), sizeBytes: 11 * 1024 * 1024 };
  const timeline = new ScrawlTimeline(
    async () => next,
    (uri) => released.push(uri),
  );
  await timeline.capture(0);
  next = image("next", 700, []);
  await timeline.capture(600);
  const { frames, partial } = await timeline.finish();
  expect(partial).toBe(true);
  expect(frames.map((frame) => frame.uri)).toEqual(["next"]);
  expect(released).toEqual(["oversized"]);
  timeline.dispose();
});
