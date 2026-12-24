import type { CleanupPath, DictationContext, dictationTrace } from "./dictationTrace.ts";
import {
  DEFAULT_SPEECH_POST_PROCESSING_PROMPT,
  type SpeechCleanupStyle,
} from "@t3tools/contracts/speech";
import { cleanSpeechTranscript, speechCleanupPrompt } from "@t3tools/shared/speechCleanup";
import * as Effect from "effect/Effect";
import type { PreparedConnection } from "../connection/model.ts";
import { postProcessEnvironmentTranscript } from "./environment.ts";
import type { VoiceTranscriptSegment } from "./transcription.ts";

export type JexCleanupResult = {
  text?: string | null;
  durationMs: number;
  path: Exclude<CleanupPath, "local-rules" | "server-cli" | "off">;
  reason?: string;
};

export type JexCleanup = {
  prepare(): Promise<void>;
  clean(
    text: string,
    options: {
      style: Exclude<SpeechCleanupStyle, "off">;
      asr: DictationContext["engine"];
      protectedTerms: readonly string[];
    },
  ): Promise<JexCleanupResult>;
};

type DeviceCleanup = {
  jex: JexCleanup;
  asr: DictationContext["engine"];
  protectedTerms?: readonly string[];
};

function narrationInput(text: string, segments: readonly VoiceTranscriptSegment[]) {
  return segments.length > 1 ? segments.map((s) => s.text.replace(/\s+/g, " ")).join("\n") : text;
}

function alignNarration(text: string, segments: readonly VoiceTranscriptSegment[]) {
  const cleaned = text.trim();
  if (!cleaned) return null;
  const timed = segments.length > 1;
  const lines = timed ? cleaned.split(/\r?\n/) : [cleaned];
  if (timed && (lines.length !== segments.length || lines.some((line) => !line.trim())))
    return null;
  return {
    text: lines.join(" "),
    segments: segments.map((segment, index) => ({ ...segment, text: lines[index]!.trim() })),
  };
}

// The native deadline covers inference. Bound the bridge round trip too.
function cleanWithinBudget(device: DeviceCleanup, text: string, style: "clean" | "casual") {
  return Effect.tryPromise({
    try: () =>
      device.jex.clean(text, {
        style,
        asr: device.asr,
        protectedTerms: device.protectedTerms ?? [],
      }),
    catch: () => "fallback-error" as const,
  }).pipe(
    Effect.timeoutOrElse({
      duration: 350,
      orElse: () => Effect.succeed<JexCleanupResult>({ path: "fallback-budget", durationMs: 350 }),
    }),
    Effect.runPromise,
  );
}

function localCleanup(device: DeviceCleanup, style: Exclude<SpeechCleanupStyle, "off">) {
  void device.jex.prepare().catch(() => {});
  return async (
    text: string,
    locale: string,
    segments: readonly VoiceTranscriptSegment[],
    trace: ReturnType<typeof dictationTrace.begin> | undefined,
  ) => {
    trace?.cleanup("local-rules");
    if (/^en(?:[-_]|$)/i.test(locale)) {
      try {
        const result = await cleanWithinBudget(device, narrationInput(text, segments), style);
        const cleaned =
          result.path === "jex-cleanup-v3" && result.text
            ? alignNarration(result.text, segments)
            : null;
        if (cleaned) {
          trace?.cleanup("jex-cleanup-v3", "ready", result.durationMs);
          return {
            text: cleanSpeechTranscript(cleaned.text, style, locale),
            segments: cleaned.segments
              .map((s) => ({ ...s, text: cleanSpeechTranscript(s.text, style, locale) }))
              .filter((s) => s.text.length > 0),
          };
        }
        if (result.path === "fallback-not-ready") {
          const state =
            result.reason === "downloading" || result.reason === "compiling"
              ? result.reason
              : "not_installed";
          trace?.cleanup("fallback-not-ready", state);
        } else if (result.path === "fallback-budget") {
          trace?.cleanup("fallback-budget", "ready");
        } else {
          trace?.cleanup("fallback-error", "error");
        }
      } catch {
        trace?.cleanup("fallback-error", "error");
      }
    }
    return {
      text: cleanSpeechTranscript(text, style, locale),
      segments: segments
        .map((s) => ({ ...s, text: cleanSpeechTranscript(s.text, style, locale) }))
        .filter((s) => s.text.length > 0),
    };
  };
}

type Preferences = {
  readonly speechCleanupStyle?: SpeechCleanupStyle;
  readonly speechCleanupGrant?: string | null;
};

export function prepareMobileSpeechCleanup(
  preferences: () => Preferences,
  connection: () => PreparedConnection | null,
  run: (
    request: ReturnType<typeof postProcessEnvironmentTranscript>,
    signal: AbortSignal,
    canSend: () => boolean,
  ) => Promise<{ readonly text: string }>,
  device?: DeviceCleanup,
) {
  const { speechCleanupStyle: style = "clean", speechCleanupGrant: grant } = preferences();
  const prepared = grant && style !== "off" ? connection() : null;
  const canSend = () => {
    const current = preferences();
    return (
      current.speechCleanupGrant === grant &&
      (current.speechCleanupStyle ?? "clean") === style &&
      connection() === prepared
    );
  };
  return {
    style,
    ...(!grant && device && style !== "off" ? { local: localCleanup(device, style) } : {}),
    postProcess(
      text: string,
      signal: AbortSignal,
      segments: readonly VoiceTranscriptSegment[] = [],
    ) {
      if (!prepared || signal.aborted || !canSend()) return null;
      const prompt = speechCleanupPrompt(style);
      // One request per recording. Keep timing, markup instructions and attachments on the device.
      const timed = segments.length > 1;
      const request = postProcessEnvironmentTranscript(
        prepared,
        narrationInput(text, segments),
        { text: "", selection: { start: 0, end: 0 } },
        {
          speechCustomWords: [],
          speechPostProcessingPrompt: timed
            ? {
                mode: "custom",
                customInstructions:
                  (prompt.customInstructions || DEFAULT_SPEECH_POST_PROCESSING_PROMPT) +
                  "\n\nEach line is a separate timed narration segment. Return exactly one nonempty line for each input line, in the same order. Do not merge, split, reorder or number lines.",
              }
            : prompt,
        },
        canSend,
      );
      return run(request, signal, canSend).then((result) => {
        if (signal.aborted || !canSend()) return { text, segments };
        return alignNarration(result.text, segments) ?? { text, segments };
      });
    },
  };
}
