import type { MessageId } from "@t3tools/contracts/baseSchemas";

// A palette message result or ?message= deep link opens its thread at that message.
// The thread screen reads the request while it shows that thread, and finishes it once
// the feed is there or the message cannot be found. A request whose thread never showed
// lapses, so a later plain open does not jump, as on web.
const PENDING_JUMP_MS = 30_000;
let pending: {
  readonly threadKey: string;
  readonly messageId: MessageId;
  readonly at: number;
} | null = null;
let pendingPreview: {
  readonly threadKey: string;
  readonly attachmentId: string;
  readonly requestKey: string;
  readonly at: number;
} | null = null;
const listeners = new Set<() => void>();
let scrollToEndCounter = 0;
const scrollToEndSeqByThread = new Map<string, number>();

function notify() {
  for (const listener of listeners) listener();
}

export function requestThreadMessageJump(threadKey: string, messageId: MessageId): void {
  pending = { threadKey, messageId, at: Date.now() };
  notify();
}

/** The message this thread should open at, if a palette pick or deep link asked for one. */
export function pendingThreadMessageJump(threadKey: string): MessageId | null {
  return pending?.threadKey === threadKey && Date.now() - pending.at < PENDING_JUMP_MS
    ? pending.messageId
    : null;
}

export function finishThreadMessageJump(threadKey: string): void {
  if (pending?.threadKey !== threadKey) return;
  pending = null;
  notify();
}

export interface PendingThreadPreviewJump {
  readonly attachmentId: string;
  readonly requestKey: string;
}

export function requestThreadPreviewJump(
  threadKey: string,
  attachmentId: string,
  requestKey: string,
): void {
  pendingPreview = { threadKey, attachmentId, requestKey, at: Date.now() };
  notify();
}

/** The html_render attachment this thread should scroll to and open fullscreen once loaded. */
export function pendingThreadPreviewJump(threadKey: string): PendingThreadPreviewJump | null {
  return pendingPreview?.threadKey === threadKey && Date.now() - pendingPreview.at < PENDING_JUMP_MS
    ? pendingPreview
    : null;
}

export function finishThreadPreviewJump(threadKey: string, requestKey?: string): void {
  if (pendingPreview?.threadKey !== threadKey) return;
  if (requestKey !== undefined && pendingPreview.requestKey !== requestKey) return;
  pendingPreview = null;
  notify();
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
