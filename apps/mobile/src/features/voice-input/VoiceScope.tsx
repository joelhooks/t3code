import { formatVoiceElapsed, type VoiceInputPhase } from "@t3tools/client-runtime/voice-input";
import { memo, useEffect, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";

import { AppText } from "../../components/ui/AppText";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useReduceMotionEnabled } from "../../lib/appState";
import type { VoiceInputMeter } from "./voiceInputMetering";

export type VoiceWaveformProps = {
  readonly audioLevels: VoiceInputMeter;
  readonly phase: VoiceInputPhase;
};

const MIN_BAR_HEIGHT = 2;
const BAR_SPACING = 5;
const COMPACT_BAR_COUNT = 8;
const BAR_TIMING = {
  duration: 100,
  easing: Easing.out(Easing.quad),
  reduceMotion: ReduceMotion.System,
} as const;

const WaveformBar = memo(function WaveformBar(props: {
  readonly levels: SharedValue<readonly number[]>;
  readonly sampleIndex: number;
  readonly height: number;
  readonly color: string;
  readonly scaleFactor: number;
  readonly reduced: boolean;
}) {
  const { levels, sampleIndex, height, color, scaleFactor, reduced } = props;
  const animatedStyle = useAnimatedStyle(() => {
    const raw = levels.value[sampleIndex] ?? 0;
    const level = reduced ? Math.min(0.45, raw * 0.5) : raw * scaleFactor;
    const targetOpacity = 0.22 + level * 0.78;
    const targetScaleY = (MIN_BAR_HEIGHT + level * (height - MIN_BAR_HEIGHT)) / height;
    return {
      opacity: reduced ? targetOpacity : withTiming(targetOpacity, BAR_TIMING),
      transform: [{ scaleY: reduced ? targetScaleY : withTiming(targetScaleY, BAR_TIMING) }],
    };
  }, [height, reduced, sampleIndex, scaleFactor]);

  return (
    <Animated.View
      className="w-0.5 rounded-full"
      style={[{ height, backgroundColor: color }, animatedStyle]}
    />
  );
});

export function VoiceScope({
  audioLevels,
  phase,
  compact,
}: VoiceWaveformProps & { readonly compact?: boolean }) {
  const [width, setWidth] = useState(0);
  const reduced = useReduceMotionEnabled();
  const { colorScheme, colors } = useControlTheme();
  const dark = colorScheme === "dark";
  const processing = phase === "transcribing" || phase === "post-processing";
  const levels = useSharedValue<readonly number[]>(audioLevels.getSnapshot());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors meter snapshots into a Reanimated shared value so bars animate on the UI thread without React re-renders
  useEffect(() => {
    levels.set(audioLevels.getSnapshot());
    const unsubscribe = audioLevels.subscribe(() => {
      levels.set(audioLevels.getSnapshot());
    });
    return () => {
      unsubscribe();
    };
  }, [audioLevels, levels]);

  const color =
    phase === "preparing"
      ? colors["--color-foreground-muted"]
      : processing
        ? dark
          ? "#C7DBF7"
          : "#326499"
        : colors["--color-foreground"];
  const height = compact ? 14 : 20;
  const scaleFactor = phase === "preparing" ? 0 : processing ? 0.42 : 1;
  const sampleCount = audioLevels.getSnapshot().length;
  const barCount = compact
    ? COMPACT_BAR_COUNT
    : width > 0
      ? Math.max(1, Math.min(sampleCount, Math.floor(width / BAR_SPACING)))
      : 0;

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      className={
        compact
          ? "flex-row items-center gap-0.5"
          : "min-w-0 flex-1 flex-row items-center justify-between overflow-hidden"
      }
      style={{ height }}
      onLayout={compact ? undefined : (event) => setWidth(event.nativeEvent.layout.width)}
    >
      {Array.from({ length: barCount }, (_, index) => (
        <WaveformBar
          key={index}
          levels={levels}
          sampleIndex={sampleCount - barCount + index}
          height={height}
          color={color}
          scaleFactor={scaleFactor}
          reduced={reduced}
        />
      ))}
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
  if (phase === "preparing") return null;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="flex-row items-center gap-1"
    >
      {phase === "recording" ? (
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
