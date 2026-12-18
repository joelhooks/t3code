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
  await timeline.change({ reason: "resize", markIds: [] }, 150, false);
  next = late.promise;
  const clearing = timeline.change({ reason: "clear", markIds: [] }, 200);
  expect(timeline.hasMarks).toBe(false);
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

it("keeps only the marked views when speech fails and the user reviews silently", async () => {
  const released: string[] = [];
  let frame = image("start", 0, []);
  const timeline = new ScrawlTimeline(
    async () => frame,
    (uri) => released.push(uri),
  );
  await timeline.beginNarration(0);
  frame = image("map", 720, [1]);
  await timeline.change({ reason: "draw", markIds: [1], tool: "pen" }, 900);
  frame = image("other", 1900, []);
  await timeline.capture(2500);
  await timeline.change({ reason: "resize", markIds: [] }, 3000, false);
  expect(timeline.hasMarks).toBe(true);
  frame = image("ticket", 4200, [2]);
  await timeline.change({ reason: "draw", markIds: [2], tool: "arrow" }, 5000, false);
  await timeline.change({ reason: "undo", markIds: [] }, 5100, false);
  const result = await timeline.finish({ markedOnly: true });
  expect(result.frames.map(({ uri }) => uri)).toEqual(["map"]);
  expect(released).toEqual(["ticket", "start", "other"]);
  timeline.dispose();
});

it("keeps the original pen time and associates a fresh view with delayed narration", async () => {
  const released: string[] = [];
  let frame = Promise.resolve(image("ink", 0, [1]));
  const timeline = new ScrawlTimeline(
    () => frame,
    (uri) => released.push(uri),
  );
  await timeline.change({ reason: "draw", markIds: [1], tool: "pen" }, 300, false);
  const late = Promise.withResolvers<ScrawlCapture>();
  frame = late.promise;
  const abandoned = timeline.capture(500);
  frame = Promise.resolve(image("speaking", 0, [1]));
  const speaking = timeline.beginNarration(8000);
  late.resolve(image("obsolete", 1200, []));
  await Promise.all([abandoned, speaking]);
  frame = Promise.resolve(image("second", 2700, [2]));
  await timeline.change(
    { reason: "draw", markIds: [1, 2], tool: "arrow" },
    timeline.narrationTime(1200),
  );
  const result = await timeline.finish();
  expect(result.frames.map(({ uri, atMs, marks }) => [uri, atMs, marks])).toEqual([
    ["speaking", 8000, [{ atMs: 300, tool: "pen" }]],
    ["second", 9200, [{ atMs: 9200, tool: "arrow" }]],
  ]);
  expect(released).toEqual(["obsolete", "ink"]);
  timeline.dispose();
});
