import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";

import type { ScrawlTranscript } from "../../voice-input/useScrawlDictation";
import type { ScrawlFrame, ScrawlPayload } from "./scrawlPayload";

export const SCRAWL_MAX_SCREENS = 16;
export const SCRAWL_MAX_SCREEN_BYTES = 32 * 1024 * 1024;
export const SCRAWL_SCREEN_TITLE = "Screen walkthrough";

export function canAddScrawlScreen(frames: readonly ScrawlFrame[], frame: ScrawlFrame) {
  return (
    frames.length < SCRAWL_MAX_SCREENS &&
    Number.isSafeInteger(frame.sizeBytes) &&
    frame.sizeBytes > 0 &&
    frame.sizeBytes <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES &&
    frames.reduce((total, item) => total + item.sizeBytes, frame.sizeBytes) <=
      SCRAWL_MAX_SCREEN_BYTES
  );
}

export function buildScrawlScreenPayload(input: {
  readonly id: string;
  readonly durationMs: number;
  readonly frames: readonly ScrawlFrame[];
  readonly transcript?: ScrawlTranscript | undefined;
  readonly voiceStartMs: number;
}): ScrawlPayload {
  const { id, durationMs, frames, transcript, voiceStartMs } = input;
  return {
    source: "screen",
    id,
    name: SCRAWL_SCREEN_TITLE,
    durationMs,
    frames,
    text: transcript?.text ?? "",
    segments: (transcript?.segments ?? []).map(({ text, startMs, endMs }) => ({
      text,
      startMs: startMs + voiceStartMs,
      endMs: endMs + voiceStartMs,
    })),
  };
}
