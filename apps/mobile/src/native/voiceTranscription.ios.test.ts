import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  dictationTrace,
  VoiceInputController,
  VoiceTranscriptionError,
  voiceInputBlocksSubmission,
  type VoiceTranscriptSegment,
} from "@t3tools/client-runtime/voice-input";
import { resetVoiceInputGlobalsForTests } from "../../../../packages/client-runtime/src/voice-input/controller";

const mocks = vi.hoisted(() => ({
  isAvailable: vi.fn<() => boolean>(),
  supported: vi.fn<() => boolean>(),
  status: vi.fn<() => Promise<{ state: string }>>(),
  load: vi.fn<() => Promise<void>>(),
  parakeet: vi.fn<() => Promise<{ text: string; segments: readonly VoiceTranscriptSegment[] }>>(),
  prepare: vi.fn<(locale: string) => Promise<string | null>>(),
  transcribe: vi.fn<(uri: string, locale: string) => Promise<string>>(),
  transcribeSegments: vi.fn<() => Promise<ReadonlyArray<VoiceTranscriptSegment>>>(),
  preferredLanguages: [] as ReadonlyArray<string>,
}));

vi.mock("gt-react-native", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react-native")>()),
  getNativeLocales: () => mocks.preferredLanguages,
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({
    isAppleSpeechAvailable: mocks.isAvailable,
    isParakeetSupported: mocks.supported,
    getParakeetStatus: mocks.status,
    prepareParakeet: mocks.load,
    transcribeParakeetFile: mocks.parakeet,
    prepareAppleSpeech: mocks.prepare,
    transcribeWithAppleSpeech: mocks.transcribe,
    transcribeAppleSpeechSegments: mocks.transcribeSegments,
  }),
}));

import { getLocalVoiceTranscriber } from "./voiceTranscription.ios";
import {
  createVoiceInputTarget,
  VoiceInputSession,
} from "../features/voice-input/voiceInputSession";

function useLanguages(preferred: ReadonlyArray<string>, appLocale: string) {
  mocks.preferredLanguages = preferred;
  const resolvedOptions = Intl.DateTimeFormat().resolvedOptions();
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
    ...resolvedOptions,
    locale: appLocale,
  });
}

/** Prepares and transcribes one recording, resolving with the error when either step fails. */
async function transcribeOnce(signal = new AbortController().signal) {
  const transcriber = (await getLocalVoiceTranscriber())!;
  return transcriber
    .prepare({ signal })
    .then(async (prepared) => {
      const text = await prepared.transcribe("file:///voice.m4a", { signal });
      return { text, locale: prepared.locale };
    })
    .catch((error: unknown) => error);
}

/** Drives one on-device dictation through the controller the composer uses. */
function createDictation() {
  const recorder = {
    uri: "file:///voice.m4a",
    prepareToRecordAsync: async () => {},
    record: vi.fn(),
    stop: vi.fn(async () => {}),
  };
  const commits: string[] = [];
  const deleted: string[] = [];
  const ended = Promise.withResolvers<void>();
  const controller = new VoiceInputController({
    recorder,
    getTranscriber: () => ({
      prepare: async (options) => (await getLocalVoiceTranscriber())!.prepare(options),
    }),
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: (uri) => deleted.push(uri),
    readDraft: () => ({
      ownerKey: "environment:thread",
      text: "",
      selection: { start: 0, end: 0 },
      revision: 1,
    }),
    commitDraft: (text) => commits.push(text),
    onStateChange: (state) => {
      if (state.phase === "idle" || state.phase === "error") ended.resolve();
    },
  });
  return { controller, recorder, commits, deleted, ended: ended.promise };
}

beforeEach(() => {
  vi.resetAllMocks();
  resetVoiceInputGlobalsForTests();
  useLanguages([], "sv-SE");
  mocks.isAvailable.mockReturnValue(true);
  mocks.prepare.mockResolvedValue("sv-SE");
  mocks.transcribe.mockResolvedValue("Hej världen.");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("getLocalVoiceTranscriber", () => {
  it("keeps Apple as the default and uses a cached V2 model for timed dictation after restart", async () => {
    mocks.supported.mockReturnValue(true);
    mocks.status.mockResolvedValue({ state: "cached" });
    mocks.load.mockResolvedValue(undefined);
    const segments = [{ text: "Hello.", startMs: 80, endMs: 360 }];
    mocks.parakeet.mockResolvedValue({ text: "Hello.", segments });
    expect(await transcribeOnce()).toEqual({ text: "Hej världen.", locale: "sv-SE" });
    expect(mocks.status).not.toHaveBeenCalled();
    mocks.isAvailable.mockReturnValue(false);
    const signal = new AbortController().signal;
    const onSegments = vi.fn();
    const transcriber = (await getLocalVoiceTranscriber("parakeet"))!;
    const prepared = await transcriber.prepare({ signal, onSegments });
    expect(await prepared.transcribe("file:///walk.m4a", { signal })).toBe("Hello.");
    expect(prepared.locale).toBe("en-US");
    expect(onSegments).toHaveBeenCalledWith(segments);
    expect(mocks.load).toHaveBeenCalledWith(false);
  });

  it.each(["unsupported", "missing", "downloading", "low_memory", "ready"])(
    "uses the same file with Apple if Parakeet cannot finish from %s",
    async (state) => {
      mocks.supported.mockReturnValue(state !== "unsupported");
      mocks.status.mockResolvedValue({ state });
      mocks.parakeet.mockRejectedValue({ code: "low_memory" });
      const signal = new AbortController().signal;
      const transcriber = (await getLocalVoiceTranscriber("parakeet"))!;
      const prepared = await transcriber.prepare({ signal });
      expect(await prepared.transcribe("file:///voice.m4a", { signal })).toBe("Hej världen.");
      expect(mocks.transcribe).toHaveBeenCalledWith("file:///voice.m4a", "sv-SE");
      expect(mocks.parakeet).toHaveBeenCalledTimes(state === "ready" ? 1 : 0);
      expect(mocks.load).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["cached", 2_500],
    ["ready", 15_000],
  ] as const)("falls back to Apple when Parakeet stalls from %s", async (state, budget) => {
    vi.useFakeTimers();
    mocks.supported.mockReturnValue(true);
    mocks.status.mockResolvedValue({ state });
    const load = Promise.withResolvers<void>();
    mocks.load.mockReturnValue(load.promise);
    mocks.parakeet.mockReturnValue(new Promise(() => {}));
    const signal = new AbortController().signal;
    const transcriber = (await getLocalVoiceTranscriber("parakeet"))!;
    const prepared = await transcriber.prepare({ signal });
    const result = prepared.transcribe("file:///voice.wav", { signal });
    await vi.advanceTimersByTimeAsync(budget - 1);
    expect(mocks.prepare).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.transcribe).toHaveBeenCalledWith("file:///voice.wav", "sv-SE");
    expect(await result).toBe("Hej världen.");
    expect(prepared.engine).toBe("apple-speech");
    expect(prepared.locale).toBe("sv-SE");
    load.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.parakeet).toHaveBeenCalledTimes(state === "ready" ? 1 : 0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["prepare", 10_000, "preparation-failed"],
    ["transcribe", 25_000, "transcription-failed"],
    ["transcribeSegments", 25_000, "transcription-failed"],
  ] as const)("bounds Apple %s and respects cancellation", async (step, budget, code) => {
    vi.useFakeTimers();
    mocks[step].mockReturnValue(new Promise<never>(() => {}));
    const transcriber = (await getLocalVoiceTranscriber())!;
    for (const cancel of [false, true]) {
      const abort = new AbortController();
      const options = {
        signal: abort.signal,
        ...(step === "transcribeSegments" && { onSegments: vi.fn() }),
      };
      const prepared = await transcriber.prepare(options);
      const result = prepared
        .transcribe("file:///voice.m4a", options)
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks[step]).toHaveBeenCalledTimes(cancel ? 2 : 1);
      if (cancel) abort.abort();
      else await vi.advanceTimersByTimeAsync(budget);
      const error = await result;
      expect(error).toBeInstanceOf(VoiceTranscriptionError);
      expect(error).toMatchObject({ code: cancel ? "cancelled" : code });
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it.each(["prepare", "transcribeSegments"] as const)(
    "unlocks Send after an Apple %s timeout and retries the same recording",
    async (step) => {
      vi.useFakeTimers();
      mocks.supported.mockReturnValue(true);
      mocks.status.mockResolvedValue({ state: "cached" });
      mocks.load.mockReturnValue(new Promise(() => {}));
      mocks[step].mockReturnValueOnce(new Promise<never>(() => {}));
      const segments = [{ text: "Hej.", startMs: 0, endMs: 500 }];
      mocks.transcribeSegments.mockResolvedValue(segments);
      const fallback = step === "prepare";
      const transcriber = await getLocalVoiceTranscriber(fallback ? "parakeet" : "apple");
      const record = vi.fn();
      const deleteRecording = vi.fn();
      const session = new VoiceInputSession({
        recorder: {
          uri: "file:///voice.wav",
          prepareToRecordAsync: async () => {},
          record,
          stop: async () => {},
        },
        getTranscriber: () => transcriber,
        getDictationContext: () => ({
          surface: "ios",
          engine: fallback ? "jex-parakeet" : "apple-speech",
          cleanupStyle: "clean",
        }),
        canStart: () => true,
        requestPermission: async () => ({ granted: true, canAskAgain: true }),
        configureRecording: async () => {},
        releaseRecording: async () => {},
        deleteRecording,
        sampleRecording: () => null,
        onCaptureConfirmed: vi.fn(),
        keepAwake: () => vi.fn(),
      });
      const commit = vi.fn();
      const send = vi.fn();
      const finalizeTranscript = vi.fn(
        async ({ transcript }: { transcript: string }) => transcript,
      );
      await session.start({
        ...createVoiceInputTarget("draft", () => "", commit, { start: 0, end: 0 }),
        finalizeTranscript,
      });
      expect(session.queueSend("draft", send)).toBe(true);
      // Capture runs 450 ms past Send before transcription starts.
      await vi.advanceTimersByTimeAsync(450 + (fallback ? 2_500 + 10_000 : 25_000));
      const { state, pendingSendOwnerKey } = session.getSnapshot();
      expect(state).toMatchObject({ phase: "error", errorAction: "retry" });
      expect(pendingSendOwnerKey).toBeNull();
      expect(voiceInputBlocksSubmission(state)).toBe(false);
      expect(dictationTrace.getSnapshot().at(-1)).toMatchObject({
        outcome: "error",
        engine: "apple-speech",
        error: step === "prepare" ? "start-failed" : "transcription-failed",
      });
      expect(deleteRecording).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
      mocks.status.mockResolvedValue({ state: "loading" });
      await session.retry();
      expect(record).toHaveBeenCalledOnce();
      expect(mocks.transcribeSegments).toHaveBeenLastCalledWith("file:///voice.wav", "sv-SE");
      expect(finalizeTranscript).toHaveBeenCalledWith(expect.objectContaining({ segments }));
      expect(commit).toHaveBeenCalledOnce();
      expect(dictationTrace.getSnapshot().at(-1)).toMatchObject({
        outcome: "committed",
        engine: "apple-speech",
      });
      expect(deleteRecording).toHaveBeenCalledWith("file:///voice.wav");
      expect(send).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["cached", "ready"])(
    "stops waiting for %s Parakeet without replaying cancelled audio through Apple",
    async (state) => {
      vi.useFakeTimers();
      const abort = new AbortController();
      mocks.supported.mockReturnValue(true);
      mocks.status.mockResolvedValue({ state });
      mocks.load.mockReturnValue(new Promise(() => {}));
      mocks.parakeet.mockReturnValue(new Promise(() => {}));
      const transcriber = (await getLocalVoiceTranscriber("parakeet"))!;
      const prepared = await transcriber.prepare({ signal: new AbortController().signal });
      const pending = prepared.transcribe("file:///voice.wav", { signal: abort.signal });
      await vi.advanceTimersByTimeAsync(0);
      abort.abort();
      await expect(pending).rejects.toMatchObject({ code: "cancelled" });
      expect(mocks.prepare).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
  it.each(["off", "casual", "clean"] as const)(
    "applies %s on the device to plain speech and timed markup",
    async (cleanupStyle) => {
      mocks.prepare.mockResolvedValue("en-US");
      const raw = [
        { startMs: 10, endMs: 150, text: "Hmm," },
        { startMs: 300, endMs: 950, text: "Uh, Check the the iOS API." },
      ];
      mocks.transcribeSegments.mockResolvedValue(raw);
      mocks.transcribe.mockResolvedValue(raw.map((s) => s.text).join(" "));
      const expected =
        cleanupStyle === "off"
          ? "Hmm, Uh, Check the the iOS API."
          : cleanupStyle === "clean"
            ? "Check the iOS API."
            : "check the iOS API";
      const transcriber = (await getLocalVoiceTranscriber())!;
      const options = { cleanupStyle, signal: new AbortController().signal };
      const plain = await transcriber.prepare(options);
      expect(await plain.transcribe("file:///voice.m4a", options)).toBe(expected);
      const onSegments = vi.fn();
      const timed = await transcriber.prepare({ ...options, onSegments });
      expect(await timed.transcribe("file:///walk.m4a", options)).toBe(expected);
      expect(onSegments).toHaveBeenCalledWith(
        cleanupStyle === "off" ? raw : [{ startMs: 300, endMs: 950, text: expected }],
      );
    },
  );
  it.each([true, false])(
    "preserves the full Apple transcript with usable timing %s",
    async (timed) => {
      const segments = [
        { startMs: 200, endMs: 850, text: "First." },
        { startMs: 5_200, endMs: timed ? 6_100 : NaN, text: "Next." },
      ];
      mocks.transcribeSegments.mockResolvedValue(segments);
      const signal = new AbortController().signal;
      const onSegments = vi.fn();
      const transcriber = (await getLocalVoiceTranscriber())!;
      const prepared = await transcriber.prepare({ signal, onSegments });
      await expect(prepared.transcribe("file:///walk.m4a", { signal })).resolves.toBe(
        "First. Next.",
      );
      if (timed) expect(onSegments).toHaveBeenCalledWith(segments);
      else expect(onSegments).not.toHaveBeenCalled();
      expect(mocks.transcribe).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      case: "the app locale when the device list is unavailable",
      preferred: [],
      supported: ["en-US"],
      tried: ["en-US"],
    },
    {
      case: "a spoken language ahead of the English app locale",
      preferred: ["ko-KR", "en-US"],
      supported: ["ko-KR", "en-US"],
      tried: ["ko-KR"],
    },
    {
      case: "the next preferred language after an unsupported one",
      preferred: ["gsw-CH", "de-CH", "en-US"],
      supported: ["de-CH", "en-US"],
      tried: ["gsw-CH", "de-CH"],
    },
  ])("prepares $case", async ({ preferred, supported, tried }) => {
    useLanguages(preferred, "en-US");
    mocks.prepare.mockImplementation(async (candidate) => {
      if (!supported.includes(candidate)) return null;
      return candidate;
    });

    const locale = tried.at(-1)!;
    expect(await transcribeOnce()).toEqual({ text: "Hej världen.", locale });
    expect(mocks.prepare.mock.calls.map(([candidate]) => candidate)).toEqual(tried);
    expect(mocks.transcribe).toHaveBeenCalledWith("file:///voice.m4a", locale);
  });

  it("records while Apple prepares its speech model and transcribes once it is ready", async () => {
    const nativePrepare = Promise.withResolvers<string | null>();
    mocks.prepare.mockReturnValue(nativePrepare.promise);
    const dictation = createDictation();

    await dictation.controller.start();
    expect(dictation.recorder.record).toHaveBeenCalledOnce();
    expect(dictation.controller.currentState.phase).toBe("recording");

    const stopping = dictation.controller.stop();
    nativePrepare.resolve("sv-SE");
    await stopping;

    expect(mocks.transcribe).toHaveBeenCalledOnce();
    expect(dictation.commits).toEqual(["Hej världen."]);
    expect(dictation.deleted).toEqual(["file:///voice.m4a"]);
  });

  it.each(["cancel"] as const)(
    "discards early audio without a late commit after %s",
    async (ending) => {
      const nativePrepare = Promise.withResolvers<string | null>();
      mocks.prepare.mockReturnValue(nativePrepare.promise);
      const dictation = createDictation();
      await dictation.controller.start();

      let finishing: Promise<void> | undefined;
      const cancelled = ending === "cancel" || ending === "cancel after stop";
      if (ending.endsWith("after stop")) finishing = dictation.controller.stop();
      if (cancelled) {
        dictation.controller.cancel();
      } else {
        nativePrepare.reject(Object.assign(new Error("download failed"), { code: "Network" }));
      }
      await finishing;
      await dictation.ended;

      const next = createDictation();
      mocks.prepare.mockResolvedValue("sv-SE");
      await next.controller.start();
      expect(next.controller.currentState.phase).toBe("recording");
      expect(dictation.deleted).toEqual(["file:///voice.m4a"]);
      expect(mocks.transcribe).not.toHaveBeenCalled();
      await next.controller.stop();
      expect(next.commits).toEqual(["Hej världen."]);
      nativePrepare.resolve("sv-SE");

      expect(dictation.commits).toEqual([]);
      expect(dictation.recorder.stop).toHaveBeenCalled();
      expect(dictation.controller.currentState).toMatchObject(
        cancelled
          ? { phase: "idle" }
          : { phase: "error", error: "Voice transcription could not prepare this language." },
      );
    },
  );
});
