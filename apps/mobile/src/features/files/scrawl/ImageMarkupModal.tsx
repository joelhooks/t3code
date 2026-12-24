import { VoiceTranscriptionError } from "@t3tools/client-runtime/voice-input";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { File } from "expo-file-system";
import { Image } from "expo-image";
import { msg, part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  Dimensions,
  Linking,
  Modal,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type ViewInstance,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ComposerSurface } from "../../../components/ComposerSurface";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { IconButton } from "../../../components/ui/IconButton";
import { useReduceMotionEnabled } from "../../../lib/appState";
import { MOBILE_MOTION } from "../../../lib/designTokens";
import { rootNavigationRef } from "../../../lib/rootNavigation";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { useStableCallback } from "../../../lib/useStableCallback";
import {
  ComposerDictationError,
  ComposerDictationLevelPill,
} from "../../voice-input/ComposerDictationControl";
import { useGlobalVoiceInput } from "../../voice-input/VoiceInputProvider";
import { resolveVoiceComposerPresentation } from "../../voice-input/voiceInputPresentation";
import { createVoiceInputTarget } from "../../voice-input/voiceInputSession";
import { DictationMarkupMosaic } from "./DictationMarkupMosaic";
import { DictationMarkupOverlay } from "./DictationMarkupOverlay";
import { captureScrawlScreen, releaseScrawlCapture, type ScrawlCapture } from "./ScrawlCanvas";
import {
  createDictationMarkupStore,
  dictationMarkupStore,
  useDictationMarkupState,
  type DictationMarkupStore,
} from "./dictationMarkupStore";
import { attachMarkupToComposerDraft, composeDictationMarkup } from "./finalizeDictationMarkup";
import type { ImageMarkupRequest } from "./scrawlImageMarkupContext";

const SCRAWL_MAX_DURATION_MS = 5 * 60_000;

function deleteTempCapture(uri: string) {
  releaseScrawlCapture(uri);
  try {
    new File(uri).delete();
  } catch {
    // Already released or absent.
  }
}

function fitFrameSize(
  windowWidth: number,
  windowHeight: number,
  contentWidth: number,
  contentHeight: number,
) {
  const safeWinW = Math.max(1, windowWidth);
  const safeWinH = Math.max(1, windowHeight);
  if (
    !Number.isFinite(contentWidth) ||
    !Number.isFinite(contentHeight) ||
    contentWidth <= 0 ||
    contentHeight <= 0
  ) {
    return { width: safeWinW, height: safeWinH };
  }
  const scale = Math.min(safeWinW / contentWidth, safeWinH / contentHeight);
  return {
    width: Math.max(1, Math.round(contentWidth * scale)),
    height: Math.max(1, Math.round(contentHeight * scale)),
  };
}

function useImageFrameCapture(
  request: ImageMarkupRequest,
  frameRef: React.RefObject<ViewInstance | null>,
  frameSize: { readonly width: number; readonly height: number },
) {
  const handedOffRef = useRef(false);
  const frameSizeRef = useRef(frameSize);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- capture callback reads the latest fitted frame size
  useLayoutEffect(() => {
    frameSizeRef.current = frameSize;
  }, [frameSize]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release disposable native viewport captures if never handed to the markup store
  useEffect(
    () => () => {
      if (request.isTempCapture && !handedOffRef.current) {
        deleteTempCapture(request.uri);
      }
    },
    [request.isTempCapture, request.uri],
  );

  return useStableCallback(async (): Promise<ScrawlCapture> => {
    const size = frameSizeRef.current;
    if (request.isTempCapture && !handedOffRef.current) {
      const sizeBytes = Number(new File(request.uri).size);
      if (Number.isSafeInteger(sizeBytes) && sizeBytes > 0) {
        handedOffRef.current = true;
        return {
          uri: request.uri,
          width: size.width,
          height: size.height,
          sizeBytes,
        };
      }
    }
    const target = frameRef.current;
    if (!target) throw new Error("Image unavailable");
    return captureScrawlScreen(target, size, () => frameRef.current !== target);
  });
}

function ImageMarkupSurface(props: {
  readonly request: ImageMarkupRequest;
  readonly store: DictationMarkupStore;
  readonly canDraw: boolean;
  readonly canvasBottom: number;
  readonly captureAttempt?: number;
  readonly onCaptureError?: () => void;
  readonly onOverlayClose: () => void;
}) {
  const windowSize = useWindowDimensions();
  const reduceMotion = useReduceMotionEnabled();
  const frameRef = useRef<ViewInstance>(null);
  const [imageReady, setImageReady] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{
    readonly width: number;
    readonly height: number;
  } | null>(
    props.request.isTempCapture && props.request.width > 0 && props.request.height > 0
      ? { width: props.request.width, height: props.request.height }
      : null,
  );

  const frameSize = fitFrameSize(
    windowSize.width,
    windowSize.height,
    naturalSize?.width ?? props.request.width,
    naturalSize?.height ?? props.request.height,
  );
  const frameBottomMargin = Math.max(0, (windowSize.height - frameSize.height) / 2);
  const overlayCanvasBottom = Math.max(0, props.canvasBottom - frameBottomMargin);
  const capture = useImageFrameCapture(props.request, frameRef, frameSize);

  return (
    <View className="flex-1 items-center justify-center bg-black">
      <View
        ref={frameRef}
        collapsable={false}
        style={{ width: frameSize.width, height: frameSize.height }}
      >
        <Image
          source={{ uri: props.request.uri }}
          style={StyleSheet.absoluteFill}
          contentFit="fill"
          cachePolicy="none"
          transition={reduceMotion ? 0 : MOBILE_MOTION.adjust}
          onLoad={(event) => {
            if (!props.request.isTempCapture && event.source.width > 0 && event.source.height > 0) {
              setNaturalSize({ width: event.source.width, height: event.source.height });
            }
            setImageReady(true);
          }}
          onError={() => {
            props.onCaptureError?.();
          }}
        />
        {imageReady && props.canDraw ? (
          <DictationMarkupOverlay
            key={`${props.request.uri}:${props.captureAttempt ?? 0}`}
            store={props.store}
            tool="pen"
            canvasBottom={overlayCanvasBottom}
            capture={capture}
            onClose={props.onOverlayClose}
            {...(props.onCaptureError ? { onCaptureError: props.onCaptureError } : {})}
          />
        ) : null}
      </View>
    </View>
  );
}

function JoinedDictationImageMarkup(props: {
  readonly request: ImageMarkupRequest;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const reduceMotion = useReduceMotionEnabled();
  const voice = useGlobalVoiceInput();
  const markup = useDictationMarkupState(dictationMarkupStore);
  const controlsRef = useRef<ViewInstance>(null);
  const [canvasBottom, setCanvasBottom] = useState(Math.max(insets.bottom, 16) + 72);
  const [initialStrokeCount] = useState(() => dictationMarkupStore.getSnapshot().strokes.length);
  const onClose = useStableCallback(props.onClose);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hide the workspace overlay behind the modal so only the image surface records strokes
  useLayoutEffect(() => {
    dictationMarkupStore.closeOverlay();
  }, []);

  const stillJoined =
    voice.state.phase === "recording" &&
    !voice.rawAudio &&
    voice.ownerKey !== null &&
    markup.ownerKey === voice.ownerKey;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- close the modal automatically once the active dictation session stops or changes owner
  useEffect(() => {
    if (!stillJoined) onClose();
  }, [onClose, stillJoined]);

  const addedMarks = Math.max(0, markup.strokes.length - initialStrokeCount);
  const bottom = Math.max(insets.bottom, 12) + 14;

  const measureBottom = () => {
    controlsRef.current?.measureInWindow((_x, y, _width, height) => {
      if (height <= 0) return;
      const win = Dimensions.get("window");
      setCanvasBottom(Math.max(0, win.height - y + 6));
    });
  };

  return (
    <Modal
      visible
      animationType={reduceMotion ? "none" : "fade"}
      presentationStyle="fullScreen"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={onClose}
    >
      <View className="flex-1 bg-black">
        <ImageMarkupSurface
          request={props.request}
          store={dictationMarkupStore}
          canDraw={stillJoined}
          canvasBottom={canvasBottom}
          onOverlayClose={onClose}
        />

        <View
          pointerEvents="box-none"
          className="absolute inset-x-4 flex-row items-center justify-between"
          style={{ top: insets.top + 8 }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Done marking up image`}
            className="min-h-[44px] flex-row items-center gap-1.5 rounded-full border border-white/15 bg-black/70 px-4 active:opacity-70"
            onPress={onClose}
          >
            <SymbolView name="checkmark" size={14} tintColor="#ffffff" type="monochrome" />
            <AppText className="text-sm font-t3-semibold text-white">{gt`Done`}</AppText>
          </Pressable>
          {addedMarks > 0 ? (
            <View
              pointerEvents="none"
              className="rounded-full border border-white/15 bg-black/70 px-3 py-1.5"
            >
              <AppText className="text-xs font-t3-medium text-white">
                {gt`${plural(
                  { count: addedMarks },
                  {
                    one: part`${{ count: addedMarks }} mark`,
                    other: part`${{ count: addedMarks }} marks`,
                  },
                )}`}
              </AppText>
            </View>
          ) : null}
        </View>

        <View
          pointerEvents="box-none"
          className="absolute inset-x-3 items-center"
          style={{ bottom }}
        >
          <View ref={controlsRef} collapsable={false} onLayout={measureBottom}>
            <ComposerDictationLevelPill
              audioLevels={voice.audioLevels}
              phase={voice.state.phase}
              captureConfirmed={voice.captureConfirmed}
              statusLabel={resolveVoiceComposerPresentation(voice.state, m).statusLabel}
              onCancel={() => {
                voice.cancel();
                onClose();
              }}
              accessory={
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Stop voice input`}
                  hitSlop={{ top: 7, bottom: 7, left: 4, right: 7 }}
                  className="items-center justify-center rounded-full active:opacity-70"
                  style={{ width: 30, height: 30 }}
                  onPress={voice.stop}
                >
                  <SymbolView
                    name="stop.fill"
                    size={14}
                    tintColorClassName="accent-icon"
                    type="monochrome"
                  />
                </Pressable>
              }
            />
          </View>
        </View>
      </View>
    </Modal>
  );
}

function StandaloneImageMarkup(props: {
  readonly request: ImageMarkupRequest;
  readonly thread: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const reduceMotion = useReduceMotionEnabled();
  const voice = useGlobalVoiceInput();
  const draftKey = scopedThreadKey(props.thread.environmentId, props.thread.threadId);
  const ownerKey = `scrawl-image:${useId()}:${draftKey}`;
  const [store] = useState(() => {
    const next = createDictationMarkupStore();
    next.setCanCapture(true);
    next.beginSession(ownerKey);
    return next;
  });
  const markup = useDictationMarkupState(store);
  const [captureAttempt, setCaptureAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const controlsRef = useRef<ViewInstance>(null);
  const [canvasBottom, setCanvasBottom] = useState(Math.max(insets.bottom, 16) + 72);
  const saveAbortRef = useRef<AbortController | null>(null);
  const onClose = useStableCallback(props.onClose);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- marks voice owner focused while modal is visible and releases resources on close
  useLayoutEffect(() => {
    if (store.getSnapshot().ownerKey !== ownerKey) {
      store.setCanCapture(true);
      store.beginSession(ownerKey);
    }
    voice.session.setOwnerFocused(ownerKey, true);
    return () => {
      saveAbortRef.current?.abort();
      saveAbortRef.current = null;
      voice.session.cancel(ownerKey);
      voice.session.setOwnerFocused(ownerKey, false);
      store.clearSession();
    };
  }, [ownerKey, store, voice.session]);

  const ownsVoice = voice.ownerKey === ownerKey;
  const voiceState = ownsVoice
    ? voice.state
    : { phase: "idle" as const, error: null, errorAction: null };
  const voiceBusy = ownsVoice && voice.isBusy;
  const voiceAvailable = voiceBusy || (voice.isAvailable && !voice.isBusy);
  const active = voiceBusy || saving;
  const markCount = markup.strokes.length;
  const settings = voiceState.errorAction === "settings";
  const bottom = Math.max(insets.bottom, 12) + 14;

  const measureBottom = () => {
    controlsRef.current?.measureInWindow((_x, y, _width, height) => {
      if (height <= 0) return;
      const win = Dimensions.get("window");
      setCanvasBottom(Math.max(0, win.height - y + 6));
    });
  };

  const startNarration = () => {
    if (active) return;
    if (settings) {
      voice.session.cancel(ownerKey);
      void Linking.openSettings();
      return;
    }
    if (!voiceAvailable) {
      onClose();
      if (rootNavigationRef.isReady()) {
        rootNavigationRef.navigate("SettingsVoice");
      }
      return;
    }
    setNotice(null);
    void voice.session.start({
      ...createVoiceInputTarget(
        ownerKey,
        () => "",
        () => {},
        { start: 0, end: 0 },
      ),
      environmentId: props.thread.environmentId,
      label: props.request.name || gt`Image`,
      hasMarkup: () => store.hasMarksForOwner(ownerKey),
      finalizeTranscript: async (input) => {
        const message = await composeDictationMarkup({
          ...input,
          ownerKey,
          store,
          ...(props.request.name ? { imageName: props.request.name } : {}),
        }).catch((error: unknown) => {
          if (input.signal.aborted) throw error;
          throw new VoiceTranscriptionError({
            code: "transcription-failed",
            message: gt`Could not save your markup. Try again.`,
            cause: error,
          });
        });
        if (!message.attachment && !message.text.trim()) return null;
        const accepted = await attachMarkupToComposerDraft({
          draftKey,
          text: message.text,
          transcript: input.transcript,
          attachment: message.attachment,
          signal: input.signal,
        });
        if (!accepted) {
          throw new VoiceTranscriptionError({
            code: "transcription-failed",
            message: gt`Could not attach markup to this draft.`,
          });
        }
        onClose();
        return message.text;
      },
      timeline: { maxDurationMs: SCRAWL_MAX_DURATION_MS },
    });
  };

  const attachSilentMarkup = async () => {
    if (active || markCount === 0) return;
    const controller = new AbortController();
    saveAbortRef.current = controller;
    setSaving(true);
    setNotice(null);
    const finishSaving = () => {
      if (saveAbortRef.current === controller) saveAbortRef.current = null;
      setSaving(false);
    };
    const composeInput = {
      transcript: "",
      segments: [],
      durationMs: 0,
      signal: controller.signal,
      ownerKey,
      store,
      ...(props.request.name ? { imageName: props.request.name } : {}),
    };
    const outcome = await composeDictationMarkup(composeInput)
      .then((message) =>
        attachMarkupToComposerDraft({
          draftKey,
          text: message.text,
          attachment: message.attachment,
          signal: controller.signal,
        }).then((accepted) => (accepted ? ("attached" as const) : ("rejected" as const))),
      )
      .catch(() => "error" as const);
    finishSaving();
    if (controller.signal.aborted) return;
    if (outcome === "attached") {
      onClose();
      return;
    }
    setNotice(
      outcome === "rejected"
        ? gt`Could not attach markup to this draft.`
        : gt`Could not save your markup. Try again.`,
    );
    store.beginSession(ownerKey);
    setCaptureAttempt((count) => count + 1);
  };

  const handleDismiss = () => {
    if (saving) return;
    if (markCount === 0 && !voiceBusy) {
      onClose();
      return;
    }
    void Dialog.confirm({
      title: gt`Discard markup?`,
      confirmText: gt`Discard`,
      destructive: true,
      onConfirm: () => {
        if (saveAbortRef.current) return;
        voice.session.cancel(ownerKey);
        onClose();
      },
    });
  };

  return (
    <Modal
      visible
      animationType={reduceMotion ? "none" : "fade"}
      presentationStyle="fullScreen"
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={handleDismiss}
    >
      <View className="flex-1 bg-black">
        <ImageMarkupSurface
          request={props.request}
          store={store}
          canDraw={!saving}
          canvasBottom={canvasBottom}
          captureAttempt={captureAttempt}
          onCaptureError={() => setNotice(gt`Couldn’t capture the image. Try again.`)}
          onOverlayClose={handleDismiss}
        />

        <View
          pointerEvents="box-none"
          className="absolute inset-x-4 flex-row items-center justify-between"
          style={{ top: insets.top + 8 }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Cancel markup`}
            disabled={saving}
            className="size-[44px] items-center justify-center rounded-full border border-white/15 bg-black/70 active:opacity-70"
            onPress={handleDismiss}
          >
            <SymbolView name="xmark" size={16} tintColor="#ffffff" type="monochrome" />
          </Pressable>
          {markCount > 0 ? (
            <View
              pointerEvents="none"
              className="rounded-full border border-white/15 bg-black/70 px-3 py-1.5"
            >
              <AppText className="text-xs font-t3-medium text-white">
                {gt`${plural(
                  { count: markCount },
                  {
                    one: part`${{ count: markCount }} mark`,
                    other: part`${{ count: markCount }} marks`,
                  },
                )}`}
              </AppText>
            </View>
          ) : null}
        </View>

        <View
          pointerEvents="box-none"
          className="absolute inset-x-3 items-center gap-2"
          style={{ bottom }}
        >
          {notice ? (
            <View className="max-w-full flex-row items-center gap-2 rounded-2xl border border-border bg-card px-4 py-2">
              <AppText accessibilityRole="alert" className="shrink text-sm">
                {notice}
              </AppText>
              <IconButton
                minimumSize={44}
                icon="xmark"
                accessibilityLabel={gt`Dismiss`}
                onPress={() => setNotice(null)}
              />
            </View>
          ) : null}
          {voiceState.error ? (
            <View className="self-stretch">
              <ComposerDictationError
                floating
                error={voiceState.error}
                code={voiceState.errorCode}
                onDismiss={() => voice.session.cancel(ownerKey)}
              />
            </View>
          ) : null}
          <View ref={controlsRef} collapsable={false} onLayout={measureBottom}>
            {active ? (
              <ComposerDictationLevelPill
                audioLevels={voice.audioLevels}
                phase={voiceState.phase}
                captureConfirmed={ownsVoice && voice.captureConfirmed}
                statusLabel={
                  saving
                    ? m(msg("Saving…"))
                    : resolveVoiceComposerPresentation(voiceState, m).statusLabel
                }
                onCancel={saving ? undefined : () => voice.session.cancel(ownerKey)}
                accessory={
                  voiceBusy &&
                  (voiceState.phase === "preparing" || voiceState.phase === "recording") &&
                  !saving ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`Stop voice input`}
                      hitSlop={{ top: 7, bottom: 7, left: 4, right: 7 }}
                      className="items-center justify-center rounded-full active:opacity-70"
                      style={{ width: 30, height: 30 }}
                      onPress={() => {
                        if (voice.session.ownerKey === ownerKey) {
                          void voice.session.controller.stop();
                        }
                      }}
                    >
                      <SymbolView
                        name="stop.fill"
                        size={14}
                        tintColorClassName="accent-icon"
                        type="monochrome"
                      />
                    </Pressable>
                  ) : undefined
                }
              />
            ) : (
              <View className="flex-row items-center gap-2.5">
                <ComposerSurface
                  animateLayout={false}
                  style={{ borderRadius: 22, borderCurve: "circular", width: 44, height: 44 }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      settings
                        ? gt`Open microphone settings`
                        : !voiceAvailable
                          ? gt`Voice settings`
                          : gt`Record narration`
                    }
                    className="items-center justify-center rounded-full active:opacity-70"
                    style={{ width: 44, height: 44 }}
                    onPress={startNarration}
                  >
                    <SymbolView
                      name={settings || !voiceAvailable ? "gearshape" : "mic"}
                      size={20}
                      tintColorClassName="accent-icon"
                      type="monochrome"
                    />
                  </Pressable>
                </ComposerSurface>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Attach markup to draft`}
                  accessibilityState={{ disabled: markCount === 0 }}
                  disabled={markCount === 0}
                  className={
                    markCount > 0
                      ? "min-h-[44px] flex-row items-center gap-1.5 rounded-full bg-primary px-5 active:opacity-80"
                      : "min-h-[44px] flex-row items-center gap-1.5 rounded-full border border-white/15 bg-black/70 px-5 opacity-50"
                  }
                  onPress={() => void attachSilentMarkup()}
                >
                  <SymbolView
                    name="checkmark"
                    size={15}
                    tintColor={markCount > 0 ? undefined : "#ffffff"}
                    tintColorClassName={markCount > 0 ? "accent-primary-foreground" : undefined}
                    type="monochrome"
                  />
                  <AppText
                    className={
                      markCount > 0
                        ? "text-sm font-t3-semibold text-primary-foreground"
                        : "text-sm font-t3-semibold text-white"
                    }
                  >
                    {gt({ context: "verb, attaches image markup to draft" })`Attach`}
                  </AppText>
                </Pressable>
              </View>
            )}
          </View>
        </View>

        {markup.mosaicJob ? (
          <DictationMarkupMosaic key={markup.mosaicJob.id} job={markup.mosaicJob} />
        ) : null}
      </View>
    </Modal>
  );
}

export function ImageMarkupModal(props: {
  readonly request: ImageMarkupRequest;
  readonly joinedDictation: boolean;
  readonly onClose: () => void;
}) {
  if (props.joinedDictation) {
    return <JoinedDictationImageMarkup request={props.request} onClose={props.onClose} />;
  }
  if (!props.request.thread) {
    return null;
  }
  return (
    <StandaloneImageMarkup
      request={props.request}
      thread={props.request.thread}
      onClose={props.onClose}
    />
  );
}
