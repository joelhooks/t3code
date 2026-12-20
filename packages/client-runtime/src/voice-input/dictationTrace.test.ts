import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  dictationTrace,
  formatDictationTraceReport,
  summarizeDictationTrace,
} from "./dictationTrace.ts";

const context = { surface: "ios", engine: "apple-speech", cleanupStyle: "clean" } as const;
afterEach(() => {
  dictationTrace.clear();
  vi.restoreAllMocks();
});

it("separates stop, recognition, cleanup and markup without retaining prose", () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const trace = dictationTrace.begin(context);
  now = 4.6;
  trace.recording();
  now = 104.6;
  trace.stop();
  now = 125;
  trace.recognized("private raw words");
  trace.cleanup("jex-cleanup-v3", "ready", 8.7);
  now = 137;
  trace.cleaned("private result");
  trace.markup();
  now = 139;
  trace.markedUp();
  now = 145;
  trace.finish("committed");
  trace.finish("cancelled");
  const runs = dictationTrace.getSnapshot();
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({
    ...context,
    prepareMs: 5,
    recordMs: 100,
    asrFinalizeMs: 20,
    cleanupMs: 9,
    markupMs: 2,
    totalPostStopMs: 40,
    rawChars: 17,
    cleanChars: 14,
    rawWords: 3,
    cleanWords: 2,
    outcome: "committed",
  });
  const report = formatDictationTraceReport(runs, { version: "1", build: "2" });
  expect(report).not.toContain("private");
  expect(JSON.parse(report)).toMatchObject({ version: "1", build: "2", runs });
});

it("keeps 100 runs, ignores missing samples and notifies on clear", () => {
  const listener = vi.fn();
  const unsubscribe = dictationTrace.subscribe(listener);
  dictationTrace.begin(context).finish("error", "start-failed");
  dictationTrace.begin(context).finish("cancelled");
  for (let i = 1; i <= 99; i++) {
    const trace = dictationTrace.begin(context);
    trace.stop();
    trace.recognized("text");
    trace.cleanup("jex-cleanup-v3", "ready", i);
    trace.finish("committed");
  }
  const runs = dictationTrace.getSnapshot();
  expect(runs[0]?.outcome).toBe("cancelled");
  expect(summarizeDictationTrace(runs)).toMatchObject({
    count: 100,
    byEngine: { "apple-speech": 100 },
    byCleanupPath: { off: 1, "jex-cleanup-v3": 99 },
    cleanupMs: { p50: 50, p95: 95 },
  });
  dictationTrace.clear();
  unsubscribe();
  expect(listener).toHaveBeenCalledTimes(102);
  expect(dictationTrace.getSnapshot()).toEqual([]);
  expect(summarizeDictationTrace([]).totalPostStopMs).toEqual({ p50: null, p95: null });
});
