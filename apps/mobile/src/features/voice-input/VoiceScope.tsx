import {
  formatVoiceElapsed,
  projectVoiceScope,
  type VoiceInputPhase,
} from "@t3tools/client-runtime/voice-input";
import { useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import Svg, { Path } from "react-native-svg";

import { AppText } from "../../components/ui/AppText";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useReduceMotionEnabled } from "../../lib/appState";
import type { VoiceInputMeter } from "./voiceInputMetering";

export type VoiceWaveformProps = {
  readonly audioLevels: VoiceInputMeter;
  readonly phase: VoiceInputPhase;
};

export function VoiceScope({
  audioLevels,
  phase,
  compact,
}: VoiceWaveformProps & { readonly compact?: boolean }) {
  const history = useSyncExternalStore(audioLevels.subscribe, audioLevels.getSnapshot);
  const [width, setWidth] = useState(0);
  const reduced = useReduceMotionEnabled();
  const { colorScheme, colors } = useControlTheme();
  const dark = colorScheme === "dark";
  const processing = phase === "transcribing" || phase === "post-processing";
  const stroke =
    phase === "preparing"
      ? colors["--color-foreground-muted"]
      : processing
        ? dark
          ? "#C7DBF7"
          : "#326499"
        : dark
          ? "#F5F0E3"
          : "#403B32";
  const height = compact ? 14 : 20;
  const rows = compact ? 5 : 7;
  const diameter = compact ? 1.8 : 2.1;
  const geometry = projectVoiceScope(
    history,
    width / (compact ? 3 : 3.5),
    rows,
    reduced,
    processing,
  );
  const path = (trace: readonly number[]) =>
    trace
      .map((row, index) => {
        const x = ((index + 0.5) * width) / trace.length;
        const y = diameter / 2 + (row * (height - diameter)) / (rows - 1);
        return `M${x.toFixed(2)} ${y.toFixed(2)}h0.01`;
      })
      .join("");

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      className={compact ? "w-12" : "min-w-0 flex-1"}
      style={{ height }}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      {width > 0 ? (
        <Svg
          width={width}
          height={height}
          stroke={stroke}
          strokeWidth={diameter}
          strokeLinecap="round"
          fill="none"
        >
          <Path d={path(geometry.secondary)} opacity={geometry.opacity * 0.42} />
          <Path d={path(geometry.primary)} opacity={geometry.opacity} />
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
