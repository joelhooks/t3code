import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { makeScanPeer } from "./usageScanPeer.ts";
import type { UsageScanMethods } from "./UsageScanProcess.ts";
import * as UsageService from "./UsageService.ts";
import * as UsageSources from "./UsageSources.ts";

/** Hosts the usage scan for one server, which it never outlives. */
export async function runUsageScanWorker([stateDir, baseDir]: readonly string[]) {
  if (process.send === undefined || stateDir === undefined || baseDir === undefined) {
    throw new Error("The usage scan process is started by the T3 Code server.");
  }
  // Fires however the server ended. A save cut short here leaves the previous scan in place.
  process.once("disconnect", () => process.exit(0));
  try {
    NodeOS.setPriority(NodeOS.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {}

  const program = Effect.gen(function* () {
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    const service = yield* Deferred.make<Effect.Success<typeof UsageService.make>>();
    const peer = makeScanPeer<UsageSources.UsageSources["Service"], UsageScanMethods>({
      post: (message) => process.send!(message, undefined, undefined, () => {}),
      local: {
        readSummary: (input) =>
          Effect.flatMap(Deferred.await(service), (usage) => usage.readSummary(input)),
        refreshRates: () => Effect.flatMap(Deferred.await(service), (usage) => usage.refreshRates),
        readRates: () => Effect.flatMap(Deferred.await(service), (usage) => usage.readRates),
        flush: () => Effect.flatMap(Deferred.await(service), (usage) => usage.awaitPersisted),
      },
      run: runFork,
    });
    process.on("message", peer.receive);
    yield* UsageService.make.pipe(
      Effect.provideService(UsageSources.UsageSources, peer.remote),
      Effect.provideService(UsageService.UsageStorage, { stateDir, baseDir }),
      Effect.flatMap((usage) => Deferred.succeed(service, usage)),
    );
    return yield* Effect.never;
  });
  await Effect.runPromise(program.pipe(Effect.scoped, Effect.provide(NodeServices.layer)));
}
