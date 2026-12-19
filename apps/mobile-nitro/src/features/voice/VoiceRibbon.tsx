import {
  observeVoiceRibbon,
  projectVoiceRibbon,
  type VoiceInputPhase,
  type VoiceRibbonPoint,
} from "@t3tools/client-runtime/voice-input";
import { View, type ViewRef } from "nitro-ui-renderer";
import { useEffect, useRef } from "react";
import { useTheme } from "../../ui/theme.ts";
import { globalVoiceSession } from "./voiceSession.ts";

const HEIGHT = 22;

// Nitro has no path primitive. Transform fixed segments instead of rasterizing a new SVG per frame.
function drawSegments(segments: readonly (ViewRef | null)[], points: readonly VoiceRibbonPoint[]) {
  for (let i = 0; i < points.length - 1; i++) {
    const segment = segments[i];
    if (!segment) continue;
    const a = points[i]!;
    const b = points[i + 1]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    segment.setTranslation(0, (a.y + b.y - HEIGHT) / 2, 0);
    segment.setScale((Math.hypot(dx, dy) + 1) / dx, 1, 1);
    segment.setRotation((Math.atan2(dy, dx) * 180) / Math.PI);
  }
}

export function VoiceRibbon({ phase, width }: { phase: VoiceInputPhase; width: number }) {
  const theme = useTheme();
  const preparing = phase === "preparing";
  const processing = phase === "transcribing" || phase === "post-processing";
  const primary = useRef<ViewRef>(null);
  const secondary = useRef<ViewRef>(null);
  const primarySegments = useRef<(ViewRef | null)[]>([]);
  const secondarySegments = useRef<(ViewRef | null)[]>([]);

  useEffect(
    () =>
      observeVoiceRibbon(globalVoiceSession.audioLevels, phase, false, (frame) => {
        const ribbon = projectVoiceRibbon(frame.history, width, HEIGHT, frame.phase, {
          preparing,
          processing,
          reducedMotion: false,
        });
        if (primary.current) primary.current.opacity = ribbon.primaryOpacity;
        if (secondary.current) secondary.current.opacity = ribbon.secondaryOpacity;
        drawSegments(primarySegments.current, ribbon.primary);
        if (ribbon.secondaryOpacity > 0) drawSegments(secondarySegments.current, ribbon.secondary);
      }),
    [phase, preparing, processing, width],
  );

  const points = projectVoiceRibbon([], width, HEIGHT, 0, { reducedMotion: false }).primary;
  const segments = (refs: typeof primarySegments, color: string, stroke: number) =>
    points.slice(1).map((point, index) => {
      const left = points[index]!.x;
      return (
        <View
          key={left}
          ref={(view) => {
            refs.current[index] = view;
          }}
          layout={{
            position: "absolute",
            left,
            top: (HEIGHT - stroke) / 2,
            width: point.x - left,
            height: stroke,
          }}
          style={{ background: color, cornerRadius: stroke / 2 }}
        />
      );
    });

  return (
    <View layout={{ width, height: HEIGHT }}>
      <View ref={secondary} layout={{ position: "absolute", width, height: HEIGHT }}>
        {segments(secondarySegments, processing ? theme.muted : theme.primary, 1.45)}
      </View>
      <View ref={primary} layout={{ position: "absolute", width, height: HEIGHT }}>
        {segments(
          primarySegments,
          preparing ? theme.muted : processing ? theme.primary : theme.foreground,
          1.65,
        )}
      </View>
    </View>
  );
}
