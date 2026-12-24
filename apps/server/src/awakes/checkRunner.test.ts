// oxlint-disable effecttsgo/node-builtin-import -- Asks the host once whether it has a user manager.
import * as NodeChildProcess from "node:child_process";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { AgentScope, agentScopeCommand } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import { CHECK_STARTED, checksAtOnce, makeCheckRunner } from "./checkRunner.ts";

const layer = ProcessRunner.layer.pipe(
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);
const SECOND = 1_000;
const GiB = 1024 ** 3;

interface Launch {
  /** What stands in for `systemd-run`, or the real one. Without it there is no scope at all. */
  readonly systemdRun?: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly runtimeDir?: string;
  readonly options?: ReadonlyArray<string>;
}

/** What the engine gets for one check: its exit code, or the kind of error that counts as not run. */
const outcomeOf = Effect.fnUntraced(function* (command: string, launch: Launch = {}) {
  const host = yield* HostProcess.Environment;
  const { systemdRun } = launch;
  const id = yield* Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV4());
  const unit = `t3code-awakes-${id.slice(0, 8)}.scope`;
  const runtimeDir = launch.runtimeDir ?? host.XDG_RUNTIME_DIR ?? "";
  const runner = yield* makeCheckRunner.pipe(
    Effect.provideService(HostProcess.Environment, {
      HOME: host.HOME,
      PATH: host.PATH,
      XDG_RUNTIME_DIR: runtimeDir,
    }),
    Effect.provideService(AgentScope, {
      ...AgentScope.defaultValue(),
      wrap: ({ command: program, args, properties = [] }) =>
        Effect.succeed(
          systemdRun === undefined
            ? { command: program, args }
            : agentScopeCommand({
                command: program,
                args,
                scope: {
                  systemdRun,
                  runtimeDir,
                  slice: "background.slice",
                  unit,
                  options: [
                    "--collect",
                    ...properties.map((property) => `--property=${property}`),
                    ...(launch.options ?? []),
                  ],
                },
              }),
        ),
    }),
  );
  const timeoutMs = launch.timeoutMs ?? 30 * SECOND;
  return yield* runner
    .run(
      { name: "check", command, cwd: launch.cwd ?? import.meta.dirname, timeoutMs },
      ThreadId.make("thread:checks"),
      timeoutMs,
    )
    .pipe(Effect.catch((error) => Effect.succeed(error._tag)));
});

const hasSystemdRun =
  HostProcess.Platform.defaultValue() === "linux" &&
  NodeChildProcess.spawnSync("systemd-run", ["--version"]).status === 0;
const hasScopes =
  hasSystemdRun &&
  NodeChildProcess.spawnSync("systemd-run", ["--user", "--scope", "--collect", "--", "true"])
    .status === 0;

describe("the checks at once", () => {
  it.each([
    [4, 3],
    [7.6, 3],
    [8, 3],
    [16, 3],
    [31.2, 3],
    [32, 4],
    [62.7, 7],
    [64, 8],
    [256, 8],
  ])("on a machine with %d GiB are %d", (memory, checks) => {
    expect(checksAtOnce(memory * GiB)).toBe(checks);
  });

  it.effect("leave one for a second thread beside a first with two slow ones", () =>
    Effect.gen(function* () {
      const { inTurn } = yield* makeCheckRunner.pipe(
        Effect.provideService(HostProcess.TotalMemoryBytes, () => 8 * GiB),
      );
      const release = yield* Deferred.make<void>();
      const started: Array<string> = [];
      const check = (thread: string, slow: boolean) =>
        Effect.sync(() => started.push(thread)).pipe(
          Effect.andThen(slow ? Deferred.await(release) : Effect.void),
          inTurn(ThreadId.make(thread)),
          Effect.forkChild({ startImmediately: true }),
        );
      const first = [yield* check("first", true), yield* check("first", true)];
      const third = yield* check("first", true);
      yield* Fiber.join(yield* check("second", false));
      expect(started).toEqual(["first", "first", "second"]);

      const fills = yield* check("second", true);
      const waits = yield* check("another", false);
      expect(started).toEqual(["first", "first", "second", "second"]);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.joinAll([...first, third, fills, waits]);
      expect(started).toHaveLength(6);
    }).pipe(Effect.provide(layer)),
  );
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("a watch's check", () => {
  it.live.each([
    ["refuses", "echo 'Failed to connect to the bus' >&2; exit 1"],
    ["claims success without starting anything", "exit 0"],
    ["is killed", "kill -KILL $$"],
    ["hangs", "exec sleep 600"],
  ] as const)("never counts as run when its launcher %s", ([, script]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const systemdRun = path.join(yield* fs.makeTempDirectoryScoped(), "systemd-run");
      yield* fs.writeFileString(systemdRun, `#!/bin/sh\n${script}\n`);
      yield* fs.chmod(systemdRun, 0o755);
      expect(yield* outcomeOf("true", { systemdRun, timeoutMs: 2 * SECOND })).toMatch(/Error$/u);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("never counts as run without its launcher or its folder", () =>
    Effect.gen(function* () {
      const missing = `${yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()}/missing`;
      expect(yield* outcomeOf("true", { systemdRun: missing })).toBe("CheckNotStartedError");
      expect(yield* outcomeOf("true", { cwd: missing })).toMatch(/Error$/u);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("keeps every exit code of a command that ran, whatever it prints", () =>
    Effect.gen(function* () {
      for (const code of [0, 1, 7, 125, 126, 127]) {
        expect(yield* outcomeOf(`exit ${code}`)).toBe(code);
      }
      expect(yield* outcomeOf("no-such-command-here")).toBe(127);
      expect(yield* outcomeOf(`printf ${CHECK_STARTED}; exit 3`)).toBe(3);
      expect(yield* outcomeOf("head -c 200000 /dev/zero; exit 4")).toBe(4);
      expect(yield* outcomeOf("exec >&- 2>&-; exit 5")).toBe(5);
      expect(yield* outcomeOf("exec sleep 600", { timeoutMs: SECOND })).toBeNull();
    }).pipe(Effect.provide(layer)),
  );

  it.live.skipIf(!hasSystemdRun)("never counts as run without a service manager", () =>
    Effect.gen(function* () {
      const runtimeDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      expect(yield* outcomeOf("true", { systemdRun: "systemd-run", runtimeDir })).toBe(
        "CheckNotStartedError",
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live.skipIf(!hasScopes)("never counts as run after a refused property or a memory kill", () =>
    Effect.gen(function* () {
      const systemdRun = "systemd-run";
      expect(yield* outcomeOf("exit 6", { systemdRun })).toBe(6);
      const refused = ["--property=NoSuchProperty=1"];
      expect(yield* outcomeOf("true", { systemdRun, options: refused })).toBe(
        "CheckNotStartedError",
      );
      // The pipe alone would answer 1, as a condition that is not met yet.
      const hungry = "head -c 200000000 /dev/zero | tail | grep -q x";
      const options = ["--property=MemoryMax=50M"];
      expect(yield* outcomeOf(hungry, { systemdRun, options })).toBe("ProcessReadError");
    }).pipe(Effect.provide(layer)),
  );
});
