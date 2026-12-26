import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  USAGE_SCAN_OUT_OF_MEMORY,
  USAGE_SCAN_STOPPED,
  UsageDay,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as ServerConfig from "../config.ts";
import * as UsageScanProcess from "./UsageScanProcess.ts";
import * as UsageService from "./UsageService.ts";
import * as UsageSources from "./UsageSources.ts";

const WINDOW: UsageSummaryInput = {
  timeZone: "UTC",
  sinceDay: UsageDay.make("2026-07-31"),
  untilDay: UsageDay.make("2026-08-02"),
};

const claudeLine = (id: number) =>
  `${JSON.stringify({
    type: "assistant",
    timestamp: "2026-08-01T10:00:00Z",
    requestId: `req_${id}`,
    sessionId: "session",
    message: {
      id: `msg_${id}`,
      model: "claude-fable-5",
      usage: { input_tokens: 10, output_tokens: id },
    },
  })}\n`;

const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const home = yield* fileSystem.makeTempDirectoryScoped();
  yield* fileSystem.makeDirectory(`${home}/projects`);
  yield* fileSystem.writeFileString(`${home}/projects/a.jsonl`, claudeLine(1) + claudeLine(2));
  const hooks = { onSettings: Effect.void as Effect.Effect<void> };
  const sources = UsageSources.UsageSources.of({
    settings: () =>
      Effect.as(hooks.onSettings, {
        id: "settings",
        usageHistoryRetentionDays: "unlimited",
        usagePriceOverrides: {},
        usageModelAliases: {},
        hasAllowedInstance: true,
      }),
    transcriptDirectories: () =>
      Effect.succeed([{ provider: "claude", directories: [{ dir: `${home}/projects` }] }]),
    scan: () => Effect.succeed([]),
    resolveServiceTiers: () => Effect.succeed([]),
    accessRequests: () => Effect.succeed([]),
    t3Sessions: () => Effect.succeed(new Set()),
    fetchRates: () =>
      Effect.succeed({ "claude-fable-5": { input_cost_per_token: 0, output_cost_per_token: 0.5 } }),
  });
  const pidFile = `${home}/pid`;
  // Exec keeps the process id, so the scan process can be found without asking the service for it.
  const scope: (typeof AgentScope)["Service"] = {
    ...AgentScope.defaultValue(),
    wrap: ({ command, args }) =>
      Effect.succeed({
        command: "sh",
        args: ["-c", 'echo $$ >> "$0"; exec "$@"', pidFile, command, ...args],
      }),
  };
  const readPids = fileSystem
    .readFileString(pidFile)
    .pipe(Effect.map((text) => text.trim().split("\n").map(Number)));
  const start = (options?: { readonly maxHeapMiB: number }) =>
    UsageScanProcess.make(options).pipe(
      Effect.provideService(UsageSources.UsageSources, sources),
      Effect.provideService(AgentScope, scope),
      Effect.provide(ServerConfig.layerTest(home, `${home}/t3`)),
    );
  const inProcess = UsageService.make.pipe(
    Effect.provideService(UsageSources.UsageSources, sources),
    Effect.provideService(UsageService.UsageStorage, {
      stateDir: `${home}/other`,
      baseDir: `${home}/other`,
    }),
  );
  return { hooks, start, inProcess, readPids };
});

const layer = NodeServices.layer;

describe("usage scan process", () => {
  it.live("answers like a scan inside the server, and keeps its process for the next read", () =>
    Effect.gen(function* () {
      const { start, inProcess, readPids } = yield* setup;
      const service = yield* start();
      const summary = yield* service.readSummary(WINDOW);
      assert.strictEqual(summary.buckets[0]?.totals.outputTokens, 3);
      assert.strictEqual(summary.buckets[0]?.costUsd, 1.5);
      assert.deepStrictEqual(
        summary.buckets,
        (yield* (yield* inProcess).readSummary(WINDOW)).buckets,
      );
      assert.strictEqual((yield* service.refreshRates).status, "fresh");
      assert.lengthOf(yield* readPids, 1);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("reports a scan that was killed, and the next read works", () =>
    Effect.gen(function* () {
      const { hooks, start, readPids } = yield* setup;
      hooks.onSettings = readPids.pipe(
        Effect.map(([pid]) => {
          hooks.onSettings = Effect.void;
          process.kill(pid!, "SIGKILL");
        }),
        Effect.orDie,
      );
      const service = yield* start();
      const error = yield* Effect.flip(service.readSummary(WINDOW));
      assert.strictEqual(error.detail, USAGE_SCAN_STOPPED);
      const summary = yield* service.readSummary(WINDOW);
      assert.strictEqual(summary.buckets[0]?.totals.outputTokens, 3);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("says so when the scan runs out of memory", () =>
    Effect.gen(function* () {
      const { start } = yield* setup;
      const service = yield* start({ maxHeapMiB: 20 });
      const error = yield* Effect.flip(service.readSummary(WINDOW));
      assert.strictEqual(error.detail, USAGE_SCAN_OUT_OF_MEMORY);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
