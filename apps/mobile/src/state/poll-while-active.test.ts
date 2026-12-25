import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { pollWhileActive } from "./poll-while-active";

const MINUTE = 60_000;

/** The Home summary as the app reads it: one poll while any list shows, none while covered. */
function setup() {
  let active = true;
  const listeners = new Set<() => void>();
  let lastReadAt: number | null = null;
  let reads = 0;
  let failing = false;
  return {
    show: () =>
      pollWhileActive({
        intervalMs: MINUTE,
        lastReadAt: () => lastReadAt,
        read: (nowMs) => {
          reads += 1;
          lastReadAt = failing ? null : nowMs;
        },
        isActive: () => active,
        subscribeActive: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      }),
    setActive(next: boolean) {
      active = next;
      if (next) for (const listener of listeners) listener();
    },
    fail: (next: boolean) => void (failing = next),
    /** Reads made since the last call. */
    taken: () => {
      const count = reads;
      reads = 0;
      return count;
    },
  };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("reads once a minute while shown and never while covered or in the background", () => {
  const app = setup();
  const cover = app.show();
  expect(app.taken(), "at once when first shown").toBe(1);
  vi.advanceTimersByTime(10 * MINUTE);
  expect(app.taken()).toBe(10);

  app.setActive(false);
  vi.advanceTimersByTime(10 * MINUTE);
  expect(app.taken(), "in the background").toBe(0);
  app.setActive(true);
  expect(app.taken(), "at once on return").toBe(1);

  cover();
  vi.advanceTimersByTime(10 * MINUTE);
  expect(app.taken(), "under a chat").toBe(0);
});

it("keeps a read younger than a minute when the list or the app comes back", () => {
  const app = setup();
  app.show()();
  expect(app.taken()).toBe(1);
  vi.advanceTimersByTime(20_000);
  app.show();
  app.setActive(false);
  app.setActive(true);
  expect(app.taken()).toBe(0);
  // Still on the minute of the read it kept, not a minute after coming back.
  vi.advanceTimersByTime(40_000);
  expect(app.taken()).toBe(1);

  app.fail(true);
  vi.advanceTimersByTime(MINUTE);
  app.taken();
  app.setActive(true);
  expect(app.taken(), "a failed read is retried on return").toBe(1);
});

it("reads an idle chat's watches every two minutes, and every 15 seconds once one can change", () => {
  vi.setSystemTime(0);
  let maxAgeMs = 2 * MINUTE;
  let lastReadAt: number | null = null;
  let reads = 0;
  const show = () =>
    pollWhileActive({
      intervalMs: 15_000,
      freshMs: 0,
      maxAgeMs: () => maxAgeMs,
      lastReadAt: () => lastReadAt,
      read: (nowMs) => {
        reads += 1;
        lastReadAt = nowMs;
      },
      isActive: () => true,
      subscribeActive: () => () => {},
    });
  const leave = show();
  vi.advanceTimersByTime(10 * MINUTE);
  expect(reads, "one on opening, then five in ten minutes").toBe(6);

  // Applies within the 15 seconds a chat with a watch waits, not after the two minutes.
  maxAgeMs = 15_000;
  vi.advanceTimersByTime(15_000);
  expect(reads).toBe(7);
  vi.advanceTimersByTime(MINUTE);
  expect(reads).toBe(11);

  leave();
  show();
  expect(reads, "opening a chat always reads").toBe(12);
});
