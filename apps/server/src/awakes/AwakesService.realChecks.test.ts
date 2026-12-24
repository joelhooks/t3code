// oxlint-disable effecttsgo/node-builtin-import -- Real sockets and processes stand in for the tools a check calls.
import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as RealServer from "../../testkit/RealServer.ts";

type World = RealServer.RealServer["Service"];

const SECOND = 1_000;
const HOUR = 3_600 * SECOND;

const hostEnvironment = HostProcess.Environment.defaultValue();
const runtimeDir = hostEnvironment.XDG_RUNTIME_DIR;
const hasScopes =
  HostProcess.Platform.defaultValue() === "linux" &&
  runtimeDir !== undefined &&
  NodeChildProcess.spawnSync("systemd-run", ["--user", "--scope", "--collect", "--", "true"])
    .status === 0;

/** A server that finds no user manager runs checks as macOS does, so both ways are tried. */
const hosts = [
  { host: "without scopes", scoped: false, skip: false },
  { host: "in a systemd scope", scoped: true, skip: !hasScopes },
] as const;

const SECOND_THREAD = "thread:second";

const startServer = Effect.fnUntraced(function* (
  world: World,
  scoped: boolean,
  env: NodeJS.ProcessEnv = {},
) {
  const fs = yield* FileSystem.FileSystem;
  yield* world.restore("thread");
  const bin = world.fileAt("bin");
  yield* fs.makeDirectory(bin);
  // A server also sets limits on the slice all of this machine's agents share. This one must not.
  yield* fs.writeFileString(
    `${bin}/systemctl`,
    `#!/bin/sh\ncase "$*" in *set-property*) exit 0 ;; esac\nPATH='${hostEnvironment.PATH}' exec systemctl "$@"\n`,
  );
  yield* fs.chmod(`${bin}/systemctl`, 0o755);
  const server = yield* world.start({
    threadId: world.threadId,
    env: {
      // By name, as T3 Code cannot check the callers of these threads' agent.
      T3CODE_AWAKES_ALLOWED_THREADS: `${world.threadId},${SECOND_THREAD}`,
      ...(scoped && { XDG_RUNTIME_DIR: runtimeDir, PATH: `${bin}:${hostEnvironment.PATH}` }),
      ...env,
    },
  });
  yield* world.ready(server);
  return server;
});

/** One check, an hour before the next. */
const arm = (
  world: World,
  label: string,
  command: string,
  options: { readonly threadId?: string; readonly checkTimeoutMs?: number } = {},
) =>
  world.arm(options.threadId ?? world.threadId, {
    action: "start",
    label,
    command,
    intervalMs: HOUR,
    checkTimeoutMs: options.checkTimeoutMs ?? 60 * SECOND,
  });

const linesOf = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(path)).pipe(
    Effect.map((text) => text.trim().split("\n")),
  );

const isAlive = (pid: string) => {
  try {
    return process.kill(Number(pid), 0);
  } catch {
    return false;
  }
};
const allGone = (path: string) =>
  linesOf(path).pipe(Effect.map((pids) => (pids.some(isAlive) ? undefined : true)));

/** Leaves two children behind. With a scope, one of them also leaves the process group. */
const forking = (world: World, scoped: boolean) => {
  const child = `sh -c 'echo $$ >> "${world.fileAt("pids")}"; exec sleep 600'`;
  return `${child} & ${scoped ? "setsid " : ""}${child} >/dev/null 2>&1 & sleep 600`;
};
const awaitForked = (world: World, server: RealServer.Running) =>
  world.eventually(
    server,
    "the check had started its children",
    linesOf(world.fileAt("pids")).pipe(
      Effect.map((pids) => (pids.length === 2 && pids.every(isAlive) ? true : undefined)),
    ),
  );

/** Answers each connection with `answer`, as a local service would. */
const listen = (answer: string, on: NodeNet.ListenOptions) =>
  Effect.acquireRelease(
    Effect.callback<NodeNet.Server>((resume) => {
      const server = NodeNet.createServer((socket) => socket.end(answer));
      server.listen(on, () => resume(Effect.succeed(server)));
    }),
    (server) => Effect.sync(() => server.close()),
  );

const layer = RealServer.layer.pipe(Layer.provideMerge(NodeServices.layer));

for (const { host, scoped, skip } of hosts) {
  describe.skipIf(skip)(`a watch's checks on a real server, ${host}`, () => {
    it.layer(layer, { excludeTestServices: true })((it) => {
      it.effect("see none of T3 Code's settings, and run within their limits", () =>
        Effect.gen(function* () {
          const world = yield* RealServer.RealServer;
          const server = yield* startServer(world, scoped, {
            T3CODE_MADE_UP_SETTING: "made-up",
            MADE_UP_API_KEY: "made-up",
            HTTPS_PROXY: "http://user:made-up@proxy.test:8080",
            LANG: "C.UTF-8",
          });
          const seen = world.fileAt("seen");
          yield* arm(
            world,
            "look",
            `{ env; echo; cg=/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/self/cgroup 2>/dev/null); basename "$(dirname "$cg")"; basename "$cg"; cat "$cg/memory.max" "$cg/pids.max"; } > '${seen}.part' 2>/dev/null; mv '${seen}.part' '${seen}'`,
          );
          const text = yield* world.eventually(
            server,
            "the check looked",
            linesOf(seen).pipe(Effect.map((lines) => lines.join("\n"))),
          );
          const [env = "", limits = ""] = text.split("\n\n");
          expect(env).not.toContain("made-up");
          const variables = env.split("\n");
          expect(variables.filter((line) => /^T3/iu.test(line))).toEqual([
            `T3CODE_THREAD_ID=${world.threadId}`,
          ]);
          expect(variables).toContain("LANG=C.UTF-8");
          for (const name of ["HOME", "PATH", "TMPDIR"]) {
            expect(variables.some((line) => line.startsWith(`${name}=`))).toBe(true);
          }
          if (scoped) {
            expect(limits).toMatch(
              /^background\.slice\nt3code-awakes-[0-9a-f]{8}\.scope\n1073741824\n256$/u,
            );
          }
        }),
      );

      it.effect("leave nothing running after a timeout", () =>
        Effect.gen(function* () {
          const world = yield* RealServer.RealServer;
          const server = yield* startServer(world, scoped);
          yield* arm(world, "forks", forking(world, scoped), { checkTimeoutMs: 5 * SECOND });
          yield* awaitForked(world, server);
          yield* world.eventually(
            server,
            "the check timed out",
            world.watch.pipe(Effect.map(({ facts }) => (facts.checks === 1 ? facts : undefined))),
          );
          expect((yield* world.watch).facts.lastExitCode).toBeNull();
          yield* world.eventually(server, "its children ended", allGone(world.fileAt("pids")));
        }),
      );

      it.effect("leave nothing running when T3 Code is killed", () =>
        Effect.gen(function* () {
          const world = yield* RealServer.RealServer;
          const server = yield* startServer(world, scoped);
          yield* arm(world, "forks", forking(world, scoped));
          yield* awaitForked(world, server);
          yield* server.kill;
          yield* world.eventually(undefined, "its children ended", allGone(world.fileAt("pids")));
        }),
      );

      it.effect.skipIf(!scoped)("leave nothing running when T3 Code and their helper die", () =>
        Effect.gen(function* () {
          const world = yield* RealServer.RealServer;
          const fs = yield* FileSystem.FileSystem;
          const server = yield* startServer(world, scoped);
          const cgroup = world.fileAt("cgroup");
          yield* arm(
            world,
            "forks",
            `sed -n 's/^0:://p' /proc/self/cgroup > '${cgroup}'; ${forking(world, scoped)}`,
            { checkTimeoutMs: 15 * SECOND },
          );
          yield* awaitForked(world, server);
          const [scope = ""] = yield* linesOf(cgroup);
          expect(scope).toMatch(/\/t3code-awakes-[0-9a-f]{8}\.scope$/u);
          const members = linesOf(`/sys/fs/cgroup${scope}/cgroup.procs`);
          const helper = yield* world.eventually(
            server,
            "the check's helper ran",
            Effect.gen(function* () {
              for (const pid of yield* members) {
                const argv = yield* fs.readFileString(`/proc/${pid}/cmdline`);
                if (argv.includes("\0t3-check-end\0")) return pid;
              }
              return undefined;
            }),
          );
          process.kill(Number(helper), "SIGKILL");
          yield* server.kill;
          yield* world.eventually(
            undefined,
            "only the child outside the process group was left",
            members.pipe(Effect.map((pids) => (pids.length === 1 ? true : undefined))),
          );
          yield* world.eventually(undefined, "systemd ended it", allGone(world.fileAt("pids")));
        }),
      );

      it.effect("run two at a time for one thread, without holding up another's", () =>
        Effect.gen(function* () {
          const world = yield* RealServer.RealServer;
          const fs = yield* FileSystem.FileSystem;
          const server = yield* startServer(world, scoped);
          yield* (yield* world.person(server)).fork(SECOND_THREAD);
          const started = world.fileAt("started");
          const go = world.fileAt("go");
          const slow = (label: string, threadId?: string) =>
            arm(
              world,
              label,
              `echo ${label} >> '${started}'; until test -f '${go}'; do sleep 0.1; done; false`,
              threadId === undefined ? {} : { threadId },
            );
          const awaitStarted = (labels: ReadonlyArray<string>) =>
            world.eventually(
              server,
              `${labels.join(", ")} started`,
              linesOf(started).pipe(
                Effect.map((all) => (labels.every((one) => all.includes(one)) ? all : undefined)),
              ),
            );
          yield* slow("first");
          yield* slow("second");
          yield* slow("third");
          yield* slow("elsewhere", SECOND_THREAD);
          expect((yield* awaitStarted(["first", "second", "elsewhere"])).sort()).toEqual([
            "elsewhere",
            "first",
            "second",
          ]);
          yield* fs.writeFileString(go, "");
          yield* awaitStarted(["third"]);
        }),
      );

      it.effect("reach local services, programs and folders in the user's home", () =>
        Effect.gen(function* () {
          const world = yield* RealServer.RealServer;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const server = yield* startServer(world, scoped);
          const home = world.fileAt("../user");
          const node = path.join(home, ".local/share/mise/installs/node/24/bin/node");
          const tool = path.join(home, "bin/lease.mjs");
          const answers = path.join(home, ".local/state/made-up/answers");
          yield* fs.makeDirectory(path.dirname(node), { recursive: true });
          yield* fs.makeDirectory(path.dirname(tool), { recursive: true });
          yield* fs.remove(node, { force: true });
          yield* fs.symlink(yield* HostProcess.ExecutablePath, node);
          yield* fs.writeFileString(
            tool,
            `import net from "node:net";
for (const to of [{ path: process.argv[2] }, { host: "127.0.0.1", port: Number(process.argv[3]) }]) {
  for await (const chunk of net.connect(to)) process.stdout.write(chunk);
}
`,
          );
          const socket = world.fileAt("lease.sock");
          yield* listen("by socket\n", { path: socket });
          const local = yield* listen("by localhost\n", { host: "127.0.0.1", port: 0 });
          const { port } = local.address() as NodeNet.AddressInfo;
          yield* arm(
            world,
            "leases",
            `mkdir -p "$HOME/.local/state/made-up" && { '${node}' "$HOME/bin/lease.mjs" '${socket}' ${port}; pwd; } > '${answers}'`,
          );
          yield* world.eventually(
            server,
            "the check passed",
            world.watch.pipe(
              Effect.map(({ status }) => (status === "satisfied" ? true : undefined)),
            ),
          );
          expect(yield* linesOf(answers)).toEqual([
            "by socket",
            "by localhost",
            world.fileAt("../work"),
          ]);
        }),
      );
    });
  });
}
