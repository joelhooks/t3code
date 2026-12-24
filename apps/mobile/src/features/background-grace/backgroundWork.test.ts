import { expect, it } from "vite-plus/test";

import { backgroundWork } from "./backgroundWork";

const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const idle = {
  dictationPhase: "idle",
  isSendingMessage: false,
  waitingSince: [],
  uploads: [{ status: "ready" }, { status: "failed", reason: "offline" }],
  decisions: [{ tag: "failed" }, { tag: "accepted" }],
  directSends: 0,
  now: NOW,
} as const;

it.each([
  ["nothing in flight", {}, []],
  ["a dictation that failed and kept its recording", { dictationPhase: "error" }, []],
  ["a recording", { dictationPhase: "recording" }, ["dictation"]],
  ["a clean-up", { dictationPhase: "post-processing" }, ["dictation"]],
  ["a message being sent", { isSendingMessage: true }, ["message"]],
  [
    "a message still waiting for its connection",
    { waitingSince: ["2026-01-01T11:59:30.000Z"] },
    ["message"],
  ],
  ["a message held for a host that is away", { waitingSince: ["2026-01-01T11:00:00.000Z"] }, []],
  [
    "an upload, a decision and an answered question at once",
    {
      uploads: [{ status: "uploading", progress: 0.5 }],
      decisions: [{ tag: "submitting" }],
      directSends: 1,
    },
    ["upload", "decision", "direct-send"],
  ],
] as const)("%s", (_name, input, expected) => {
  expect(backgroundWork({ ...idle, ...input })).toEqual(expected);
});
