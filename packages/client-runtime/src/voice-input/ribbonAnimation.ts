import type { VoiceInputPhase } from "./controller.ts";

const TWEEN_DURATION_MS = 85;
const MIN_PHASE_STEP = 0.08;
const ENERGY_PHASE_STEP = 0.48;

export type VoiceRibbonFrame = {
  readonly history: readonly number[];
  readonly phase: number;
};

export function observeVoiceRibbon(
  meter: {
    readonly getSnapshot: () => readonly number[] | Float32Array;
    readonly subscribe?: ((listener: () => void) => () => void) | undefined;
  },
  phase: VoiceInputPhase,
  reduced: boolean,
  render: (frame: VoiceRibbonFrame) => void,
  view: {
    requestAnimationFrame(callback: () => void): number;
    cancelAnimationFrame(id: number): void;
    performance: { now(): number };
  } = globalThis,
) {
  // The secondary ribbon reaches 7.4 samples back. Copy the visible tail before the web meter shifts it in place.
  const read = () => Array.from(meter.getSnapshot().slice(-9));
  let from = { history: read(), phase: 0 };
  let to = from;
  let start = view.performance.now();
  let raf: number | null = null;
  render(to);

  function interpolate(t: number) {
    if (t >= 1) return to;
    const eased = 1 - (1 - t) ** 2;
    return {
      history: to.history.map((value, i) => {
        const prev = from.history[i] ?? 0;
        return prev + (value - prev) * eased;
      }),
      phase: from.phase + (to.phase - from.phase) * t,
    };
  }

  function tick() {
    const now = view.performance.now();
    if (phase === "preparing") {
      to = { history: to.history, phase: to.phase + Math.min(50, now - start) * 0.0024 };
      start = now;
      render(to);
      raf = view.requestAnimationFrame(tick);
      return;
    }
    const t = (now - start) / TWEEN_DURATION_MS;
    render(interpolate(t));
    raf = t < 1 ? view.requestAnimationFrame(tick) : null;
  }

  function onSample() {
    const history = read();
    const live = history.at(-1) ?? 0;
    if (live < 0.03 && history.every((x) => x < 0.03) && to.history.every((x) => x < 0.03)) return;
    if (reduced) {
      to = { history, phase: 0 };
      render(to);
      return;
    }
    const now = view.performance.now();
    from = raf === null ? to : interpolate((now - start) / TWEEN_DURATION_MS);
    to = {
      history,
      phase: from.phase + (live > 0.03 ? MIN_PHASE_STEP + live * ENERGY_PHASE_STEP : 0),
    };
    start = now;
    raf ??= view.requestAnimationFrame(tick);
  }

  if (phase === "preparing" && !reduced) raf = view.requestAnimationFrame(tick);
  const unsubscribe = phase === "recording" ? meter.subscribe?.(onSample) : undefined;
  return () => {
    unsubscribe?.();
    if (raf !== null) view.cancelAnimationFrame(raf);
  };
}
