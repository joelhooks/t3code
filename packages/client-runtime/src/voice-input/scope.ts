export type VoiceScopeLevel = {
  readonly roomDb: number;
  readonly peakDb: number;
  readonly energy: number;
};

export const INITIAL_VOICE_SCOPE_LEVEL: VoiceScopeLevel = { roomDb: -55, peakDb: -30, energy: 0 };

function bounded(value: number, min: number, max: number) {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;
}

/** Hex's DotScopeAutoLevel, for display only. Silence still advances both followers. */
export function advanceVoiceScope(
  previous: VoiceScopeLevel,
  decibels: number | undefined,
  elapsedMs: number,
): VoiceScopeLevel {
  const db = bounded(decibels ?? -120, -120, 0);
  const dt = Math.max(0, Number.isFinite(elapsedMs) ? elapsedMs : 0);
  const follow = (value: number, target: number, timeMs: number) =>
    value + (target - value) * (1 - Math.exp(-dt / timeMs));
  const room = bounded(previous.roomDb, -120, 0);
  const roomDb = follow(room, db, db < room ? 300 : 6000);
  const floor = Math.max(-60, roomDb);
  const lowest = floor + 16;
  const peak = bounded(previous.peakDb, -120, 16);
  const peakDb = Math.max(lowest, db > peak ? follow(peak, db, 40) : follow(peak, lowest, 3000));
  const low = Math.max(floor + 5, peakDb - 24);
  const energy = bounded((1.18 * (db - low)) / Math.max(peakDb - low, 1), 0, 1);
  return { roomDb, peakDb, energy };
}

export type VoiceScopeGeometry = {
  readonly primary: readonly number[];
  readonly secondary: readonly number[];
  readonly opacity: number;
};

/** One grid row per column. Only a shift in the sample history moves the envelope. */
export function projectVoiceScope(
  history: ArrayLike<number>,
  columns: number,
  rows: number,
  reducedMotion: boolean,
  processing = false,
): VoiceScopeGeometry {
  const count = Math.floor(bounded(columns, 0, 192));
  const center = (Math.floor(bounded(rows, 1, 21)) - 1) / 2;
  const primary: number[] = [];
  const secondary: number[] = [];
  let peak = 0;
  for (let i = 0; i < count; i++) {
    const sample = bounded(history[history.length - count + i] ?? 0, 0, 1);
    peak = Math.max(peak, sample);
    const x = i / Math.max(1, count - 1);
    const taper = Math.min(1, x / 0.15, (1 - x) / 0.15);
    const carrier = Math.sin(x * 4 * Math.PI);
    const amplitude = center * (processing ? 0.4 : 1) * (reducedMotion ? 0.65 : sample);
    const offset = carrier * amplitude * taper;
    primary.push(Math.round(center - offset));
    secondary.push(Math.round(center + 0.7 * offset));
  }
  const energy = reducedMotion ? bounded(history[history.length - 1] ?? 0, 0, 1) : peak;
  return { primary, secondary, opacity: 0.24 + 0.76 * energy };
}

export type VoiceRibbonPoint = {
  readonly x: number;
  readonly y: number;
};

export type VoiceRibbonGeometry = {
  readonly primary: readonly VoiceRibbonPoint[];
  readonly secondary: readonly VoiceRibbonPoint[];
  readonly primaryOpacity: number;
  readonly secondaryOpacity: number;
};

/** Two overlapping harmonic silk ribbons modulated by local speech energy. */
export function projectVoiceRibbon(
  history: ArrayLike<number>,
  width: number,
  height: number,
  phase: number,
  options: {
    readonly reducedMotion: boolean;
    readonly processing?: boolean;
    readonly preparing?: boolean;
    readonly compact?: boolean;
  },
): VoiceRibbonGeometry {
  const w = Math.max(0, Number.isFinite(width) ? width : 0);
  const h = Math.max(2, Number.isFinite(height) ? height : 2);
  if (w < 4) {
    return { primary: [], secondary: [], primaryOpacity: 0, secondaryOpacity: 0 };
  }

  const { reducedMotion, processing = false, preparing = false, compact = false } = options;
  const padX = compact ? 1.5 : 2.5;
  const usableW = Math.max(1, w - padX * 2);
  const midY = h / 2;
  const maxAmp = Math.max(2, h * 0.4);
  const pointCount = compact ? 15 : 29;
  const windowSize = compact ? 14 : 26;
  const len = history.length;

  let peak = 0;
  const startIdx = Math.max(0, len - windowSize);
  for (let i = startIdx; i < len; i++) {
    peak = Math.max(peak, bounded(history[i] ?? 0, 0, 1));
  }

  const activePhase = reducedMotion || preparing ? 0 : phase;
  const primary: VoiceRibbonPoint[] = [];
  const secondary: VoiceRibbonPoint[] = [];

  for (let k = 0; k < pointCount; k++) {
    const u = k / (pointCount - 1);
    const x = padX + u * usableW;
    const f = Math.max(0, len - windowSize) + u * Math.max(0, Math.min(len, windowSize) - 1);
    const i0 = Math.min(Math.max(0, len - 1), Math.floor(f));
    const i1 = Math.min(Math.max(0, len - 1), i0 + 1);
    const frac = f - i0;
    const localE =
      len > 0
        ? bounded(history[i0] ?? 0, 0, 1) * (1 - frac) + bounded(history[i1] ?? 0, 0, 1) * frac
        : 0;
    const blendedE = localE * 0.72 + peak * 0.28;
    const env = Math.pow(Math.sin(u * Math.PI), 1.2);
    const scale = preparing
      ? 0
      : processing
        ? 0.36
        : reducedMotion
          ? 0.4 * peak
          : peak > 0.005
            ? 0.2 + 0.8 * blendedE
            : 0;

    const pOffset = preparing ? 0 : -0.2;
    const sOffset = preparing ? 0 : 0.55;
    const yPrimary =
      midY + Math.sin(u * 2.4 * Math.PI + activePhase) * maxAmp * scale * env + pOffset;
    const ySecondary =
      midY +
      Math.sin(u * 3.4 * Math.PI + activePhase * 1.35 + 1.5) * maxAmp * 1.06 * scale * env +
      sOffset;

    primary.push({ x, y: yPrimary });
    secondary.push({ x, y: ySecondary });
  }

  const visibleEnergy = preparing ? 0 : processing ? 0.65 : peak;
  return {
    primary,
    secondary,
    primaryOpacity: 0.32 + 0.62 * visibleEnergy,
    secondaryOpacity: preparing ? 0 : 0.16 + 0.52 * visibleEnergy,
  };
}

/** Smooth C1 quadratic midpoint spline SVG path string for a ribbon point series. */
export function voiceRibbonSvgPath(points: readonly VoiceRibbonPoint[]): string {
  const first = points[0];
  if (!first) return "";
  if (points.length === 1) return `M ${first.x.toFixed(2)} ${first.y.toFixed(2)}`;
  const parts: string[] = [`M ${first.x.toFixed(2)} ${first.y.toFixed(2)}`];
  for (let i = 1; i < points.length - 1; i++) {
    const cur = points[i]!;
    const next = points[i + 1]!;
    const mx = (cur.x + next.x) / 2;
    const my = (cur.y + next.y) / 2;
    parts.push(`Q ${cur.x.toFixed(2)} ${cur.y.toFixed(2)} ${mx.toFixed(2)} ${my.toFixed(2)}`);
  }
  const last = points[points.length - 1]!;
  parts.push(`L ${last.x.toFixed(2)} ${last.y.toFixed(2)}`);
  return parts.join(" ");
}

export function formatVoiceElapsed(seconds: number): string {
  const total = Math.floor(bounded(seconds, 0, Number.MAX_SAFE_INTEGER));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}
