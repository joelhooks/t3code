import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { HTML_RENDER_MIN_HEIGHT, htmlRenderFrameHeight } from "@t3tools/shared/htmlRender";
import { expect, it } from "vite-plus/test";
import {
  createHtmlCardMeasurement,
  htmlCardFrameHeight,
  type HtmlCardHeights,
} from "./settledHtmlCardHeight";

it("shrinks only the settled answer at its measured width and holds a shaking page still", () => {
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
  const measure = createHtmlCardMeasurement();
  let heights: HtmlCardHeights = new Map();
  const report = (width: number, height: number) => {
    heights = measure(render, width, answer, { width, height }, 0) ?? heights;
    return htmlCardFrameHeight(render, width, answer, heights);
  };
  const full = htmlRenderFrameHeight(render, 360);
  expect(measure(render, 360, null, { width: 360, height: 120 }, 0)).toBeUndefined();
  expect(htmlCardFrameHeight(render, 360, null, heights)).toBe(full);
  expect(report(360, 120)).toBe(120);
  expect(measure(render, 720, answer, { width: 360, height: 120 }, 0)).toBeUndefined();
  expect(htmlCardFrameHeight(render, 720, answer, heights)).toBe(
    htmlRenderFrameHeight(render, 720),
  );
  expect(report(720, 20)).toBe(HTML_RENDER_MIN_HEIGHT);
  expect(htmlCardFrameHeight(render, 360, answer, heights)).toBe(120);
  expect(report(360, 800)).toBe(full);
  for (const height of [120, 200, 120, 200]) report(360, height);
  expect(report(360, 120)).toBe(200);
  expect(htmlCardFrameHeight(render, 360, null, heights)).toBe(full);
});
