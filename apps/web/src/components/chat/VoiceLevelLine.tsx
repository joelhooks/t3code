import { projectVoiceScope, type VoiceInputPhase } from "@t3tools/client-runtime/voice-input";
import { useEffect, useRef } from "react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { observeResize } from "~/lib/observeResize";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";

export function VoiceLevelLine(props: {
  subscribe?: ((listener: () => void) => () => void) | undefined;
  history: Float32Array;
  phase?: VoiceInputPhase;
  compact?: boolean;
  className?: string;
}) {
  const { subscribe, history, phase = "recording", compact } = props;
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  const view = useOwnerWindow();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- draw the mutable history on audio, size and theme changes outside React
  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    const processing = phase === "transcribing" || phase === "post-processing";
    const rows = compact ? 5 : 7;
    const radius = compact ? 0.9 : 1.05;
    let color = view.getComputedStyle(canvas).color;
    const draw = () => {
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      const scale = view.devicePixelRatio || 1;
      if (
        canvas.width !== Math.round(width * scale) ||
        canvas.height !== Math.round(height * scale)
      ) {
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(height * scale);
      }
      context.setTransform(scale, 0, 0, scale, 0, 0);
      context.clearRect(0, 0, width, height);
      context.fillStyle = color;
      const geometry = projectVoiceScope(
        history,
        width / (compact ? 3 : 3.5),
        rows,
        reduced,
        processing,
      );
      const trace = (points: readonly number[], opacity: number) => {
        context.globalAlpha = geometry.opacity * opacity;
        context.beginPath();
        for (const [index, row] of points.entries()) {
          const x = ((index + 0.5) * width) / points.length;
          const y = radius + (row * (height - 2 * radius)) / (rows - 1);
          context.moveTo(x + radius, y);
          context.arc(x, y, radius, 0, 2 * Math.PI);
        }
        context.fill();
      };
      trace(geometry.secondary, 0.42);
      trace(geometry.primary, 1);
    };
    draw();
    const unobserve = observeResize(canvas, draw);
    const theme = new MutationObserver(() => {
      const next = view.getComputedStyle(canvas).color;
      if (color === next) return;
      color = next;
      draw();
    });
    theme.observe(canvas.ownerDocument.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme-id"],
    });
    const unsubscribe = subscribe?.(draw);
    return () => {
      unsubscribe?.();
      unobserve();
      theme.disconnect();
    };
  }, [compact, history, phase, reduced, subscribe, view]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      className={cn(
        "block min-w-0",
        phase === "preparing"
          ? "text-muted-foreground"
          : phase === "transcribing" || phase === "post-processing"
            ? "text-voice-processing"
            : "text-voice-scope",
        props.className,
      )}
    />
  );
}
