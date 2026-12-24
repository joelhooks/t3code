// oxlint-disable effecttsgo/node-builtin-import -- Receives the alerts a real server sends.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as RealServer from "../../testkit/RealServer.ts";

/**
 * Nothing here uses much memory or starts a real scope. The test SIGKILLs its own stand-in agent, and
 * these stand in for systemd: the journal then says that systemd-oomd did it.
 */
const SYSTEM_PROGRAMS = {
  // Starts the agent alone: only a real scope would end the sleeper that holds it open.
  "systemd-run":
    'while [ "$1" != "--" ]; do shift; done; shift; [ "$4" = t3-agent ] && shift 4; exec "$@"',
  systemctl: `case "$*" in *LoadState*) printf 'LoadState=loaded\\nActiveState=active\\nResult=success\\nOOMPolicy=continue\\nControlGroup=\\n' ;; esac`,
  journalctl: "echo 'systemd-oomd killed some process(es) in this unit.'",
};

/** The phone's side of the alerts: each state a server reported for a thread. */
const alertReceiver = Effect.acquireRelease(
  Effect.callback<{
    readonly url: string;
    readonly phases: Array<string>;
    readonly server: NodeHttp.Server;
  }>((resume) => {
    const phases: Array<string> = [];
    const server = NodeHttp.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        phases.push(JSON.parse(body).state?.phase ?? "none");
        response.end("{}");
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as NodeNet.AddressInfo;
      resume(Effect.succeed({ url: `http://127.0.0.1:${port}`, phases, server }));
    });
  }),
  ({ server }) =>
    Effect.callback<void>((resume) => {
      server.close(() => resume(Effect.void));
      server.closeAllConnections();
    }),
);

const setUp = Effect.gen(function* () {
  const world = yield* RealServer.RealServer;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { PATH = "" } = yield* HostProcess.Environment;
  yield* world.restore("thread");
  const programs = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-kill-" });
  for (const [name, script] of Object.entries(SYSTEM_PROGRAMS)) {
    yield* fs.writeFileString(path.join(programs, name), `#!/bin/sh\n${script}\n`);
    yield* fs.chmod(path.join(programs, name), 0o755);
  }
  const { url, phases } = yield* alertReceiver;
  const holdPath = world.fileAt("hold-answers");
  const env = {
    PATH: `${programs}:${PATH}`,
    XDG_RUNTIME_DIR: programs,
    T3CODE_AGENT_AWARENESS_MIRROR_URL: url,
  };
  const startWith = Effect.fnUntraced(function* (options: { readonly threadId?: string }) {
    const server = yield* world.start({ ...options, env });
    yield* world.ready(server);
    return server;
  });
  /** Waits until the agent works on the prompt with this text. */
  const awaitAgent = (server: RealServer.Running, text: string) =>
    world.eventually(
      server,
      `the agent worked on "${text}"`,
      Effect.gen(function* () {
        const run = (yield* world.runsOf(world.threadId)).at(-1);
        return run?.status === "running" && run.text.includes(text)
          ? yield* world.agentWith(text)
          : undefined;
      }),
    );
  const killAgent = (server: RealServer.Running, text: string) =>
    awaitAgent(server, text).pipe(
      Effect.andThen((pid) => Effect.sync(() => process.kill(pid, "SIGKILL"))),
    );
  const awaitRuns = (server: RealServer.Running, statuses: ReadonlyArray<string>) =>
    world.eventually(
      server,
      `its runs were ${statuses.join(", ")}`,
      world
        .runsOf(world.threadId)
        .pipe(
          Effect.map((runs) =>
            runs.map(({ status }) => status).join() === statuses.join() ? runs : undefined,
          ),
        ),
    );
  const awaitAlerts = (server: RealServer.Running, count: number) =>
    world.eventually(
      server,
      `the phone heard of ${count} failures`,
      Effect.sync(() =>
        phases.filter((phase) => phase === "failed").length === count ? true : undefined,
      ),
    );
  return {
    world,
    phases,
    start: startWith({}),
    startWithWatches: startWith({ threadId: world.threadId }),
    awaitAgent,
    killAgent,
    awaitRuns,
    awaitAlerts,
    hold: fs.writeFileString(holdPath, ""),
    letGo: fs.remove(holdPath),
  };
});

const isLinux = HostProcess.Platform.defaultValue() === "linux";

it.layer(RealServer.layerClaude.pipe(Layer.provideMerge(NodeServices.layer)), {
  excludeTestServices: true,
})("an agent killed for memory under a real server", (it) => {
  it.effect.skipIf(!isLinux)("resumes once, then stops and tells the person", () =>
    Effect.gen(function* () {
      const t = yield* setUp;
      const server = yield* t.start;
      yield* t.hold;
      yield* t.world.mail(t.world.threadId, "Build everything", false);
      yield* t.killAgent(server, "Build everything");
      yield* t.killAgent(server, "ran out of memory");
      const runs = yield* t.awaitRuns(server, ["completed", "failed", "failed"]);
      expect(runs.map(({ error }) => error)).toEqual([null, "oom_kill", "oom_kill"]);
      expect(runs[2]?.text).toContain("ran out of memory");
      // The first death was not worth an alert: the turn went on by itself.
      yield* t.awaitAlerts(server, 1);
    }),
  );

  it.effect.skipIf(!isLinux)("resumes on the next start when T3 Code dies right after it", () =>
    Effect.gen(function* () {
      const t = yield* setUp;
      const first = yield* t.start;
      yield* t.hold;
      yield* t.world.mail(t.world.threadId, "Build everything", false);
      yield* t.killAgent(first, "Build everything");
      yield* t.world.eventually(
        first,
        "the death was on record",
        t.world
          .runsOf(t.world.threadId)
          .pipe(Effect.map((runs) => (runs[1]?.status === "failed" ? true : undefined))),
      );
      yield* first.kill;
      yield* t.letGo;
      const next = yield* t.start;
      const runs = yield* t.awaitRuns(next, ["completed", "failed", "completed"]);
      expect(runs[2]?.text).toContain("ran out of memory");
      expect(t.phases).not.toContain("failed");
    }),
  );

  it.effect.skipIf(!isLinux)("resumes a wake's turn without sending the wake again", () =>
    Effect.gen(function* () {
      const t = yield* setUp;
      const instruction = "Read the marker and carry on.";
      yield* t.world.saveArmed({ label: "marker", command: "true", instruction });
      yield* t.hold;
      const server = yield* t.startWithWatches;
      yield* t.killAgent(server, instruction);
      yield* t.killAgent(server, "ran out of memory");
      yield* t.awaitRuns(server, ["completed", "failed", "failed"]);
      yield* t.world.eventually(
        server,
        "the watch owed nothing more",
        t.world.watch.pipe(
          Effect.map(({ facts }) =>
            facts.deliveries === 1 && facts.pending.length === 0 && facts.turn === null
              ? true
              : undefined,
          ),
        ),
      );
      // A day of the watch's own retries sends nothing.
      yield* (yield* t.world.person(server)).advanceClock(24 * 60 * 60_000);
      yield* t.world.ready(server);
      expect(yield* t.world.promptsAtAgent(instruction)).toBe(1);
      yield* t.awaitRuns(server, ["completed", "failed", "failed"]);
    }),
  );

  it.effect.each(["SIGKILL", "SIGTERM"] as const)(
    "alerts once about a turn that a server ended by %s cut and may not resume",
    (signal) =>
      Effect.gen(function* () {
        const t = yield* setUp;
        yield* t.world.continueAfterRestart(false);
        const first = yield* t.start;
        yield* t.hold;
        yield* t.world.mail(t.world.threadId, "Build everything", false);
        yield* t.world.eventually(
          first,
          "the phone showed the thread at work",
          Effect.sync(() => (t.phases.includes("running") ? true : undefined)),
        );
        yield* t.awaitAgent(first, "Build everything");
        process.kill(first.pid, signal);
        yield* t.world.ended(first);
        const second = yield* t.start;
        const runs = yield* t.awaitRuns(second, ["completed", "failed"]);
        expect(runs[1]?.error).toBe("t3_cut_by_restart");
        yield* t.awaitAlerts(second, 1);
      }),
  );

  it.effect("still wakes a thread whose turn a restart ended for good", () =>
    Effect.gen(function* () {
      const t = yield* setUp;
      const instruction = "Read the marker and carry on.";
      yield* t.world.continueAfterRestart(false);
      const first = yield* t.start;
      yield* t.hold;
      yield* t.world.mail(t.world.threadId, "Build everything", false);
      yield* t.awaitAgent(first, "Build everything");
      yield* first.kill;
      yield* t.world.saveArmed({ label: "marker", command: "true", instruction });
      yield* t.letGo;
      const second = yield* t.startWithWatches;
      const runs = yield* t.awaitRuns(second, ["completed", "failed", "completed"]);
      expect(runs[2]?.text).toContain(instruction);
      expect(yield* t.world.promptsAtAgent(instruction)).toBe(1);
    }),
  );

  it.effect.skipIf(!isLinux)("still alerts on the next start when it may not resume", () =>
    Effect.gen(function* () {
      const t = yield* setUp;
      yield* t.world.continueAfterRestart(false);
      const first = yield* t.start;
      yield* t.hold;
      yield* t.world.mail(t.world.threadId, "Build everything", false);
      yield* t.killAgent(first, "Build everything");
      yield* t.world.eventually(
        first,
        "the death was on record",
        t.world
          .runsOf(t.world.threadId)
          .pipe(Effect.map((runs) => (runs[1]?.status === "failed" ? true : undefined))),
      );
      yield* first.kill;
      // Whether the first server got its alert out in time is a race; the person hears of it once.
      const second = yield* t.start;
      yield* t.awaitAlerts(second, 1);
      yield* t.awaitRuns(second, ["completed", "failed"]);
      yield* second.kill;
      // A start after that repeats nothing.
      const third = yield* t.start;
      yield* t.world.mail(t.world.threadId, "Something else", false);
      yield* t.awaitRuns(third, ["completed", "failed", "running"]);
      expect(t.phases.filter((phase) => phase === "failed")).toHaveLength(1);
    }),
  );
});
