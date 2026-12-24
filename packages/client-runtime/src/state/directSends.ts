import * as Effect from "effect/Effect";
import type { AtomCommand } from "./runtime.ts";

let count = 0;
const listeners = new Set<() => void>();

const change = (by: 1 | -1) => {
  count += by;
  for (const listener of listeners) listener();
};

/**
 * What a person is sending straight to the server: an answer, an approval, a marked-up page. Nothing
 * saves these for later as the phone's outbox does for messages, so the app stays awake for them.
 */
export const directSends = {
  count: () => count,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};

export const asDirectSend = <Target, A, E>(
  command: AtomCommand<Target, A, E>,
): AtomCommand<Target, A, E> => ({
  label: command.label,
  run: (registry, target) =>
    Effect.acquireUseRelease(
      Effect.sync(() => change(1)),
      () => command.run(registry, target),
      () => Effect.sync(() => change(-1)),
    ),
});

/** For a send of several steps, such as an upload and then its message. */
export async function whileSending<A>(send: Promise<A>): Promise<A> {
  change(1);
  try {
    return await send;
  } finally {
    change(-1);
  }
}
