/**
 * Reads on an interval while the app is active, and at once when it starts or the app returns only
 * if the last read is older than the interval. Opening and leaving a screen, or glancing away from
 * the app, then costs no request. Returns a function that stops it.
 */
export function pollWhileActive(options: {
  readonly intervalMs: number;
  /** When the last read that still counts began, in epoch ms; null to read now. */
  readonly lastReadAt: () => number | null;
  readonly read: (nowMs: number) => void;
  readonly isActive: () => boolean;
  readonly subscribeActive: (onActive: () => void) => () => void;
}): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const next = () => {
    clearTimeout(timer);
    if (!options.isActive()) return;
    const now = Date.now();
    const last = options.lastReadAt();
    let wait = last === null ? 0 : last + options.intervalMs - now;
    // A clock set back must not postpone the read past one interval.
    if (wait <= 0 || wait > options.intervalMs) {
      options.read(now);
      wait = options.intervalMs;
    }
    timer = setTimeout(next, wait);
  };
  next();
  const unsubscribe = options.subscribeActive(next);
  return () => {
    clearTimeout(timer);
    unsubscribe();
  };
}
