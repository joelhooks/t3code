// oxlint-disable effecttsgo/node-builtin-import -- Owns a real server process: its exact pid, its signals and its database files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import type { AwakesKillPoint } from "../src/awakes/faultInjection.ts";
import { StoredWatch } from "../src/awakes/watchState.ts";

class RealServerError extends Schema.TaggedError<RealServerError>()("RealServerError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const json = <S extends Schema.Top>(schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeRuntime = json(Schema.Struct({ pid: Schema.Number }));
const decodeStarted = json(Schema.Struct({ threadId: Schema.String }));
const decodeWatch = json(StoredWatch);
/** A line of `RecordingReplayAgent`. */
const decodeEntry = json(
  Schema.Struct({
    pids: Schema.optional(Schema.Array(Schema.Number)),
    answer: Schema.optional(Schema.String),
    frame: Schema.optional(
      Schema.Struct({
        method: Schema.optional(Schema.String),
        params: Schema.optional(Schema.Unknown),
      }),
    ),
  }),
);

/** Names the wait that hangs; nothing passes by reaching it. */
const GIVE_UP_AFTER = "30 seconds";

/** Off, so that no run can reach a paid model. */
const REAL_PROVIDERS = ["codex", "claudeAgent", "cursor", "muse", "pi", "opencode", "antigravity"];

const MAIN_DATABASE = ["statev2.sqlite", "statev2.sqlite-wal", "statev2.sqlite-shm"];

interface Death {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface Running {
  readonly pid: number;
  /** Resolves however the process ends. */
  readonly died: Effect.Effect<Death>;
  /** SIGKILLs this process and no other. */
  readonly kill: Effect.Effect<void>;
}

const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/**
 * One T3 home in a temp folder and the real `t3 serve` processes that run on it, one at a time. The
 * agent is the free dev replay agent, so real turns run without a model or the network.
 */
const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const net = yield* NetService.NetService;
  const node = yield* HostProcess.ExecutablePath;
  const hostEnvironment = yield* HostProcess.Environment;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-real-server-" });
  const at = (...parts: ReadonlyArray<string>) => path.join(root, ...parts);
  const home = at("home");
  const stateDir = path.join(home, "userdata");
  const workspace = at("work");
  const killMarker = path.join(home, "killed-at");
  const holdPath = path.join(home, "hold-prompts");
  const bin = yield* path.fromFileUrl(new URL("../src/bin.ts", import.meta.url));
  const agent = yield* path.fromFileUrl(new URL("./RecordingReplayAgent.ts", import.meta.url));

  const env = {
    PATH: hostEnvironment.PATH,
    TMPDIR: at("tmp"),
    HOME: at("user"),
    T3CODE_HOME: home,
    T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
    T3CODE_TELEMETRY_ENABLED: "0",
  };
  yield* Effect.forEach([stateDir, workspace, env.TMPDIR, env.HOME, at("saved")], (directory) =>
    fs.makeDirectory(directory, { recursive: true }),
  );
  yield* fs.writeFileString(
    path.join(stateDir, "settings.json"),
    yield* encodeJson({
      keepAwakeWhileAgentsWork: false,
      defaultModelSelection: { instanceId: "devReplay", model: "multi-turn" },
      providerInstances: {
        ...Object.fromEntries(
          REAL_PROVIDERS.map((driver) => [
            driver,
            { driver, enabled: false, ...(driver === "codex" && { config: { binaryPath: "-" } }) },
          ]),
        ),
        devReplay: {
          driver: "acpRegistry",
          displayName: "Replay (dev)",
          enabled: true,
          config: { source: "local", commandPath: node, commandArgs: [agent, home] },
        },
      },
    }),
  );

  const read = <Row>(database: string, sql: string) =>
    Effect.try({
      try: () => {
        using file = new NodeSqlite.DatabaseSync(path.join(stateDir, database), {
          readOnly: true,
          timeout: 5_000,
        });
        return file.prepare(sql).all() as unknown as ReadonlyArray<Row>;
      },
      catch: (cause) => new RealServerError({ message: `Reading ${database}: ${String(cause)}` }),
    });

  /** Counts provider turns, not runs: a run is marked running before its agent has the prompt. */
  const wakesTaken = read<{ readonly text: string }>(
    "statev2.sqlite",
    `SELECT message.payload_json ->> '$.text' AS text
     FROM orchestration_v2_projection_provider_turns AS turn
     JOIN orchestration_v2_projection_run_attempts AS attempt
       ON attempt.attempt_id = turn.run_attempt_id
     JOIN orchestration_v2_projection_runs AS run ON run.run_id = attempt.run_id
     JOIN orchestration_v2_projection_messages AS message
       ON message.message_id = run.payload_json ->> '$.userMessageId'
     WHERE message.message_id LIKE 'message:awakes:%'
       AND coalesce(turn.payload_json ->> '$.promptDropped', 0) = 0`,
  ).pipe(Effect.map((rows) => rows.map(({ text }) => text)));
  const wakeRuns = read<{ readonly status: string; readonly hold: string | null }>(
    "statev2.sqlite",
    `SELECT status, payload_json ->> '$.queueHoldReason' AS hold
     FROM orchestration_v2_projection_runs
     WHERE payload_json ->> '$.userMessageId' LIKE 'message:awakes:%'
     ORDER BY ordinal`,
  ).pipe(Effect.map((rows) => rows.map(({ status, hold }) => ({ status, hold }))));
  const notices = read<{ readonly message: string }>(
    "statev2.sqlite",
    `SELECT payload_json ->> '$.message' AS message
     FROM orchestration_v2_projection_turn_items
     WHERE payload_json ->> '$.type' = 'system_notice'`,
  ).pipe(Effect.map((rows) => rows.map(({ message }) => message)));
  const openRuns = read<{ readonly count: number }>(
    "statev2.sqlite",
    `SELECT count(*) AS count FROM orchestration_v2_projection_runs
     WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')`,
  ).pipe(Effect.map(([row]) => row?.count));
  const watch = read<{ readonly json: string }>(
    "awakes.sqlite",
    "SELECT watch_json AS json FROM awakes_watches",
  ).pipe(Effect.flatMap(([row]) => decodeWatch(row?.json)));

  const entries = fs.readFileString(path.join(home, "frames.ndjson")).pipe(
    Effect.map((text) => text.split("\n").filter((line) => line !== "")),
    Effect.flatMap(Effect.forEach((line) => decodeEntry(line))),
  );
  /** What reached the agent itself, whatever the server recorded of it. */
  const promptsAtAgent = Effect.fnUntraced(function* (text: string) {
    const prompts = yield* Effect.forEach(yield* entries, ({ frame }) =>
      frame?.method === "session/prompt" ? encodeJson(frame.params) : Effect.succeed(""),
    );
    return prompts.filter((prompt) => prompt.includes(text)).length;
  });

  /**
   * Reads another process's files until they show what the test waits for: that process has nothing
   * to signal this one with. Its death ends the wait at once.
   */
  const eventually = <A, E, R>(
    server: Running | undefined,
    what: string,
    look: Effect.Effect<A | undefined, E, R>,
  ) => {
    const fail = Effect.fnUntraced(function* (why: string) {
      const seen = yield* Effect.all({
        look: Effect.exit(look),
        watch: Effect.exit(watch),
        wakeRuns: Effect.exit(wakeRuns),
        wakesTaken: Effect.exit(wakesTaken),
      });
      const log = yield* fs.readFileString(at("server.log")).pipe(Effect.orElseSucceed(() => ""));
      return yield* new RealServerError({
        message: `${why} before ${what}. Now: ${yield* Effect.orDie(encodeJson(seen))}\n${log.slice(-2_000)}`,
      });
    });
    const found = look.pipe(
      // A file may not exist yet, or be half written.
      Effect.orElseSucceed(() => undefined),
      Effect.repeat({
        schedule: Schedule.spaced("25 millis"),
        until: (value) => value !== undefined,
      }),
      Effect.filterOrElse(
        (value) => value !== undefined,
        () => fail("Stopped looking"),
      ),
      Effect.timeoutOrElse({ duration: GIVE_UP_AFTER, orElse: () => fail("Gave up") }),
    );
    return server === undefined
      ? found
      : Effect.raceFirst(
          found,
          server.died.pipe(
            Effect.flatMap(({ code, signal }) => fail(`The server ended (${signal ?? code})`)),
          ),
        );
  };

  /** Starts `t3 serve` on this home. It is killed when the scope closes, if it still runs. */
  const start = Effect.fn("RealServer.start")(function* (
    options: { readonly threadId?: string; readonly killAt?: AwakesKillPoint } = {},
  ) {
    const port = yield* net.reserveLoopbackPort();
    const died = yield* Deferred.make<Death>();
    const child = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const log = NodeFS.openSync(at("server.log"), "a");
        const spawned = NodeChildProcess.spawn(
          node,
          [bin, "serve", "--host", "127.0.0.1", "--port", String(port), "--base-dir", home],
          {
            cwd: workspace,
            stdio: ["ignore", log, log],
            env: {
              ...env,
              ...(options.threadId !== undefined && {
                T3CODE_AWAKES_ENABLED: "1",
                T3CODE_AWAKES_ALLOWED_THREADS: options.threadId,
                T3CODE_AWAKES_ALLOWED_ACTIONS: "start,list,status,cancel",
              }),
              ...(options.killAt !== undefined && {
                T3CODE_AWAKES_TEST_FAULT_INJECTION: "1",
                T3CODE_AWAKES_TEST_KILL_AT: options.killAt,
                T3CODE_AWAKES_TEST_KILL_MARKER: killMarker,
              }),
            },
          },
        );
        NodeFS.closeSync(log);
        spawned.on("exit", (code, signal) =>
          Deferred.doneUnsafe(died, Effect.succeed({ code, signal })),
        );
        return spawned;
      }),
      (spawned) =>
        Effect.sync(() => spawned.kill("SIGKILL")).pipe(Effect.andThen(Deferred.await(died))),
    );
    const { pid } = child;
    if (pid === undefined) return yield* new RealServerError({ message: "No server started." });
    return {
      pid,
      died: Deferred.await(died),
      kill: Effect.sync(() => child.kill("SIGKILL")).pipe(
        Effect.andThen(Deferred.await(died)),
        Effect.asVoid,
      ),
    } satisfies Running;
  });

  const ended = (server: Running) =>
    server.died.pipe(
      Effect.timeoutOrElse({
        duration: GIVE_UP_AFTER,
        orElse: () => new RealServerError({ message: "The server is still running." }),
      }),
    );

  const ready = (server: Running) =>
    eventually(
      server,
      "it listened",
      fs.readFileString(path.join(stateDir, "server-runtime.json")).pipe(
        Effect.flatMap(decodeRuntime),
        Effect.map(({ pid }) => (pid === server.pid ? true : undefined)),
      ),
    );

  const cli = Effect.fn("RealServer.cli")((args: ReadonlyArray<string>) =>
    Effect.callback<string, RealServerError>((resume) => {
      const child = NodeChildProcess.execFile(
        node,
        [bin, ...args],
        { cwd: workspace, env },
        (error, stdout, stderr) => {
          const message = `t3 ${args.slice(0, 2).join(" ")} failed: ${(stderr || stdout).slice(-600)}`;
          resume(error === null ? Effect.succeed(stdout) : new RealServerError({ message }));
        },
      );
      return Effect.sync(() => child.kill("SIGKILL"));
    }),
  );

  /** One real turn in which the thread's agent arms a watch through the MCP tool. */
  const arm = Effect.fn("RealServer.arm")(function* (
    threadId: string,
    input: { readonly [key: string]: unknown },
  ) {
    yield* fs.writeFileString(
      path.join(home, "call-tool.json"),
      yield* encodeJson({ tool: "awakes_watch", input }),
    );
    yield* cli(["thread", "send", threadId, "Wait for the marker", "--wait"]);
    const answers = (yield* entries).flatMap(({ answer }) => answer ?? []);
    yield* watch.pipe(
      Effect.mapError(
        (cause) =>
          new RealServerError({ cause, message: `No watch was armed: ${answers.join("\n")}` }),
      ),
    );
  });

  /** A killed server cannot stop its agents; they end when their pipe to it closes. */
  const agentsGone = eventually(
    undefined,
    "its agents ended",
    entries.pipe(
      Effect.map((all) => (all.some(({ pids }) => pids?.some(isAlive)) ? undefined : true)),
    ),
  );

  // Both copy a home no server runs on, so its files are as a kill left them.
  const save = (name: string) => fs.copy(home, at("saved", name));
  const hasSaved = (name: string) => fs.exists(at("saved", name));
  const restore = Effect.fn("RealServer.restore")(function* (name: string) {
    yield* agentsGone;
    yield* fs.remove(home, { recursive: true });
    yield* fs.copy(at("saved", name), home);
  });
  /** Puts back T3 Code's main database alone, as a power cut that lost its last commits would. */
  const restoreMainDatabase = Effect.fn("RealServer.restoreMainDatabase")(function* (name: string) {
    for (const file of MAIN_DATABASE) {
      yield* fs.remove(path.join(stateDir, file), { force: true });
      const saved = at("saved", name, "userdata", file);
      if (yield* fs.exists(saved)) yield* fs.copyFile(saved, path.join(stateDir, file));
    }
  });

  /** Makes a stopped server's last wake turn older, as if the machine had been off that long. */
  const ageLastTurn = (ms: number) =>
    Effect.sync(() => {
      using file = new NodeSqlite.DatabaseSync(path.join(stateDir, "awakes.sqlite"));
      file
        .prepare(
          `UPDATE awakes_watches SET watch_json = json_set(watch_json, '$.facts.lastTurnEndedAt',
             (watch_json ->> '$.facts.lastTurnEndedAt') - ?)`,
        )
        .run(ms);
    });

  const threadId = yield* Effect.gen(function* () {
    yield* ready(yield* start());
    yield* cli(["project", "add", workspace]);
    const started = yield* cli(["thread", "start", workspace, "Hello", "--wait", "--json"]);
    return (yield* decodeStarted(started)).threadId;
  }).pipe(Effect.scoped);
  yield* agentsGone;
  yield* save("thread");
  yield* Effect.addFinalizer(() => Effect.orDie(agentsGone));

  return {
    threadId,
    marker: path.join(home, "marker"),
    killMarker,
    holdPath,
    start,
    ended,
    ready,
    arm,
    eventually,
    save,
    hasSaved,
    restore,
    restoreMainDatabase,
    ageLastTurn,
    watch,
    wakesTaken,
    wakeRuns,
    openRuns,
    notices,
    promptsAtAgent,
  };
});

export class RealServer extends Context.Service<RealServer, Effect.Success<typeof make>>()(
  "t3/testkit/RealServer",
) {}

export const layer = Layer.effect(RealServer, make).pipe(Layer.provide(NetService.layer));
