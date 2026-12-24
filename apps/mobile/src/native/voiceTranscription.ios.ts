import type { SpeechCleanupStyle } from "@t3tools/contracts/speech";
import { cleanSpeechTranscript } from "@t3tools/shared/speechCleanup";
import * as Schema from "effect/Schema";
import { requireOptionalNativeModule } from "expo";
import { getNativeLocales, msg } from "gt-react-native";
import { translatableMessage } from "@t3tools/client-runtime/errors";
import { jexParakeet } from "./jexParakeet";

import {
  VoiceTranscriptionError,
  throwIfVoiceTranscriptionAborted,
  type PreparedVoiceTranscription,
  type VoiceTranscriber,
  type VoiceTranscriptionOptions,
  type VoiceTranscriptSegment,
} from "@t3tools/client-runtime/voice-input";

interface AppleSpeechModule {
  isAppleSpeechAvailable?: () => boolean;
  prepareAppleSpeech: (locale: string) => Promise<string | null>;
  transcribeWithAppleSpeech: (uri: string, locale: string) => Promise<string>;
  transcribeAppleSpeechSegments?: (
    uri: string,
    locale: string,
  ) => Promise<ReadonlyArray<VoiceTranscriptSegment>>;
}

const native = requireOptionalNativeModule<AppleSpeechModule>("T3VoiceTranscription");
const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

async function awaitWithSignalAndTimeout<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  timeoutMs: number,
  onTimeout: () => Error,
): Promise<T> {
  const interrupted = Promise.withResolvers<never>();
  const abort = () => interrupted.reject(signal.reason);
  const timer = setTimeout(() => interrupted.reject(onTimeout()), timeoutMs);
  signal.addEventListener("abort", abort);
  try {
    if (signal.aborted) abort();
    return await Promise.race([promise, interrupted.promise]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
  }
}

function wrapError(
  code: "preparation-failed" | "transcription-failed",
  message: string,
  cause: unknown,
): VoiceTranscriptionError {
  if (isVoiceTranscriptionError(cause)) {
    return cause;
  }

  return new VoiceTranscriptionError({ code, ...translatableMessage(message), cause });
}

export async function getLocalVoiceTranscriber(
  engine: "apple" | "parakeet" = "apple",
): Promise<VoiceTranscriber | null> {
  // Availability is a device and OS check; which languages have a model only `prepare` knows.
  if (!native) return null;
  const parakeet = engine === "parakeet" && jexParakeet.isSupported();
  if (!native.isAppleSpeechAvailable?.() && !parakeet) return null;
  const locales = [
    ...new Set([...getNativeLocales(), Intl.DateTimeFormat().resolvedOptions().locale]),
  ];
  return {
    prepare: (options) => {
      const apple = (signal = options.signal) =>
        prepareVoiceTranscription(native, locales, { ...options, signal });
      return parakeet ? prepareParakeet(options, apple) : apple();
    },
  };
}

async function prepareParakeet(
  options: VoiceTranscriptionOptions,
  apple: (signal?: AbortSignal) => Promise<PreparedVoiceTranscription>,
): Promise<PreparedVoiceTranscription> {
  throwIfVoiceTranscriptionAborted(options.signal);
  const status = await awaitWithSignalAndTimeout(
    jexParakeet.getStatus(),
    options.signal,
    2_500,
    () => new Error("Parakeet status timed out"),
  ).catch(() => null);
  throwIfVoiceTranscriptionAborted(options.signal);
  if (status?.state !== "ready" && status?.state !== "cached") return apple();

  // Warm cached weights alongside capture. Only Settings may start a download.
  const ready = status.state === "cached" ? jexParakeet.prepare(false) : Promise.resolve();
  void ready.catch(() => {});
  let locale = "en-US";
  let engine: "jex-parakeet" | "apple-speech" = "jex-parakeet";
  return {
    get locale() {
      return locale;
    },
    get engine() {
      return engine;
    },
    transcribe: async (uri, input) => {
      let result;
      try {
        await awaitWithSignalAndTimeout(
          ready,
          input.signal,
          2_500,
          () => new Error("Parakeet load timed out"),
        );
        throwIfVoiceTranscriptionAborted(input.signal);
        result = await awaitWithSignalAndTimeout(
          jexParakeet.transcribeFile(uri),
          input.signal,
          15_000,
          () => new Error("Parakeet transcription timed out"),
        );
      } catch (error) {
        throwIfVoiceTranscriptionAborted(input.signal);
        if (
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "empty_transcript"
        ) {
          return "";
        }
        engine = "apple-speech";
        const fallback = await apple(input.signal);
        const text = await fallback.transcribe(uri, input);
        locale = fallback.locale;
        return text;
      }
      throwIfVoiceTranscriptionAborted(input.signal);
      const style = options.cleanupStyle ?? "clean";
      if (style !== "off") input.onRawTranscript?.(result.text);
      if (options.onSegments) publishSegments(result.segments, style, locale, options.onSegments);
      return cleanSpeechTranscript(result.text, style, locale);
    },
  };
}

async function prepareVoiceTranscription(
  native: AppleSpeechModule,
  locales: readonly string[],
  { signal, onSegments, cleanupStyle = "clean" }: VoiceTranscriptionOptions,
): Promise<PreparedVoiceTranscription> {
  throwIfVoiceTranscriptionAborted(signal);
  if (!native?.isAppleSpeechAvailable?.()) {
    throw new VoiceTranscriptionError({
      code: "unavailable",
      ...translatableMessage(
        msg`Voice transcription requires a supported device with ${{ platform: "iOS 26" }} or later.`,
      ),
    });
  }

  let locale = locales[0]!;
  const model = prepareLocales(native, locales, signal).then((supported) => {
    locale = supported;
  });
  // Warm during capture, but observe failures only once the file can be retried.
  void model.catch(() => {});

  async function ready(signal: AbortSignal) {
    throwIfVoiceTranscriptionAborted(signal);
    const cancelled = Promise.withResolvers<void>();
    const cancel = () => cancelled.resolve();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await Promise.race([model, cancelled.promise]);
      throwIfVoiceTranscriptionAborted(signal);
      return locale;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
  return {
    get locale() {
      return locale;
    },
    engine: "apple-speech",
    transcribe: async (uri, options) =>
      transcribeVoiceRecording(
        native,
        uri,
        await ready(options.signal),
        options.signal,
        onSegments,
        cleanupStyle,
        options.onRawTranscript,
      ),
  };
}

async function prepareLocales(
  native: AppleSpeechModule,
  locales: readonly string[],
  signal: AbortSignal,
): Promise<string> {
  throwIfVoiceTranscriptionAborted(signal);
  let unsupported: VoiceTranscriptionError | undefined;
  for (const locale of locales) {
    try {
      return await prepareLocale(native, locale, signal);
    } catch (error) {
      if (!isVoiceTranscriptionError(error) || error.code !== "unsupported-locale") throw error;
      unsupported = error;
    }
  }
  throw unsupported!;
}

async function prepareLocale(
  native: AppleSpeechModule,
  locale: string,
  signal: AbortSignal,
): Promise<string> {
  let supportedLocale: string | null;
  try {
    supportedLocale = await awaitWithSignalAndTimeout(
      native.prepareAppleSpeech(locale),
      signal,
      10_000,
      () => new Error("Apple Speech preparation timed out"),
    );
  } catch (error) {
    throwIfVoiceTranscriptionAborted(signal);
    throw wrapError(
      "preparation-failed",
      msg("Voice transcription could not prepare this language."),
      error,
    );
  }
  throwIfVoiceTranscriptionAborted(signal);
  if (supportedLocale === null) {
    throw new VoiceTranscriptionError({
      code: "unsupported-locale",
      ...translatableMessage(msg("Voice transcription does not support any of your languages.")),
    });
  }
  return supportedLocale;
}

function publishSegments(
  raw: readonly VoiceTranscriptSegment[],
  style: SpeechCleanupStyle,
  locale: string,
  onSegments: NonNullable<VoiceTranscriptionOptions["onSegments"]>,
) {
  const segments =
    style === "off"
      ? raw
      : raw
          .map((segment) => ({
            ...segment,
            text: cleanSpeechTranscript(segment.text, style, locale),
          }))
          .filter((segment) => segment.text.length > 0);
  if (
    segments.every(
      ({ startMs, endMs }) =>
        Number.isFinite(startMs) && startMs >= 0 && Number.isFinite(endMs) && endMs > startMs,
    )
  )
    onSegments(segments);
}

async function transcribeVoiceRecording(
  native: AppleSpeechModule,
  uri: string,
  locale: string,
  signal: AbortSignal,
  onSegments: VoiceTranscriptionOptions["onSegments"],
  style: SpeechCleanupStyle,
  onRawTranscript: VoiceTranscriptionOptions["onRawTranscript"],
): Promise<string> {
  const recognize = <T>(promise: Promise<T>) =>
    awaitWithSignalAndTimeout(
      promise,
      signal,
      25_000,
      () => new Error("Apple Speech transcription timed out"),
    );
  try {
    throwIfVoiceTranscriptionAborted(signal);
    if (onSegments && native.transcribeAppleSpeechSegments) {
      const raw = await recognize(native.transcribeAppleSpeechSegments(uri, locale));
      throwIfVoiceTranscriptionAborted(signal);
      const transcript = raw.map(({ text }) => text).join(" ");
      if (style !== "off") onRawTranscript?.(transcript);
      publishSegments(raw, style, locale, onSegments);
      return cleanSpeechTranscript(transcript, style, locale);
    }
    const text = await recognize(native.transcribeWithAppleSpeech(uri, locale));
    throwIfVoiceTranscriptionAborted(signal);
    if (style !== "off") onRawTranscript?.(text);
    return cleanSpeechTranscript(text, style, locale);
  } catch (error) {
    throwIfVoiceTranscriptionAborted(signal);
    throw wrapError("transcription-failed", msg("Voice transcription failed."), error);
  }
}
