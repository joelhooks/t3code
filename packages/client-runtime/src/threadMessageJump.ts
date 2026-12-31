// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- Clients call this from React handlers and store snapshots, outside an Effect runtime.
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ThreadJumpTarget } from "./state/threadJumpHistory.ts";

import {
  messageFoldRunId,
  threadFeedEntryMatchesSource,
  type ThreadFeedEntry,
  type ThreadFeedFoldDisplay,
  type ThreadFeedLatestRun,
} from "./work-log/threadFeed.ts";

// A palette message result or deep link opens its thread at that message.
// The thread screen reads the request while it shows that thread, and finishes it once
// the feed is there or the message cannot be found. Stale requests lapse even on a mounted screen.
const PENDING_JUMP_MS = 30_000;
let activation = 0;
let shownKey: string | undefined;
let pending: {
  readonly threadKey: string;
  readonly key: string;
  readonly at: number;
  readonly target: ThreadJumpTarget;
  readonly deepLink: boolean;
} | null = null;
const listeners = new Set<() => void>();
let scrollToEndCounter = 0;
const scrollToEndSeqByThread = new Map<string, number>();

function notify() {
  for (const listener of listeners) listener();
}

export function requestThreadDeepLinkJump(threadKey: string, target: ThreadJumpTarget): void {
  pending = { threadKey, key: String(++activation), target, deepLink: true, at: Date.now() };
  notify();
}

export function requestThreadMessageJump(threadKey: string, messageId: MessageId): void {
  pending = {
    threadKey,
    key: String(++activation),
    target: { kind: "message", messageId },
    deepLink: false,
    at: Date.now(),
  };
  notify();
}

export function pendingThreadJump(threadKey: string) {
  return pending?.threadKey === threadKey &&
    (shownKey === pending.key || Date.now() - pending.at < PENDING_JUMP_MS)
    ? pending
    : null;
}

export function watchThreadJump(
  threadKey: string,
  key: string,
  options: { waitingForHistory: boolean; onLinkExpired: () => void },
) {
  if (pending?.threadKey !== threadKey || pending.key !== key) return;
  shownKey = key;
  // History owns its no-progress deadline. Give the feed its own window to mount and scroll.
  const { deepLink, at } = pending;
  const timer =
    deepLink && options.waitingForHistory
      ? undefined
      : setTimeout(
          () => {
            if (finishThreadMessageJump(threadKey, key) && deepLink) options.onLinkExpired();
          },
          deepLink ? PENDING_JUMP_MS : Math.max(0, at + PENDING_JUMP_MS - Date.now()),
        );
  return () => {
    clearTimeout(timer);
    if (shownKey !== key) return;
    shownKey = undefined;
    // A remount in the same commit takes the pending jump over.
    queueMicrotask(() => {
      if (shownKey !== key) finishThreadMessageJump(threadKey, key);
    });
  };
}

export function pendingThreadMessageJump(threadKey: string): MessageId | null {
  const target = pendingThreadJump(threadKey)?.target;
  return target?.kind === "message" ? target.messageId : null;
}

export function finishThreadMessageJump(threadKey: string, key?: string): boolean {
  if (pending?.threadKey !== threadKey || (key !== undefined && pending.key !== key)) return false;
  pending = null;
  notify();
  return true;
}

export function requestThreadScrollToEnd(threadKey: string): void {
  scrollToEndCounter += 1;
  scrollToEndSeqByThread.set(threadKey, scrollToEndCounter);
  notify();
}

export function threadScrollToEndSeq(threadKey: string): number {
  return scrollToEndSeqByThread.get(threadKey) ?? 0;
}

export function subscribeThreadMessageJump(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** What a timeline does next to show the message or tool item a jump names. */
export function threadMessageJumpStep(input: {
  readonly sourceId: string;
  readonly feed: ReadonlyArray<ThreadFeedEntry>;
  readonly presented: ReadonlyArray<ThreadFeedEntry>;
  readonly latestRun: ThreadFeedLatestRun | null;
  /** The settings `presented` was built with. */
  readonly display: ThreadFeedFoldDisplay;
}) {
  const { sourceId, feed, presented, latestRun, display } = input;
  const entry = presented.find((row) => threadFeedEntryMatchesSource(row, sourceId));
  if (entry) return { _tag: "show", entry } as const;
  if (!feed.some((row) => threadFeedEntryMatchesSource(row, sourceId))) {
    return { _tag: "load" } as const;
  }
  const runId = messageFoldRunId(feed, sourceId, presented, latestRun, display);
  const fold = presented.find(
    (row): row is Extract<ThreadFeedEntry, { type: "run-fold" }> =>
      row.type === "run-fold" && row.runId === runId && !row.expanded,
  );
  return fold ? ({ _tag: "unfold", fold } as const) : ({ _tag: "hidden" } as const);
}
