import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { buildScrawlPayload, type ScrawlFrame } from "./scrawlPayload";
import { buildScrawlScreenPayload, canAddScrawlScreen } from "./scrawlScreens";

const screen: ScrawlFrame = {
  atMs: 4_000,
  uri: "file:///tmp/first.jpg",
  sizeBytes: 1024,
  mimeType: "image/jpeg",
  marks: [{ atMs: 1_500, tool: "pen" }],
};

it("anchors a late microphone start to the screen session without shifting earlier ink", () => {
  const first = buildScrawlScreenPayload({
    id: "take",
    durationMs: 4_500,
    voiceStartMs: 0,
    frames: [screen],
  });
  expect(buildScrawlPayload(first)?.text).toContain("pen at 00:01.500");
  const second: ScrawlFrame = {
    ...screen,
    atMs: 90_000,
    uri: "file:///tmp/second.jpg",
    marks: [{ atMs: 66_500, tool: "arrow" }],
  };
  const payload = buildScrawlScreenPayload({
    id: "take",
    frames: [screen, second],
    durationMs: 92_000,
    voiceStartMs: 65_000,
    transcript: {
      text: "Move this.",
      durationMs: 27_000,
      segments: [{ startMs: 1_100, endMs: 2_700, text: "Move this." }],
    },
  });
  expect(payload.frames).toEqual([screen, second]);
  const { text } = buildScrawlPayload(payload)!;
  expect(text).toContain("pen at 00:01.500");
  expect(text).toContain("arrow at 01:06.500");
  expect(text).toContain("[01:06.100–01:07.700 · image 2] Move this.");
});

it("links speech across a deliberately frozen view without inventing ink or adjacent views", () => {
  const payload = buildScrawlScreenPayload({
    id: "spoken",
    durationMs: 42_000,
    voiceStartMs: 3_000,
    frames: [
      {
        atMs: 12_000,
        shownUntilMs: 42_000,
        uri: screen.uri,
        mimeType: screen.mimeType,
        sizeBytes: 1024,
      },
    ],
    transcript: {
      text: "Let me find it. This title is cut off.",
      durationMs: 39_000,
      segments: [
        { startMs: 0, endMs: 1_000, text: "Let me find it." },
        { startMs: 22_000, endMs: 23_000, text: "This title is cut off." },
      ],
    },
  });
  const message = buildScrawlPayload(payload)!;
  expect(message.attachments).toHaveLength(1);
  expect(message.text).toContain("[00:12.000] Image 1 (markup-01.jpg) · frozen until 00:42.000");
  expect(message.text).toContain("[00:03.000–00:04.000] Let me find it.");
  expect(message.text).toContain("[00:25.000–00:26.000 · image 1] This title is cut off.");
  expect(message.text).not.toMatch(/pen at|arrow at|0 marks/);
});

it("stops at the first screen that would exceed the capture or upload budget", () => {
  const selected = Array.from({ length: 15 }, () => screen);
  expect(canAddScrawlScreen(selected, screen)).toBe(true);
  expect(canAddScrawlScreen([...selected, screen], screen)).toBe(false);
  const large = { ...screen, sizeBytes: 8 * 1024 * 1024 };
  expect(canAddScrawlScreen([large, large, large], large)).toBe(true);
  expect(
    canAddScrawlScreen([large, large, large], { ...large, sizeBytes: large.sizeBytes + 1 }),
  ).toBe(false);
  expect(
    canAddScrawlScreen([], { ...screen, sizeBytes: PROVIDER_SEND_TURN_MAX_IMAGE_BYTES + 1 }),
  ).toBe(false);
  expect(canAddScrawlScreen([], { ...screen, sizeBytes: 0 })).toBe(false);
});
