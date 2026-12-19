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

export function formatVoiceElapsed(seconds: number): string {
  const total = Math.floor(bounded(seconds, 0, Number.MAX_SAFE_INTEGER));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}
