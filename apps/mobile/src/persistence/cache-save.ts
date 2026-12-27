import { createRuntimeCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
