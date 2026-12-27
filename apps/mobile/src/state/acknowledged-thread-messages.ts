import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { threadHasCaughtUpTo } from "@t3tools/client-runtime/state/threads";
import { threadOutboxManager } from "./thread-outbox";
import type { AcknowledgedThreadMessage, QueuedThreadMessage } from "./thread-outbox-model";
import { environmentThreadDetails } from "./threads";

// Keep acknowledged rows until the thread catches up; command receipts can precede messages.
export const acknowledgedThreadMessagesAtom = Atom.make<ReadonlyArray<AcknowledgedThreadMessage>>(
  [],
).pipe(Atom.keepAlive);

// Peeks at a thread only when something already has it in the registry: reading
// it through the registry would open a snapshot load and a live stream of its own.
export function peekMountedThread({ environmentId, threadId }: ScopedThreadRef) {
  const stateAtom = environmentThreadDetails.stateAtom({ environmentId, threadId });
  const loaded: Option.Option<Atom.Type<typeof stateAtom>> =
    appAtomRegistry.getNodes().get(stateAtom)?.valueOption() ?? Option.none();
  return loaded;
}

function isEchoedInMountedThread(message: AcknowledgedThreadMessage): boolean {
  return Option.match(peekMountedThread(message), {
    onNone: () => false,
    onSome: (thread) =>
      threadHasCaughtUpTo(message, {
        sequence: thread.sequence,
        messages: Option.getOrUndefined(thread.data)?.messages,
      }),
  });
}

const deliveryWaiters = new Map<MessageId, () => void>();

/**
 * Resolves true when the server has a message, and false when it left the outbox without that: it
 * went back to the draft or was removed.
 */
export function waitForThreadOutboxDelivery(
  message: ScopedThreadRef & { readonly messageId: MessageId },
): Promise<boolean> {
  const { queuedMessagesByThreadKeyAtom } = threadOutboxManager;
  const has = (messages: ReadonlyArray<{ readonly id?: string; readonly messageId?: string }>) =>
    messages.some((entry) => (entry.messageId ?? entry.id) === message.messageId);
  return new Promise((resolve) => {
    const finish = (delivered: boolean) => {
      unsubscribe();
      deliveryWaiters.delete(message.messageId);
      resolve(delivered);
    };
    const settle = () => {
      if (has(Object.values(appAtomRegistry.get(queuedMessagesByThreadKeyAtom)).flat())) return;
      const thread = Option.flatMap(peekMountedThread(message), (loaded) => loaded.data);
      finish(
        has(appAtomRegistry.get(acknowledgedThreadMessagesAtom)) ||
          has(Option.getOrUndefined(thread)?.messages ?? []),
      );
    };
    const unsubscribe = appAtomRegistry.subscribe(queuedMessagesByThreadKeyAtom, settle);
    deliveryWaiters.set(message.messageId, () => finish(true));
    settle();
  });
}

function writeAcknowledgedThreadMessages(
  update: (
    current: ReadonlyArray<AcknowledgedThreadMessage>,
  ) => ReadonlyArray<AcknowledgedThreadMessage>,
) {
  const current = appAtomRegistry.get(acknowledgedThreadMessagesAtom);
  const next = update(current).filter((entry) => !isEchoedInMountedThread(entry));
  if (next.length === current.length && next.every((entry, index) => entry === current[index])) {
    return;
  }
  appAtomRegistry.set(acknowledgedThreadMessagesAtom, next);
}

export function retainAcknowledgedThreadMessage(message: AcknowledgedThreadMessage) {
  deliveryWaiters.get(message.messageId)?.();
  writeAcknowledgedThreadMessages((current) =>
    current.some((entry) => entry.messageId === message.messageId)
      ? current
      : [...current, message],
  );
}

// A bounded window later pages the message out and a remount restarts at sequence 0, so
// rows must leave as soon as their thread has caught up, not at the next write.
export function pruneCaughtUpAcknowledgedThreadMessages(
  threadKey: string,
  thread: Parameters<typeof threadHasCaughtUpTo>[1],
) {
  writeAcknowledgedThreadMessages((current) =>
    current.filter(
      (entry) =>
        scopedThreadKey(entry.environmentId, entry.threadId) !== threadKey ||
        !threadHasCaughtUpTo(entry, thread),
    ),
  );
}

export function forgetAcknowledgedThreadMessage(message: QueuedThreadMessage) {
  writeAcknowledgedThreadMessages((current) =>
    current.filter((entry) => entry.messageId !== message.messageId),
  );
}
