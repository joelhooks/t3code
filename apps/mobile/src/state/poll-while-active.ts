/**
 * Reads on an interval while the app is active, and at once when it starts or the app returns
 * unless the last read is still fresh. Returns a function that stops it.
 */
export function pollWhileActive(options: {
  readonly intervalMs: number;
  /** A read younger than this is kept when the poll starts or the app returns; the interval if unset. */
  readonly freshMs?: number;
  /** Checked every interval: how old the last read may be before another. The interval if unset. */
  readonly maxAgeMs?: () => number;
  /** When the last read that still counts began, in epoch ms; null to read now. */
  readonly lastReadAt: () => number | null;
  readonly read: (nowMs: number) => void;
  readonly isActive: () => boolean;
  readonly subscribeActive: (onActive: () => void) => () => void;
}): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const readIfOlderThan = (maxAgeMs: number) => {
    clearTimeout(timer);
    if (!options.isActive()) return;
    const now = Date.now();
    const last = options.lastReadAt();
    const age = last === null ? maxAgeMs : now - last;
    // A clock set back makes the age negative; it must not postpone the read.
    const due = age >= maxAgeMs || age < 0;
    if (due) options.read(now);
    timer = setTimeout(
      () => readIfOlderThan(options.maxAgeMs?.() ?? options.intervalMs),
      due ? options.intervalMs : Math.min(options.intervalMs, maxAgeMs - age),
    );
  };
  const start = () => readIfOlderThan(options.freshMs ?? options.intervalMs);
  start();
  const unsubscribe = options.subscribeActive(start);
  return () => {
    clearTimeout(timer);
    unsubscribe();
  };
}
