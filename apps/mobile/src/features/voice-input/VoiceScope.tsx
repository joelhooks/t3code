import {
  formatVoiceElapsed,
  observeVoiceRibbon,
  projectVoiceRibbon,
  voiceRibbonSvgPath,
  type VoiceInputPhase,
  type VoiceInputMeter,
} from "@t3tools/client-runtime/voice-input";
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import Svg, { Path } from "react-native-svg";

import { AppText } from "../../components/ui/AppText";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useReduceMotionEnabled } from "../../lib/appState";

export type VoiceWaveformProps = {
  readonly audioLevels: VoiceInputMeter;
  readonly phase: VoiceInputPhase;
};

const COMPACT_WIDTH = 38;

export function VoiceScope({
  audioLevels,
  phase,
  compact,
}: VoiceWaveformProps & { readonly compact?: boolean }) {
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const reduced = useReduceMotionEnabled();
  const { colors } = useControlTheme();
  const preparing = phase === "preparing";
  const processing = phase === "transcribing" || phase === "post-processing";

  const width = compact ? COMPACT_WIDTH : measuredWidth;
  const height = compact ? 14 : 22;

  const primaryColor = preparing
    ? colors["--color-foreground-muted"]
    : processing
      ? colors["--color-primary"]
      : colors["--color-foreground"];

  const secondaryColor = processing
    ? colors["--color-foreground-muted"]
    : colors["--color-primary"];
  const primaryStroke = compact ? 1.35 : 1.65;
  const secondaryStroke = compact ? 1.15 : 1.45;

  const primary = useRef<Path>(null);
  const secondary = useRef<Path>(null);

  // Speech redraws the ribbon on every display frame. React would re-render the whole SVG tree each
  // time, so frames go straight to the two paths.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- draws the external audio meter into the native paths
  useLayoutEffect(() => {
    if (width <= 0) return;
    let secondaryShown = true;
    return observeVoiceRibbon(audioLevels, phase, reduced, (frame) => {
      const ribbon = projectVoiceRibbon(frame.history, width, height, frame.phase, {
        reducedMotion: reduced,
        processing,
        preparing,
        compact: compact === true,
      });
      primary.current?.setNativeProps({
        d: voiceRibbonSvgPath(ribbon.primary),
        strokeOpacity: ribbon.primaryOpacity,
      });
      const showSecondary = ribbon.secondaryOpacity > 0;
      if (showSecondary || secondaryShown) {
        secondary.current?.setNativeProps({
          d: voiceRibbonSvgPath(ribbon.secondary),
          strokeOpacity: ribbon.secondaryOpacity,
        });
      }
      secondaryShown = showSecondary;
    });
  }, [audioLevels, phase, reduced, width, height, processing, preparing, compact]);

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      className={compact ? "justify-center" : "min-w-0 flex-1 justify-center overflow-hidden"}
      style={compact ? { width, height } : { height }}
      onLayout={compact ? undefined : (event) => setMeasuredWidth(event.nativeEvent.layout.width)}
    >
      {width > 0 ? (
        <Svg width={width} height={height}>
          <Path
            ref={secondary}
            d="M 0 0"
            strokeOpacity={0}
            stroke={secondaryColor}
            strokeWidth={secondaryStroke}
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
          />
          <Path
            ref={primary}
            d="M 0 0"
            strokeOpacity={0}
            stroke={primaryColor}
            strokeWidth={primaryStroke}
            strokeLinecap="round"
            strokeLinejoin="round"
            fill="none"
          />
        </Svg>
      ) : null}
    </View>
  );
}

export function VoiceClock({
  audioLevels,
  phase,
  captureConfirmed,
}: VoiceWaveformProps & {
  readonly captureConfirmed: boolean;
}) {
  const seconds = useSyncExternalStore(audioLevels.subscribeClock, audioLevels.getSeconds);
  const { colorScheme, colors } = useControlTheme();
  const dot = captureConfirmed
    ? colorScheme === "dark"
      ? "#FF665B"
      : "#D43B31"
    : colors["--color-foreground-muted"];
  const preparing = phase === "preparing";
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="flex-row items-center gap-1"
      style={preparing ? { opacity: 0.42 } : undefined}
    >
      {phase === "recording" || preparing ? (
        <View className="size-[5px] rounded-full" style={{ backgroundColor: dot }} />
      ) : null}
      <AppText
        className="min-w-[38px] font-mono text-2xs tabular-nums"
        style={{ fontWeight: "500" }}
        maxFontSizeMultiplier={1.2}
        numberOfLines={1}
      >
        {formatVoiceElapsed(seconds)}
      </AppText>
    </View>
  );
}
