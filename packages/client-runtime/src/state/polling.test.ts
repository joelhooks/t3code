import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { schedulePoll, setPollingPaused } from "./polling.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  setPollingPaused(false);
  vi.useRealTimers();
});

it("holds polls while paused and catches up once on return", () => {
  const overdue = vi.fn();
  const cancelled = vi.fn();
  const later = vi.fn();
  schedulePoll(overdue, 5_000);
  const cancel = schedulePoll(cancelled, 5_000);
  schedulePoll(later, 60_000);
  setPollingPaused(true);
  vi.advanceTimersByTime(30_000);
  expect(overdue).not.toHaveBeenCalled();
  cancel();
  setPollingPaused(false);
  expect(overdue).toHaveBeenCalledTimes(1);
  expect(cancelled).not.toHaveBeenCalled();
  expect(later).not.toHaveBeenCalled();
  vi.advanceTimersByTime(30_000);
  expect(later).toHaveBeenCalledTimes(1);
  expect(overdue).toHaveBeenCalledTimes(1);
});
