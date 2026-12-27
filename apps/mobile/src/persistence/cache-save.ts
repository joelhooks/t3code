import { createRuntimeCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { serializeCachedDecisionInbox } from "@t3tools/client-runtime/cartridges";
import type { DecisionInboxListResponse } from "@t3tools/contracts/decisionInbox";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../state/atom-registry";
import * as MobileDatabase from "./mobile-database";

/**
 * Saves to the client cache whether or not anyone waits: one save at a time per environment, the
 * newest state last. The promise never rejects. An effect atom loses such saves: the registry
 * cancels an atom nobody mounts, and a second set cancels the one before it.
 */
export function createCacheSave<Input extends { readonly environmentId: EnvironmentId }, R, E>(
  runtime: Atom.AtomRuntime<R | MobileDatabase.MobileDatabase, E>,
  options: {
    readonly label: string;
    readonly save: (
      database: MobileDatabase.MobileDatabase["Service"],
      input: Input,
    ) => Effect.Effect<void, MobileDatabase.MobileDatabaseError>;
  },
): (input: Input) => Promise<void> {
  const command = createRuntimeCommand(runtime, {
    label: options.label,
    concurrency: { mode: "latest", key: (input: Input) => input.environmentId },
    execute: (input: Input) =>
      MobileDatabase.MobileDatabase.pipe(
        Effect.flatMap((database) => options.save(database, input)),
        Effect.ignore,
      ),
  });
  return async (input) => {
    await runAtomCommand(appAtomRegistry, command, input);
  };
}

export const saveDecisionInbox = Effect.fn("MobileDatabase.saveDecisionInbox")(function* (
  database: MobileDatabase.MobileDatabase["Service"],
  {
    environmentId,
    response,
    refresh,
  }: {
    readonly environmentId: EnvironmentId;
    readonly response: DecisionInboxListResponse;
    readonly refresh?: boolean;
  },
) {
  if (response.source === null) {
    return yield* database.removeCache(environmentId, "decision-inbox", "latest");
  }
  const now = yield* Clock.currentTimeMillis;
  const previous = database.savedInboxes.get(environmentId);
  // Older servers have no token. Compare only what would reach disk, ignoring observation time.
  const identity =
    response.digest === undefined
      ? { content: serializeCachedDecisionInbox({ ...response, observedAt: null }, 0) ?? "" }
      : { digest: response.digest };
  if (
    previous &&
    ("digest" in identity
      ? previous.digest === identity.digest
      : previous.content === identity.content) &&
    (!refresh || now - previous.cachedAt <= 10 * 60_000)
  )
    return;

  const payload = serializeCachedDecisionInbox(response, now);
  if (payload === null) return;
  yield* database.saveCache(environmentId, "decision-inbox", "latest", 1, payload);
  database.savedInboxes.set(environmentId, { ...identity, cachedAt: now });
});
