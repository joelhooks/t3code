// oxlint-disable effecttsgo/node-builtin-import -- the scan process is an external runtime boundary with its own IPC channel.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import {
  USAGE_SCAN_OUT_OF_MEMORY,
  USAGE_SCAN_STOPPED,
  type UsagePricing,
  UsageReadError,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import type { RateTable } from "./usagePricing.ts";
import { makeScanPeer } from "./usageScanPeer.ts";
import { DESKTOP_HOST_SCOPE_ENV } from "./usageTranscriptReader.ts";
import { LITELLM_RATES_URL, UsageService } from "./UsageService.ts";
import * as UsageSources from "./UsageSources.ts";

/** What the server asks of its scan process. */
export interface UsageScanMethods {
  readonly readSummary: (input: UsageSummaryInput) => Effect.Effect<UsageSummary, UsageReadError>;
  readonly refreshRates: () => Effect.Effect<UsagePricing, UsageReadError>;
  readonly readRates: () => Effect.Effect<RateTable | null, UsageReadError>;
  /** Finishes any save still running. */
  readonly flush: () => Effect.Effect<void, UsageReadError>;
}

interface ScanProcess {
  readonly remote: UsageScanMethods;
  readonly kill: () => void;
  calls: number;
}

// Loading a large history takes seconds, so a change of period soon after finds it still loaded.
const IDLE_BEFORE_STOP = "1 minute";
const FLUSH_TIMEOUT = "2 minutes";
// One page load asks twice. The second ask would only run out of memory again.
const OUT_OF_MEMORY_PAUSE_MS = 10_000;
const MiB = 1024 * 1024;
const MAX_HEAP_MIB = 8192;
const STDERR_TAIL_CHARS = 4000;

// The scan needs no login, proxy or T3 setting; these only let Node itself run and find its files.
const INHERITED_VARIABLES = [
  "HOME",
  "USERPROFILE",
  "PATH",
  "SystemRoot",
  "TEMP",
  "TMP",
  "TMPDIR",
  "TZ",
  "LD_LIBRARY_PATH",
  "T3CODE_HOST_ID",
  DESKTOP_HOST_SCOPE_ENV,
];

// A heap dump would write gigabytes that name private projects.
const NO_CORE_DUMP = 'ulimit -c 0 2>/dev/null; exec "$@"';

const outOfMemory = new UsageReadError({
  reason: "scanFailed",
  detail: USAGE_SCAN_OUT_OF_MEMORY,
});
const stopped = new UsageReadError({ reason: "scanFailed", detail: USAGE_SCAN_STOPPED });

export const make = Effect.fn("UsageScanProcess.make")(function* (options?: {
  readonly maxHeapMiB?: number;
}) {
  const { stateDir, baseDir } = yield* ServerConfig.ServerConfig;
  const sources = yield* UsageSources.UsageSources;
  const agentScope = yield* AgentScope;
  const executable = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const totalMemoryBytes = yield* HostProcess.TotalMemoryBytes;
  const scope = yield* Effect.scope;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const lock = yield* Semaphore.make(1);

  // In a bundle import.meta.url is bin.mjs; development and tests use this source module.
  const entry = NodeURL.fileURLToPath(
    new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
  );
  const command = [
    executable,
    ...(isExecutable ? [] : [entry]),
    "__usage-scan",
    stateDir,
    baseDir,
  ] as const;

  const running = new Set<ScanProcess>();
  let current: ScanProcess | undefined;
  let stopping: Fiber.Fiber<void> | undefined;
  let pausedUntilMs = 0;

  const start = Effect.gen(function* () {
    const [file, ...args] =
      platform === "win32"
        ? command
        : (["sh", "-c", NO_CORE_DUMP, "t3-usage", ...command] as const);
    // On Linux the agents' slice yields CPU and disk to the server, and a restarted server clears it.
    const launch = yield* agentScope.wrap({ command: file, args, name: "usage" });
    const maxHeapMiB =
      options?.maxHeapMiB ?? Math.min(MAX_HEAP_MIB, Math.floor(totalMemoryBytes() / 2 / MiB));
    return yield* Effect.sync(() => {
      const child = NodeChildProcess.spawn(launch.command, launch.args, {
        cwd: baseDir,
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        serialization: "advanced",
        windowsHide: true,
        env: {
          ...Object.fromEntries(INHERITED_VARIABLES.map((name) => [name, environment[name]])),
          ELECTRON_RUN_AS_NODE: "1",
          NODE_OPTIONS: `--max-old-space-size=${maxHeapMiB}`,
        },
      });
      const peer = makeScanPeer<UsageScanMethods, UsageSources.UsageSources["Service"]>({
        post: (message) => {
          if (child.connected) child.send(message, () => {});
          else peer.fail(stopped);
        },
        local: sources,
        run: runFork,
      });
      const scan: ScanProcess = {
        remote: peer.remote,
        kill: () => child.kill("SIGKILL"),
        calls: 0,
      };
      running.add(scan);
      let stderr = "";
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS);
      });
      const ended = (reason: {
        readonly code?: number | null;
        readonly signal?: string | null;
      }) => {
        if (!running.delete(scan)) return;
        if (current === scan) current = undefined;
        const ranOut = /out of memory|heap limit/i.test(stderr);
        const report = Effect.gen(function* () {
          if (ranOut) pausedUntilMs = (yield* Clock.currentTimeMillis) + OUT_OF_MEMORY_PAUSE_MS;
          yield* Effect.logWarning("The usage scan process ended early", {
            ...reason,
            outOfMemory: ranOut,
            maxHeapMiB,
            stderr: stderr.trim(),
          });
        });
        // One that was only waiting for the next read is not missed.
        if (scan.calls > 0) runFork(report);
        peer.fail(ranOut ? outOfMemory : stopped);
      };
      child.on("message", peer.receive);
      child.once("error", () => ended({}));
      // "close" follows the last stderr chunk; "exit" can come first and hide the reason.
      child.once("close", (code, signal) => ended({ code, signal }));
      // Neither a scan nor one waiting for the next may keep a stopping server alive.
      child.unref();
      child.channel?.unref();
      return scan;
    });
  });

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const scan of running) scan.kill();
    }),
  );

  const acquire = lock.withPermit(
    Effect.gen(function* () {
      if (pausedUntilMs > (yield* Clock.currentTimeMillis)) return yield* outOfMemory;
      if (stopping !== undefined) yield* Fiber.interrupt(stopping);
      stopping = undefined;
      const scan = current ?? (yield* start);
      if (running.has(scan)) current = scan;
      scan.calls += 1;
      return scan;
    }),
  );

  const stop = Effect.fnUntraced(function* (scan: ScanProcess) {
    yield* Effect.sleep(IDLE_BEFORE_STOP);
    // A read from here on starts a new process while this one finishes saving.
    current = undefined;
    stopping = undefined;
    yield* scan.remote
      .flush()
      .pipe(
        Effect.timeout(FLUSH_TIMEOUT),
        Effect.ignore,
        Effect.ensuring(Effect.sync(scan.kill)),
        Effect.forkIn(scope),
      );
  });

  const release = (scan: ScanProcess) =>
    Effect.suspend(() => {
      scan.calls -= 1;
      if (scan.calls > 0 || current !== scan) return Effect.void;
      return stop(scan).pipe(
        Effect.forkIn(scope),
        Effect.map((fiber) => {
          stopping = fiber;
        }),
      );
    });

  // Runs on when the caller leaves, as the finished scan answers the next one.
  const call = <A>(use: (remote: UsageScanMethods) => Effect.Effect<A, UsageReadError>) =>
    Effect.acquireUseRelease(acquire, ({ remote }) => use(remote), release).pipe(
      Effect.forkIn(scope),
      Effect.flatMap(Fiber.join),
    );

  return UsageService.of({
    readSummary: Effect.fn("UsageScanProcess.readSummary")((input) =>
      call((remote) => remote.readSummary(input)),
    ),
    refreshRates: call((remote) => remote.refreshRates()).pipe(
      Effect.orElseSucceed(() => ({
        status: "unavailable" as const,
        source: LITELLM_RATES_URL,
        fetchedAt: null,
        knownModels: 0,
      })),
      Effect.withSpan("UsageScanProcess.refreshRates"),
    ),
    readRates: call((remote) => remote.readRates()).pipe(
      Effect.orElseSucceed(() => null),
      Effect.withSpan("UsageScanProcess.readRates"),
    ),
  });
});

export const layer = Layer.effect(UsageService, make());
