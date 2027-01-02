import * as Effect from "effect/Effect";
import type * as NodeNet from "node:net";

// A graceful close can flush queued frames and kernel writes after revocation.
// Reset on invalidation or a failed check, never on interruption of the watcher.
export const resetOnSessionEnd = (currentSocket: () => NodeNet.Socket | null | undefined) => {
  const reset = Effect.sync(() => {
    const socket = currentSocket();
    if (!socket || socket.destroyed) return;
    if (typeof socket.resetAndDestroy === "function") {
      try {
        socket.resetAndDestroy();
        return;
      } catch {
        // Non-TCP handles can inherit resetAndDestroy but reject the reset.
      }
    }
    socket.destroy();
  });
  return <E>(watch: Effect.Effect<void, E>) =>
    watch.pipe(
      Effect.tap(() => reset),
      Effect.tapError(() => reset),
    );
};
