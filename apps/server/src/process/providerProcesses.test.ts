// oxlint-disable effecttsgo/node-builtin-import -- real processes stand in for servers and CLIs.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as PosixProcessTree from "@t3tools/provider-acp/server/posixProcessTree";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProcessLauncher from "./ProcessLauncher.ts";
import * as ProviderProcesses from "./providerProcesses.ts";

// Real child processes stand in for servers and CLIs; only PIDs captured at spawn are signalled.
const ownedProcess = Effect.gen(function* () {
  const ready = yield* Deferred.make<void>();
  const exited = yield* Deferred.make<void>();
  const child = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["-e", 'process.stdin.resume(); process.send("ready");'],
        { stdio: ["pipe", "ignore", "ignore", "ipc"] },
      );
      child.once("message", () => Deferred.doneUnsafe(ready, Effect.void));
      child.once("error", (error) => Deferred.doneUnsafe(ready, Effect.die(error)));
      child.once("exit", () => Deferred.doneUnsafe(exited, Effect.void));
      return child;
    }),
    (child) =>
      Effect.sync(() => child.kill("SIGKILL")).pipe(Effect.andThen(Deferred.await(exited))),
  );
  yield* Deferred.await(ready);
  const pid = child.pid;
  assert(pid !== undefined);
  const controller = PosixProcessTree.makePosixProcessTreeController("linux");
  const identity = controller.identity(pid);
  assert(identity !== undefined);
  const boot = NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  return {
    pid,
    startTime: `${boot}:${identity.startTime}`,
    pgid: 0,
    running: () => {
      const observed = controller.identity(pid);
      return observed !== undefined && !PosixProcessTree.posixProcessIsZombie(observed);
    },
    stop: Effect.sync(() => child.kill("SIGKILL")).pipe(Effect.andThen(Deferred.await(exited))),
  };
});

// A server of its own that starts a CLI as the Claude adapter does and says when it reaches the
// point where the test kills it. Everything it starts holds fd 3, which closes with the last one.
const SERVER_SCRIPT = `
const [baseDir, cli, point] = process.argv.slice(1);
const NodeChildProcess = await import("node:child_process");
const Effect = await import("effect/Effect");
const Layer = await import("effect/Layer");
const NodeServices = await import("@effect/platform-node/NodeServices");
const ServerConfig = await import("./src/config.ts");
const ProviderProcesses = await import("./src/process/providerProcesses.ts");
const { spawnClaudeProcessGroup } = await import("./src/orchestration-v2/Adapters/ClaudeAdapter.ts");
const say = () => console.log("reached");
const never = new Promise(() => {});
await Effect.runPromise(Effect.gen(function* () {
  const { registerGated } = yield* ProviderProcesses.ProviderProcesses;
  const child = spawnClaudeProcessGroup(
    { command: cli, args: [], env: process.env, signal: new AbortController().signal },
    () => point === "the record cannot be written" && say(),
    undefined,
    undefined,
    async (pid) => {
      if (point === "the record cannot be written") throw new Error("disk full");
      if (point === "before the record is written") return say(), never;
      const forget = await registerGated(pid);
      return point === "between the record and the start" ? (say(), never) : forget;
    },
    (command, args, options) =>
      NodeChildProcess.spawn(command, args, { ...options, stdio: [...options.stdio, 3] }),
  );
  child.stdout.once("data", say);
  yield* Effect.never;
}).pipe(Effect.scoped, Effect.provide(ProviderProcesses.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
  Layer.provideMerge(NodeServices.layer),
))));
`;

describe.runIf(HostProcess.Platform.defaultValue() === "linux")("ProviderProcesses", () => {
  it.live("reaps only recorded CLIs of dead servers before startup completes", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const directory = NodePath.join(config.stateDir, "provider-processes");
      NodeFS.mkdirSync(directory, { recursive: true });
      type Identity = { readonly pid: number; readonly startTime: string };
      const record = (owner: Identity, processes: ReadonlyArray<Identity>) => {
        const instanceId = NodeCrypto.randomUUID();
        const recordPath = NodePath.join(directory, `${instanceId}.json`);
        NodeFS.writeFileSync(
          recordPath,
          JSON.stringify({
            version: 1,
            instanceId,
            hostname: NodeOS.hostname(),
            stateDir: config.stateDir,
            owner: { pid: owner.pid, startTime: owner.startTime },
            processes: processes.map(({ pid, startTime }) => ({ pid, startTime, pgid: 0 })),
          }),
        );
        return recordPath;
      };
      const pid1 = PosixProcessTree.makePosixProcessTreeController("linux").identity(1);
      assert(pid1 !== undefined);
      const boot = NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      const deadPid1 = { pid: 1, startTime: `${boot}:never` };
      const livePid1Path = record({ pid: 1, startTime: `${boot}:${pid1.startTime}` }, []);
      const deadPid1Path = record(deadPid1, []);
      const rejectedPid1Path = record(deadPid1, [deadPid1]);
      const pid1Only = yield* Effect.scoped(Layer.build(ProviderProcesses.layer));
      expect({
        hasOtherLiveOwner: Context.get(pid1Only, ProviderProcesses.ProviderProcesses)
          .hasOtherLiveOwner,
        livePid1Exists: NodeFS.existsSync(livePid1Path),
        deadPid1Exists: NodeFS.existsSync(deadPid1Path),
        rejectedPid1Exists: NodeFS.existsSync(rejectedPid1Path),
      }).toEqual({
        hasOtherLiveOwner: true,
        livePid1Exists: true,
        deadPid1Exists: false,
        rejectedPid1Exists: true,
      });
      const reused = (identity: Identity) => ({
        ...identity,
        startTime: identity.startTime.replace(/:\d+$/, ":1"),
      });
      const deadOwner = yield* ownedProcess;
      const liveOwner = yield* ownedProcess;
      const reusedOwner = yield* ownedProcess;
      const liveProvider = yield* ownedProcess;
      const reusedProvider = yield* ownedProcess;
      const orphan = yield* ownedProcess;
      const orphanOfReusedOwner = yield* ownedProcess;
      const unrecorded = yield* ownedProcess;
      record(liveOwner, [liveProvider]);
      record(deadOwner, [reused(reusedProvider)]);
      record(deadOwner, [orphan]);
      record(reused(reusedOwner), [orphanOfReusedOwner]);
      yield* deadOwner.stop;

      const context = yield* Layer.build(ProviderProcesses.layer);
      expect(Context.get(context, ProviderProcesses.ProviderProcesses).hasOtherLiveOwner).toBe(
        true,
      );

      expect({
        orphan: orphan.running(),
        orphanOfReusedOwner: orphanOfReusedOwner.running(),
        liveProvider: liveProvider.running(),
        reusedProvider: reusedProvider.running(),
        reusedOwner: reusedOwner.running(),
        unrecorded: unrecorded.running(),
      }).toEqual({
        orphan: false,
        orphanOfReusedOwner: false,
        liveProvider: true,
        reusedProvider: true,
        reusedOwner: true,
        unrecorded: true,
      });
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-restart-ownership-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.live.each([
    { point: "before the record is written", starts: false },
    { point: "between the record and the start", starts: false },
    { point: "right after the start", starts: true },
    { point: "the record cannot be written", starts: false },
  ])("leaves no CLI behind when the server dies: $point", ({ point, starts }) =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const cli = NodePath.join(config.baseDir, "cli");
      const started = NodePath.join(config.baseDir, "started");
      // Ignores TERM, so only its record can stop it before the watcher's KILL after 5 s.
      NodeFS.writeFileSync(
        cli,
        `#!/bin/sh\ntrap '' TERM\necho $$ > '${started}'\necho up\nexec sleep 600\n`,
        { mode: 0o755 },
      );
      const server = NodeChildProcess.spawn(
        process.execPath,
        ["--input-type=module", "-e", SERVER_SCRIPT, config.baseDir, cli, point],
        {
          cwd: NodePath.join(import.meta.dirname, "../.."),
          stdio: ["ignore", "pipe", "inherit", "pipe"],
        },
      );
      const died = new Promise<void>((resolve) => server.once("exit", () => resolve()));
      const allGone = new Promise<void>((resolve) =>
        server.stdio[3]!.once("close", () => resolve()),
      );
      (server.stdio[3] as NodeStream.Readable).resume();
      yield* Effect.addFinalizer(() => Effect.sync(() => server.kill("SIGKILL")));
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            server.stdout!.once("data", () => resolve());
            server.once("exit", () => reject(new Error("The server ended early")));
          }),
      );
      server.kill("SIGKILL");
      yield* Effect.promise(() => died);
      if (!starts) yield* Effect.promise(() => allGone);

      yield* Layer.build(ProviderProcesses.layer);
      expect(NodeFS.existsSync(started)).toBe(starts);
      if (starts) {
        const pid = Number(NodeFS.readFileSync(started, "utf8"));
        const left = PosixProcessTree.makePosixProcessTreeController("linux").identity(pid);
        expect(left === undefined || PosixProcessTree.posixProcessIsZombie(left)).toBe(true);
      }
      // Only this server's own record is left.
      const directory = NodePath.join(config.stateDir, "provider-processes");
      expect(NodeFS.readdirSync(directory).filter((file) => file.endsWith(".json"))).toHaveLength(
        1,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-crash-ownership-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.live("sees a live server whose record has the hostname from before a rename", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const directory = NodePath.join(config.stateDir, "provider-processes");
      NodeFS.mkdirSync(directory, { recursive: true });
      const { pid, startTime } = yield* ownedProcess;
      const instanceId = NodeCrypto.randomUUID();
      NodeFS.writeFileSync(
        NodePath.join(directory, `${instanceId}.json`),
        JSON.stringify({
          version: 1,
          instanceId,
          hostname: `${NodeOS.hostname()}-before-rename`,
          stateDir: config.stateDir,
          owner: { pid, startTime },
          processes: [],
        }),
      );

      const context = yield* Layer.build(ProviderProcesses.layer);
      expect(Context.get(context, ProviderProcesses.ProviderProcesses).hasOtherLiveOwner).toBe(
        true,
      );
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-renamed-host-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.live("registers providers spawned through the server's ProcessLauncher", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const directory = NodePath.join(config.stateDir, "provider-processes");
      const recordedPids = () =>
        NodeFS.readdirSync(directory)
          .filter((file) => file.endsWith(".json"))
          .flatMap(
            (file) =>
              (
                JSON.parse(NodeFS.readFileSync(NodePath.join(directory, file), "utf8")) as {
                  readonly processes: ReadonlyArray<{ readonly pid: number }>;
                }
              ).processes,
          )
          .map((entry) => entry.pid);

      const context = yield* Layer.build(ProviderProcesses.layer);
      const { register, registerGated } = Context.get(context, ProviderProcesses.ProviderProcesses);
      assert(register !== undefined && registerGated !== undefined);

      const hosted = yield* spawner.spawn(
        ChildProcess.make(process.execPath, ["-e", "process.stdin.resume()"], {
          stdin: { stream: "pipe", endOnDone: false },
        }),
      );
      const launcherPid = yield* (yield* ProcessLauncher.ProcessLauncher).currentPid;
      expect(
        PosixProcessTree.makePosixProcessTreeController("linux").identity(hosted.pid)?.ppid,
      ).toBe(launcherPid);

      const forget = register(hosted.pid);
      expect(recordedPids()).toContain(hosted.pid);
      forget();
      expect(recordedPids()).not.toContain(hosted.pid);
      expect(() => register(process.pid)).toThrow("Cannot identify spawned provider");
      yield* Effect.promise(() => registerGated(hosted.pid));
      expect(recordedPids()).toContain(hosted.pid);
      yield* Effect.promise(() =>
        expect(registerGated(process.pid)).rejects.toThrow("Cannot identify spawned provider"),
      );
    }).pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-register-launcher-" }).pipe(
          Layer.provideMerge(ProcessLauncher.layerServer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
});
