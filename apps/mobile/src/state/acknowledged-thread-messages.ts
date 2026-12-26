import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { threadHasCaughtUpTo } from "@t3tools/client-runtime/state/threads";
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
