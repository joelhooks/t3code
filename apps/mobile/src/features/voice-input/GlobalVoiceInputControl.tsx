import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { useGT, useMessages } from "gt-react-native";
import { useRef, type ReactNode } from "react";
import {
  Dimensions,
  Linking,
  Platform,
  Pressable,
  useWindowDimensions,
  View,
  type ViewInstance,
} from "react-native";
import Animated, { FadeIn, ReduceMotion } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { FullWindowOverlay } from "react-native-screens";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { useAndroidControlSizing } from "../../components/ui/useAndroidControlSizing";
import { CompactVoiceWaveform, ComposerDictationError } from "./ComposerDictationControl";
import { MarkupPenIcon } from "../files/scrawl/DictationMarkupOverlay";
import {
  dictationMarkupStore,
  useDictationMarkupState,
  type DictationMarkupAnchor,
} from "../files/scrawl/dictationMarkupStore";
import { useGlobalVoiceInput } from "./VoiceInputProvider";
import { resolveVoiceComposerPresentation } from "./voiceInputPresentation";

const PILL_HEIGHT = 36;
const ERROR_MAX_WIDTH = 280;
const IOS_BOTTOM_CHROME_CLEARANCE = 64;
const ENTERING = FadeIn.duration(180).reduceMotion(ReduceMotion.System);

export function GlobalVoiceInputControl(props: { readonly children: ReactNode }) {
  const voice = useGlobalVoiceInput();
  const resolveMessage = useMessages();
  const visible =
    resolveVoiceComposerPresentation(voice.state, resolveMessage).statusLabel !== null &&
    !voice.ownerFocused;
  const pill = visible ? <EdgeDictationPill /> : null;
  return (
    <>
      <View className="flex-1">{props.children}</View>
      {pill && Platform.OS === "ios" ? <FullWindowOverlay>{pill}</FullWindowOverlay> : pill}
    </>
  );
}

/**
 * While the draft being dictated into is off screen: its level and Stop, or a spinner while the
 * transcript is on its way. Tapping the level returns to the draft. An error names the draft and
 * offers retry and dismiss.
 */
function EdgeDictationPill() {
  const voice = useGlobalVoiceInput();
  const markup = useDictationMarkupState();
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const { fabClearance } = useAndroidControlSizing();
  const gt = useGT();
  const markupAnchorRef = useRef<ViewInstance>(null);
  const resolveMessage = useMessages();
  const presentation = resolveVoiceComposerPresentation(
    voice.state,
    resolveMessage,
    voice.rawAudio,
  );
  const phase = voice.state.phase;
  const isError = phase === "error";
  const openSettings = isError && voice.state.errorAction === "settings";
  const label = voice.label ?? gt({ context: "noun, the draft being dictated into" })`Draft`;
  const showMarkupButton =
    phase === "recording" &&
    !voice.rawAudio &&
    voice.ownerKey !== null &&
    markup.ownerKey === voice.ownerKey &&
    markup.canCapture &&
    !markup.overlayOpen;

  const bottom =
    Platform.OS === "android"
      ? insets.bottom + fabClearance + 16
      : Math.max(insets.bottom, 12) + IOS_BOTTOM_CHROME_CLEARANCE;

  if (isError && voice.state.errorCode === "no-speech") {
    return (
      <View pointerEvents="none" className="absolute inset-x-4 items-center" style={{ bottom }}>
        <ComposerDictationError
          floating
          error={voice.state.error}
          code={voice.state.errorCode}
          onDismiss={voice.cancel}
        />
      </View>
    );
  }

  return (
    <View pointerEvents="box-none" className="absolute inset-0">
      <View
        pointerEvents="box-none"
        className="absolute flex-row items-center gap-2"
        style={{ bottom, right: insets.right }}
      >
        {showMarkupButton ? (
          <View ref={markupAnchorRef} collapsable={false}>
            <Pressable
              accessibilityLabel={gt`Mark up screen`}
              accessibilityRole="button"
              hitSlop={4}
              className="items-center justify-center rounded-full border border-border bg-card shadow-md shadow-black/10 active:opacity-70"
              style={{ width: 52, height: 52, borderRadius: 26 }}
              onPress={() => {
                const ownerKey = voice.ownerKey;
                if (!ownerKey) return;
                const launch = (anchor: DictationMarkupAnchor | null) => {
                  dictationMarkupStore.openOverlay(ownerKey, anchor);
                };
                const node = markupAnchorRef.current;
                if (!node) {
                  launch(null);
                  return;
                }
                node.measureInWindow((x, y, measuredWidth, measuredHeight) => {
                  if (measuredWidth <= 0 || measuredHeight <= 0) {
                    launch(null);
                    return;
                  }
                  const win = Dimensions.get("window");
                  launch({
                    right: Math.max(0, win.width - (x + measuredWidth)),
                    bottom: Math.max(0, win.height - (y + measuredHeight)),
                    height: measuredHeight,
                  });
                });
              }}
            >
              <MarkupPenIcon size={21} colorClassName="text-foreground" />
            </Pressable>
          </View>
        ) : null}
        <Animated.View
          entering={ENTERING}
          className="flex-row items-center gap-1 overflow-hidden rounded-l-full border border-r-0 border-border bg-card pl-1 pr-1.5 shadow-md shadow-black/10"
          style={{
            height: PILL_HEIGHT,
            ...(isError
              ? { width: Math.min(width - insets.left - insets.right - 32, ERROR_MAX_WIDTH) }
              : null),
          }}
        >
          <Pressable
            accessibilityLabel={isError ? gt`Dismiss voice input error` : gt`Cancel dictation`}
            accessibilityRole="button"
            className="size-[30px] items-center justify-center active:opacity-70"
            onPress={voice.cancel}
          >
            <SymbolView
              name="xmark"
              size={13}
              tintColorClassName="accent-icon-muted"
              type="monochrome"
            />
          </Pressable>
          {isError ? (
            <>
              <Pressable
                accessibilityLabel={presentation.statusLabel ?? label}
                accessibilityRole="button"
                className="min-w-0 flex-1 justify-center self-stretch active:opacity-70"
                onPress={() => voice.session.openDraft()}
              >
                <Text className="text-xs text-danger-foreground" numberOfLines={1}>
                  {presentation.statusLabel}
                </Text>
              </Pressable>
              {voice.canRetry || openSettings ? (
                <Pressable
                  accessibilityLabel={
                    openSettings
                      ? gt`Open microphone settings`
                      : voice.rawAudio
                        ? gt`Retry`
                        : gt`Retry dictation`
                  }
                  accessibilityRole="button"
                  className="size-[30px] items-center justify-center active:opacity-70"
                  onPress={() => {
                    if (!openSettings) {
                      void voice.session.retry();
                      return;
                    }
                    voice.cancel();
                    void Linking.openSettings();
                  }}
                >
                  <SymbolView name="mic" size={16} tintColorClassName="accent-icon" />
                </Pressable>
              ) : null}
            </>
          ) : (
            <>
              {/* The level is the whole face of the pill; the draft it records into is its label. */}
              <Pressable
                accessibilityLabel={label}
                accessibilityRole="button"
                className="h-[30px] justify-center px-2 active:opacity-70"
                hitSlop={{ top: 6, bottom: 6, left: 6 }}
                onPress={() => voice.session.openDraft()}
              >
                <CompactVoiceWaveform audioLevels={voice.audioLevels} />
              </Pressable>
              {phase === "recording" ? (
                <Pressable
                  accessibilityLabel={gt`Stop voice input`}
                  accessibilityRole="button"
                  className="size-[30px] items-center justify-center active:opacity-70"
                  onPress={voice.stop}
                >
                  <SymbolView name="stop.fill" size={14} tintColorClassName="accent-icon" />
                </Pressable>
              ) : (
                <View
                  accessibilityLabel={presentation.statusLabel ?? undefined}
                  className="size-[30px] items-center justify-center"
                >
                  <AppActivityIndicator size="small" colorClassName="accent-icon-muted" />
                </View>
              )}
            </>
          )}
        </Animated.View>
      </View>
    </View>
  );
}
