import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { buildScrawlPayload, type ScrawlPayload } from "./scrawlPayload";

const recording: ScrawlPayload = {
  id: "recording",
  name: "https://server.test/api/assets/private/demo.html?token=hidden",
  text: "Move the heading. And this. Leave this alone.",
  durationMs: 65_000,
  segments: [
    { startMs: 1_100, endMs: 2_700, text: "Move the heading." },
    { startMs: 4_100, endMs: 4_500, text: "And this." },
    { startMs: 60_000, endMs: 63_000, text: "Leave this alone." },
  ],
  frames: [
    {
      atMs: 62_100,
      uri: "file:///tmp/footer.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 700,
      scrollY: 1500,
      viewportHeight: 650,
      marks: [{ atMs: 1_500, tool: "arrow" }],
    },
    {
      atMs: 5_500,
      uri: "file:///tmp/header.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 500,
      marks: [
        { atMs: 1_500, tool: "arrow" },
        { atMs: 5_000, tool: "pen" },
      ],
    },
  ],
};

it("links a stroke to its first surviving view even when it is visible again a minute later", () => {
  const { attachments, text } = buildScrawlPayload(recording)!;
  expect(attachments.map(({ fileUri, name }) => [fileUri, name])).toEqual([
    ["file:///tmp/header.jpg", "scrawl-01.jpg"],
    ["file:///tmp/footer.jpg", "scrawl-02.jpg"],
  ]);
  expect(text).toContain("demo.html");
  expect(text).not.toMatch(/server.test|private|token|hidden|file:|tmp/);
  expect(text).toContain("Image 1 (scrawl-01.jpg) · arrow at 00:01.500, pen at 00:05.000");
  expect(text).toContain("Image 2 (scrawl-02.jpg) · page y=1500–2150");
  expect(text).toContain("[00:01.100–00:02.700 · image 1] Move the heading.");
  expect(text).toContain("[00:04.100–00:04.500 · near image 1] And this.");
  expect(text).toContain("[01:00.000–01:03.000 · image 2] Leave this alone.");
});

it("preserves the entire transcript without inventing speech timestamps for text-only results", () => {
  const payload = buildScrawlPayload({ ...recording, segments: [] })!;
  expect(payload.text).toContain("[01:02.100] Image 2");
  expect(payload.text).toContain(`My narration (timing unavailable)\n${recording.text}`);
});

it("refuses the whole turn before upload if an image would be dropped or sourced remotely", () => {
  const [first, second] = recording.frames;
  for (const frame of [
    { ...second!, sizeBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1 },
    { ...second!, uri: "https://example.test/page.png" },
  ]) {
    expect(buildScrawlPayload({ ...recording, frames: [first!, frame] })).toBeNull();
  }
});

it("keeps deliberately selected screens in review order without sharing route or page metadata", () => {
  const screen = {
    ...recording,
    source: "screen" as const,
    name: "private/thread-id/settings.html?token=hidden",
    text: "",
    segments: [],
  };
  const { attachments, text } = buildScrawlPayload(screen)!;
  expect(attachments.map((attachment) => attachment.fileUri)).toEqual([
    "file:///tmp/footer.jpg",
    "file:///tmp/header.jpg",
  ]);
  expect(text).toContain("Screen walkthrough · 01:05.000");
  expect(text).toContain("[01:02.100] Image 1");
  expect(text).toContain("arrow at 00:01.500, pen at 00:05.000");
  expect(text).not.toMatch(
    /page y=|thread-id|settings|private|token|file:|footer|header|HTML|narration/i,
  );
});

it("requires a surviving mark to send a silent walkthrough", () => {
  const silent = { ...recording, text: " ", segments: [] };
  expect(buildScrawlPayload(silent)?.text).toContain("HTML walkthrough");
  expect(buildScrawlPayload(silent)?.text).not.toContain("My narration");
  const unmarked = { ...recording.frames[0]!, marks: [], markCount: 0 };
  expect(buildScrawlPayload({ ...silent, frames: [unmarked] })).toBeNull();
  const screen = { ...silent, source: "screen" as const, frames: [unmarked] };
  expect(buildScrawlPayload(screen)).toBeNull();
  expect(buildScrawlPayload({ ...screen, frames: [] })).toBeNull();
  expect(
    buildScrawlPayload({ ...screen, frames: [{ ...unmarked, markCount: 1 }] })?.text,
  ).toContain("1 mark");
});
