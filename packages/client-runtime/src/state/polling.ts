// oxlint-disable effecttsgo/global-timers -- Atoms poll outside an Effect runtime.
let paused = false;
const due = new Set<() => void>();

/** A phone app that is off the screen can keep running, to read aloud for one, with nobody to poll for. */
export function setPollingPaused(next: boolean): void {
  paused = next;
  if (paused) return;
  const waiting = [...due];
  due.clear();
  for (const run of waiting) run();
}

/** For a poll that keeps its own interval. */
export const isPollingPaused = () => paused;

/** One wait of a poll. If it ends while polling is paused, `run` waits for the return. */
export function schedulePoll(run: () => void, intervalMs: number): () => void {
  const timer = setTimeout(() => {
    if (paused) due.add(run);
    else run();
  }, intervalMs);
  return () => {
    clearTimeout(timer);
    due.delete(run);
  };
}
