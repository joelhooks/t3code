// oxlint-disable effecttsgo/global-date -- Atom subscriptions run outside an Effect runtime.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { threadKey } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { schedulePoll } from "./polling.ts";
import { isThreadRunWorking } from "./threadInbox.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

// A reconnect after a long absence can report many finished threads at once.
const MAX_IDLE_PAGES_PER_UPDATE = 8;

interface PageSaves {
  readonly waitMs: number;
  /** Of the threads that finished during the wait, besides the one opened last. */
  readonly newest: number;
}

/**
 * A phone comes back often, and each return can report everything that finished meanwhile. Those
 * pages must not compete with what the person came for, and most are never read offline: the rest
 * load when they are opened.
 */
export const PHONE_PAGE_SAVES: PageSaves = { waitMs: 10_000, newest: 2 };

// Opened this recently, a thread is one the person is likely to go back to.
const OPENED_LATELY_MS = 30 * 60_000;
// A wait this late means the app slept or was off the screen, and the person has just come back.
const SLEPT_MS = 1_000;

type ListedThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "settledOverride" | "lastVisitedAt"
> &
  Parameters<typeof isThreadRunWorking>[0] &
  Parameters<typeof effectiveSnoozed>[0];

interface SeenThread {
  readonly environmentId: EnvironmentId;
  readonly working: boolean;
  readonly runId: string | null;
  readonly finished: boolean;
}

const isWorthKeeping = (thread: ListedThread, now: string) =>
  !isThreadRunWorking(thread) &&
  thread.settledOverride !== "settled" &&
  !effectiveSnoozed(thread, { now });
const finishedAt = (thread: ListedThread) => thread.latestRun?.completedAt ?? "";
const newestFirst = (threads: ReadonlyArray<ListedThread>) =>
  [...threads].sort((left, right) => finishedAt(right).localeCompare(finishedAt(left)));
const refOf = (thread: ListedThread): ScopedThreadRef => ({
  environmentId: thread.environmentId,
  threadId: thread.id,
});

/** The thread opened last goes first, then the newest `limit` others. */
function pagesWorthSaving(
  finished: ReadonlyArray<ListedThread>,
  limit: number,
  nowMs: number,
): ReadonlyArray<ScopedThreadRef> {
  const openedAt = (thread: ListedThread) => Date.parse(thread.lastVisitedAt ?? "");
  const opened = finished
    .filter((thread) => nowMs - openedAt(thread) < OPENED_LATELY_MS)
    .sort((left, right) => openedAt(right) - openedAt(left))[0];
  const newest = newestFirst(finished.filter((thread) => thread !== opened)).slice(0, limit);
  return (opened === undefined ? newest : [opened, ...newest]).map(refOf);
}

/**
 * The listed threads that stopped working since `seen`, newest first, and the next `seen`.
 * An environment's first rows are never returned: at launch that is every row. A finished row that
 * joins them later started and finished since, and one that leaves the list keeps its last state.
 */
export function threadsThatWentIdle(
  seen: ReadonlyMap<string, SeenThread>,
  threads: ReadonlyArray<ListedThread>,
  now: string,
): {
  readonly seen: ReadonlyMap<string, SeenThread>;
  readonly idle: ReadonlyArray<ScopedThreadRef>;
} {
  const next = new Map(seen);
  const listed = new Set(Array.from(seen.values(), (thread) => thread.environmentId));
  const idle: ListedThread[] = [];
  for (const thread of threads) {
    const key = threadKey({ environmentId: thread.environmentId, threadId: thread.id });
    // A guest request leaves the run going, so its finish must still save the page.
    const working = isThreadRunWorking(thread);
    const runId = thread.latestRun?.runId ?? null;
    const finished = (thread.latestRun?.completedAt ?? null) !== null;
    const previous = seen.get(key);
    next.set(key, { environmentId: thread.environmentId, working, runId, finished });
    if (working) continue;
    // A run can start, or resume from a pause, and finish between two updates.
    const unchanged =
      previous === undefined
        ? !finished || !listed.has(thread.environmentId)
        : !previous.working && previous.runId === runId && previous.finished === finished;
    if (unchanged) continue;
    if (isWorthKeeping(thread, now)) idle.push(thread);
  }
  return { seen: next, idle: newestFirst(idle).map(refOf) };
}

/**
 * Calls `save` for listed threads as they stop working, whatever screen shows, so a latest page is
 * on the device before the user opens it: at once for the newest of each update, or as `saves`
 * says. Returns the stop.
 */
export function startIdleThreadPageSaver(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  /** The rows a thread list can show: no archived rows and no subagents shown under a parent. */
  readonly threadsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  readonly save: (ref: ScopedThreadRef) => void;
  readonly saves?: PageSaves;
}): () => void {
  const { saves } = input;
  let seen: ReadonlyMap<string, SeenThread> = new Map();
  let rows: ReadonlyArray<EnvironmentThreadShell> = [];
  const waiting = new Set<string>();
  let stopWaiting: (() => void) | undefined;

  const wait = (waitMs: number, newest: number) => {
    const dueAt = Date.now() + waitMs;
    stopWaiting = schedulePoll(() => {
      const nowMs = Date.now();
      if (nowMs - dueAt > SLEPT_MS) return wait(waitMs, newest);
      stopWaiting = undefined;
      const now = new Date(nowMs).toISOString();
      const finished = rows.filter(
        (thread) =>
          waiting.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id })) &&
          isWorthKeeping(thread, now),
      );
      waiting.clear();
      for (const ref of pagesWorthSaving(finished, newest, nowMs)) input.save(ref);
    }, waitMs);
  };
  const update = (listed: ReadonlyArray<EnvironmentThreadShell>) => {
    // Streaming updates one row at a time, and a row that kept its object is already in `seen`.
    const threads = listed.filter((thread, index) => thread !== rows[index]);
    rows = listed;
    if (threads.length === 0) return;
    const result = threadsThatWentIdle(seen, threads, new Date().toISOString());
    seen = result.seen;
    if (saves === undefined) {
      for (const ref of result.idle.slice(0, MAX_IDLE_PAGES_PER_UPDATE)) input.save(ref);
      return;
    }
    for (const ref of result.idle) waiting.add(threadKey(ref));
    if (waiting.size > 0 && stopWaiting === undefined) wait(saves.waitMs, saves.newest);
  };
  const unsubscribe = input.registry.subscribe(input.threadsAtom, update, { immediate: true });
  return () => {
    stopWaiting?.();
    unsubscribe();
  };
}
