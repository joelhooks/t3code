import type { SpeechCleanupStyle } from "@t3tools/contracts/speech";
import * as DateTime from "effect/DateTime";
import type { VoiceInputErrorCode } from "./controller.ts";

export type DictationContext = {
  surface: "ios" | "android" | "web" | "desktop" | "nitro";
  engine: "apple-speech" | "jex-parakeet" | "server-speech" | "web-speech" | "unknown";
  cleanupStyle: SpeechCleanupStyle;
};
export type CleanupPath =
  | "off"
  | "local-rules"
  | "jex-cleanup-v3"
  | "server-cli"
  | "fallback-not-ready"
  | "fallback-budget"
  | "fallback-error";
export type CleanupModelState = "not_installed" | "downloading" | "compiling" | "ready" | "error";

export type DictationRun = Readonly<
  DictationContext & {
    id: number;
    startedAt: string;
    cleanupPath: CleanupPath;
    prepareMs: number | null;
    recordMs: number | null;
    asrFinalizeMs: number | null;
    cleanupMs: number | null;
    markupMs: number | null;
    totalPostStopMs: number | null;
    rawChars: number;
    cleanChars: number;
    rawWords: number;
    cleanWords: number;
    outcome: "committed" | "cancelled" | "error";
    modelState?: CleanupModelState;
    error?: VoiceInputErrorCode | "cleanup-failed";
  }
>;

type Phase = "prepareMs" | "recordMs" | "asrFinalizeMs" | "cleanupMs" | "markupMs";
let sequence = 0;
let runs: readonly DictationRun[] = [];
const listeners = new Set<() => void>();

function publish(next: readonly DictationRun[]) {
  runs = next;
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // A diagnostics subscriber must never interrupt a draft commit.
    }
  }
}

function begin({ surface, engine: initialEngine, cleanupStyle }: DictationContext) {
  let engine = initialEngine;
  const id = ++sequence;
  const startedAt = DateTime.formatIso(DateTime.nowUnsafe());
  const times: Record<Phase, number | null> = {
    prepareMs: null,
    recordMs: null,
    asrFinalizeMs: null,
    cleanupMs: null,
    markupMs: null,
  };
  let phase: Phase | null = "prepareMs";
  let since = performance.now();
  let stopped: number | null = null;
  let cleanupPath: CleanupPath = "off";
  let modelState: CleanupModelState | undefined;
  let rawChars = 0,
    rawWords = 0,
    cleanChars = 0,
    cleanWords = 0;
  let finished = false;
  let cleanupFailed = false;

  function advance(next: Phase | null) {
    const now = performance.now();
    if (phase) times[phase] = Math.round(now - since);
    since = now;
    phase = next;
    return now;
  }

  function recognize(text: string) {
    if (phase !== "asrFinalizeMs") return;
    advance(null);
    rawChars = cleanChars = text.length;
    rawWords = cleanWords = text.match(/\S+/gu)?.length ?? 0;
    if (cleanupStyle !== "off") cleanupPath = "local-rules";
  }

  return {
    recording() {
      advance("recordMs");
    },
    stop() {
      stopped = advance("asrFinalizeMs");
    },
    localRules(text: string) {
      if (phase !== "asrFinalizeMs") return;
      recognize(text);
      if (cleanupStyle !== "off") advance("cleanupMs");
    },
    recognized: recognize,
    engine(actual: DictationContext["engine"]) {
      engine = actual;
    },
    cleanup(path: CleanupPath, state?: CleanupModelState, durationMs?: number) {
      cleanupPath = path;
      modelState = state;
      if (durationMs !== undefined && Number.isFinite(durationMs)) {
        advance(null);
        times.cleanupMs = Math.round(durationMs);
      } else if (phase !== "cleanupMs") advance("cleanupMs");
    },
    cleanupFailed() {
      cleanupFailed = true;
    },
    cleaned(text: string) {
      advance(null);
      cleanChars = text.length;
      cleanWords = text.match(/\S+/gu)?.length ?? 0;
    },
    markup() {
      advance("markupMs");
    },
    markedUp() {
      advance(null);
    },
    finish(outcome: DictationRun["outcome"], code?: VoiceInputErrorCode) {
      if (finished) return;
      finished = true;
      const now = advance(null);
      const error = code ?? (cleanupFailed ? "cleanup-failed" : undefined);
      const run: DictationRun = {
        id,
        startedAt,
        surface,
        engine,
        cleanupStyle,
        cleanupPath,
        ...times,
        totalPostStopMs: stopped === null ? null : Math.round(now - stopped),
        rawChars,
        rawWords,
        cleanChars,
        cleanWords,
        outcome,
        ...(modelState && { modelState }),
        ...(error && { error }),
      };
      publish([...runs.slice(-99), run]);
    },
  };
}

export const dictationTrace = {
  begin,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getSnapshot: () => runs,
  clear: () => publish([]),
};

export function summarizeDictationTrace(records: readonly DictationRun[]) {
  function percentiles(key: "totalPostStopMs" | "asrFinalizeMs" | "cleanupMs") {
    const values = records
      .map((run) => run[key])
      .filter((v) => v !== null)
      .sort((a, b) => a - b);
    const at = (p: number) => values[Math.ceil(values.length * p) - 1] ?? null;
    return { p50: at(0.5), p95: at(0.95) };
  }
  function counts(key: "engine" | "cleanupPath") {
    const result: Record<string, number> = {};
    for (const run of records) result[run[key]] = (result[run[key]] ?? 0) + 1;
    return result;
  }
  return {
    count: records.length,
    totalPostStopMs: percentiles("totalPostStopMs"),
    asrFinalizeMs: percentiles("asrFinalizeMs"),
    cleanupMs: percentiles("cleanupMs"),
    byEngine: counts("engine"),
    byCleanupPath: counts("cleanupPath"),
  };
}

export function formatDictationTraceReport(
  records: readonly DictationRun[],
  { version, build }: { version: string; build: string },
) {
  return JSON.stringify(
    {
      format: "dictation/1",
      version,
      build,
      summary: summarizeDictationTrace(records),
      runs: records,
    },
    null,
    2,
  );
}
