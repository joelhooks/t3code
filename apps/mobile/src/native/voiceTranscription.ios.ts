import type { SpeechCleanupStyle } from "@t3tools/contracts";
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
      const apple = () => prepareVoiceTranscription(native, locales, options);
      return parakeet ? prepareParakeet(options, apple) : apple();
    },
  };
}

async function prepareParakeet(
  options: VoiceTranscriptionOptions,
  apple: () => Promise<PreparedVoiceTranscription>,
): Promise<PreparedVoiceTranscription> {
  throwIfVoiceTranscriptionAborted(options.signal);
  const status = await jexParakeet.getStatus().catch(() => null);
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
        await ready;
        throwIfVoiceTranscriptionAborted(input.signal);
        result = await jexParakeet.transcribeFile(uri);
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
        const fallback = await apple();
        engine = "apple-speech";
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
  // Recorder setup can fail before either consumer observes the model.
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
    start: async (_uri, { signal }) => {
      await ready(signal);
      return null;
    },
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
    supportedLocale = await native.prepareAppleSpeech(locale);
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
  try {
    throwIfVoiceTranscriptionAborted(signal);
    if (onSegments && native.transcribeAppleSpeechSegments) {
      const raw = await native.transcribeAppleSpeechSegments(uri, locale);
      throwIfVoiceTranscriptionAborted(signal);
      const transcript = raw.map(({ text }) => text).join(" ");
      if (style !== "off") onRawTranscript?.(transcript);
      publishSegments(raw, style, locale, onSegments);
      return cleanSpeechTranscript(transcript, style, locale);
    }
    const text = await native.transcribeWithAppleSpeech(uri, locale);
    throwIfVoiceTranscriptionAborted(signal);
    if (style !== "off") onRawTranscript?.(text);
    return cleanSpeechTranscript(text, style, locale);
  } catch (error) {
    throwIfVoiceTranscriptionAborted(signal);
    throw wrapError("transcription-failed", msg("Voice transcription failed."), error);
  }
}
