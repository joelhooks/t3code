// oxlint-disable effecttsgo/node-builtin-import -- Owns a real server process: its exact pid, its signals and its database files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { AwakesMachineDefinition } from "@t3tools/contracts/awakes";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import { processesHolding } from "../src/persistence/openDatabaseFiles.ts";
import type { AwakesHoldPoint, AwakesKillPoint } from "../src/awakes/faultInjection.ts";
import type { AwakesSendFault } from "../src/awakes/sendFault.ts";
import { createWatch, StoredWatch } from "../src/awakes/watchState.ts";
import { ownedAgentSlice } from "../src/process/agentScope.ts";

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
const encodeWatch = Schema.encodeEffect(Schema.fromJsonString(StoredWatch));
/** What the tool command prints for a call that T3 Code refused. */
const decodeRefusal = json(
  Schema.Struct({
    isError: Schema.Literal(true),
    content: Schema.Tuple([
      Schema.Struct({ text: Schema.fromJsonString(Schema.Struct({ message: Schema.String })) }),
    ]),
  }),
);
const decodePublished = json(
  Schema.Struct({
    threadId: Schema.String,
    state: Schema.NullOr(
      Schema.Struct({
        phase: Schema.String,
        threadTitle: Schema.String,
        projectTitle: Schema.String,
        deepLink: Schema.String,
        updatedAt: Schema.String,
      }),
    ),
  }),
);
/** A line of `RecordingReplayAgent`. */
const decodeEntry = json(
  Schema.Struct({
    pids: Schema.optional(Schema.Array(Schema.Number)),
    answer: Schema.optional(Schema.String),
    connected: Schema.optional(Schema.Struct({ server: Schema.String, status: Schema.Number })),
    servers: Schema.optional(
      Schema.Record(
        Schema.String,
        Schema.Struct({
          url: Schema.String,
          headers: Schema.Record(Schema.String, Schema.String),
        }),
      ),
    ),
    frame: Schema.optional(
      Schema.Struct({
        method: Schema.optional(Schema.String),
        params: Schema.optional(Schema.Unknown),
      }),
    ),
  }),
);

/**
 * The machine's PATH for a server with an empty home. mise's launchers find no tools there, so each
 * one that T3 Code looks for, such as Codex, would be downloaded into every test's home. Node also
 * comes last by its own folder, for a machine that has it only through such a launcher.
 */
const withoutMiseLaunchers = (hostPath: string, nodeFolder: string): string =>
  [
    ...hostPath
      .split(NodePath.delimiter)
      .filter(
        (folder) =>
          folder !== "" && !/[/\\]mise[/\\](?:shims|command-wrappers)(?:[/\\]|$)/u.test(folder),
      ),
    nodeFolder,
  ].join(NodePath.delimiter);

/**
 * The processes of one test home, by what no other home has: a control group in its agents' slice, or
 * a working folder inside it. Empty without /proc, where T3 Code starts nothing that stays.
 */
const processesOf = (root: string, slice: string): ReadonlyArray<number> => {
  const belongs = (pid: string) => {
    try {
      return (
        NodeFS.readlinkSync(`/proc/${pid}/cwd`).startsWith(`${root}/`) ||
        NodeFS.readFileSync(`/proc/${pid}/cgroup`, "utf8").includes(`/${slice}/`)
      );
    } catch {
      // It ended, or it is another user's.
      return false;
    }
  };
  if (!NodeFS.existsSync("/proc")) return [];
  return NodeFS.readdirSync("/proc")
    .filter((name) => /^\d+$/u.test(name) && belongs(name))
    .map(Number);
};

/** Names the wait that hangs; nothing passes by reaching it. */
const PORT_TRIES = 5;
const GIVE_UP_AFTER = "30 seconds";
/** For the one wait that is itself a minute long: the idle gap between two wakes. */
const LONG_GIVE_UP_AFTER = "90 seconds";

/** Off, so that no run can reach a paid model. */
const REAL_PROVIDERS = ["codex", "claudeAgent", "cursor", "muse", "pi", "opencode", "antigravity"];

const PROVIDER_MODELS = {
  claudeAgent: {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-haiku-4-5",
  },
  devReplay: { instanceId: ProviderInstanceId.make("devReplay"), model: "multi-turn" },
};

const MAIN_DATABASE = ["statev2.sqlite", "statev2.sqlite-wal", "statev2.sqlite-shm"];

interface Death {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface Running {
  readonly pid: number;
  readonly origin: string;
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

/** One prompt a provider took. */
export interface Taken {
  readonly messageId: string;
  readonly text: string;
  readonly startedAt: number;
  readonly completedAt: number | null;
}

/**
 * One T3 home in a temp folder and the real `t3 serve` processes that run on it, one at a time. The
 * agent is the free dev replay agent, or a stand-in for the Claude program under the real Claude
 * adapter, so real turns run without a model or the network.
 */
const make = Effect.fnUntraced(function* (agentKind: "replay" | "claude") {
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
  const standIn = yield* path.fromFileUrl(new URL("./StandInClaude.ts", import.meta.url));
  const claude = at("claude");
  const clockModule = new URL("./MovableClock.ts", import.meta.url).href;
  const clockPath = path.join(home, "clock-offset");

  const published: Array<string> = [];
  /** Stands in for the service that alerts phones, and only keeps what it is told. */
  const phones = yield* Effect.acquireRelease(
    Effect.callback<NodeHttp.Server>((resume) => {
      const listening = NodeHttp.createServer((request, response) => {
        let body = "";
        request.on("data", (chunk) => (body += String(chunk)));
        request.on("end", () => {
          published.push(body);
          response.end();
        });
      }).listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
    }),
    (listening) =>
      Effect.sync(() => {
        listening.closeAllConnections();
        listening.close();
      }),
  );
  const { port: phonesPort } = phones.address() as NodeNet.AddressInfo;

  const env = {
    PATH: withoutMiseLaunchers(hostEnvironment.PATH ?? "", path.dirname(node)),
    TMPDIR: at("tmp"),
    HOME: at("user"),
    // T3 Code also asks mise itself for Claude, which would fetch the release list of every tool.
    MISE_OFFLINE: "1",
    T3CODE_HOME: home,
    T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
    T3CODE_TELEMETRY_ENABLED: "0",
  };
  yield* Effect.forEach([stateDir, workspace, env.TMPDIR, env.HOME, at("saved")], (directory) =>
    fs.makeDirectory(directory, { recursive: true }),
  );
  yield* fs.writeFileString(claude, `#!/bin/sh\nexec '${node}' '${standIn}' '${home}' "$@"\n`);
  yield* fs.chmod(claude, 0o755);
  const writeSettings = Effect.fnUntraced(function* (continueThreadsAfterServerUpdate: boolean) {
    const settings = yield* encodeJson({
      keepAwakeWhileAgentsWork: false,
      continueThreadsAfterServerUpdate,
      defaultModelSelection:
        agentKind === "claude" ? PROVIDER_MODELS.claudeAgent : PROVIDER_MODELS.devReplay,
      providerInstances: {
        ...Object.fromEntries(
          REAL_PROVIDERS.map((driver) => [
            driver,
            driver === "claudeAgent" && agentKind === "claude"
              ? { driver, enabled: true, config: { binaryPath: claude } }
              : {
                  driver,
                  enabled: false,
                  ...(driver === "codex" && { config: { binaryPath: "-" } }),
                },
          ]),
        ),
        devReplay: {
          driver: "acpRegistry",
          displayName: "Replay (dev)",
          enabled: true,
          config: { source: "local", commandPath: node, commandArgs: [agent, home] },
        },
      },
    });
    yield* fs.writeFileString(path.join(stateDir, "settings.json"), settings);
  });
  yield* writeSettings(true);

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

  /** Provider turns, not runs: a run is marked running before its agent has the prompt. */
  const promptsTaken = read<{
    readonly messageId: string;
    readonly text: string;
    readonly startedAt: string;
    readonly completedAt: string | null;
  }>(
    "statev2.sqlite",
    `SELECT message.message_id AS messageId, message.payload_json ->> '$.text' AS text,
       turn.started_at AS startedAt, turn.completed_at AS completedAt
     FROM orchestration_v2_projection_provider_turns AS turn
     JOIN orchestration_v2_projection_run_attempts AS attempt
       ON attempt.attempt_id = turn.run_attempt_id
     JOIN orchestration_v2_projection_runs AS run ON run.run_id = attempt.run_id
     JOIN orchestration_v2_projection_messages AS message
       ON message.message_id = run.payload_json ->> '$.userMessageId'
     WHERE coalesce(turn.payload_json ->> '$.promptDropped', 0) = 0
     ORDER BY turn.started_at`,
  ).pipe(
    Effect.map((rows) =>
      rows.map((row): Taken => ({
        ...row,
        startedAt: Date.parse(row.startedAt),
        completedAt: row.completedAt === null ? null : Date.parse(row.completedAt),
      })),
    ),
  );
  const wakesTaken = promptsTaken.pipe(
    Effect.map((all) =>
      all.flatMap(({ messageId, text }) => (messageId.startsWith("message:awakes:") ? [text] : [])),
    ),
  );
  const wakeRuns = read<{ readonly status: string; readonly hold: string | null }>(
    "statev2.sqlite",
    `SELECT status, payload_json ->> '$.queueHoldReason' AS hold
     FROM orchestration_v2_projection_runs
     WHERE payload_json ->> '$.userMessageId' LIKE 'message:awakes:%'
     ORDER BY ordinal`,
  ).pipe(Effect.map((rows) => rows.map(({ status, hold }) => ({ status, hold }))));
  /** The status of every turn recorded for a wake, ended ones included. */
  const wakeTurns = read<{
    readonly status: string;
  }>(
    "statev2.sqlite",
    `SELECT turn.status AS status
     FROM orchestration_v2_projection_provider_turns AS turn
     JOIN orchestration_v2_projection_run_attempts AS attempt
       ON attempt.attempt_id = turn.run_attempt_id
     JOIN orchestration_v2_projection_runs AS run ON run.run_id = attempt.run_id
     WHERE run.payload_json ->> '$.userMessageId' LIKE 'message:awakes:%'
     ORDER BY turn.started_at`,
  ).pipe(Effect.map((rows) => rows.map(({ status }) => status)));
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
  /** What waits in every thread's queue. The mail relay delivers nothing while any of it is held. */
  const queue = read<{ readonly text: string; readonly held: number | null }>(
    "statev2.sqlite",
    `SELECT message.payload_json ->> '$.text' AS text, run.payload_json ->> '$.queueHeld' AS held
     FROM orchestration_v2_projection_runs AS run
     JOIN orchestration_v2_projection_messages AS message
       ON message.message_id = run.payload_json ->> '$.userMessageId'
     WHERE run.status = 'queued' ORDER BY run.ordinal`,
  ).pipe(Effect.map((rows) => rows.map(({ text, held }) => ({ text, held: held === 1 }))));
  const watches = read<{ readonly json: string }>(
    "awakes.sqlite",
    "SELECT watch_json AS json FROM awakes_watches ORDER BY watch_json ->> '$.createdAt'",
  ).pipe(Effect.flatMap(Effect.forEach(({ json }) => decodeWatch(json))));
  const watch = watches.pipe(
    Effect.flatMap(([first]) =>
      first === undefined
        ? new RealServerError({ message: "No watch is saved." })
        : Effect.succeed(first),
    ),
  );
  /** Every send of a wake the thread has on record, and whether it was accepted. */
  const wakeReceipts = read<{ readonly status: string }>(
    "statev2.sqlite",
    `SELECT status FROM orchestration_command_receipts
     WHERE command_id LIKE 'server:awakes:awake-%' ORDER BY accepted_at`,
  ).pipe(Effect.map((rows) => rows.map(({ status }) => status)));
  const approvals = read<{ readonly status: string }>(
    "statev2.sqlite",
    "SELECT status FROM orchestration_v2_projection_runtime_requests",
  ).pipe(Effect.map((rows) => rows.map(({ status }) => status)));

  const entries = fs.readFileString(path.join(home, "frames.ndjson")).pipe(
    Effect.map((text) => text.split("\n").filter((line) => line !== "")),
    Effect.flatMap(Effect.forEach((line) => decodeEntry(line))),
  );
  /** Every run of a thread in order: its prompt, how it ended, and the code of its error. */
  const runsOf = (thread: string) =>
    read<{ readonly text: string; readonly status: string; readonly error: string | null }>(
      "statev2.sqlite",
      `SELECT message.payload_json ->> '$.text' AS text, run.status AS status,
         (SELECT item.payload_json ->> '$.failure.code'
          FROM orchestration_v2_projection_turn_items AS item
          WHERE item.run_id = run.run_id AND item.payload_json ->> '$.type' = 'error') AS error
       FROM orchestration_v2_projection_runs AS run
       JOIN orchestration_v2_projection_messages AS message
         ON message.message_id = run.payload_json ->> '$.userMessageId'
       WHERE run.thread_id = '${thread}' ORDER BY run.ordinal`,
    );
  /** What reached the agent itself, whatever the server recorded of it. */
  const promptsAtAgent = Effect.fnUntraced(function* (text: string) {
    const prompts = yield* Effect.forEach(yield* entries, ({ frame }) =>
      frame?.method === "session/prompt" ? encodeJson(frame.params) : Effect.succeed(""),
    );
    return prompts.filter((prompt) => prompt.includes(text)).length;
  });
  /** The pid of the stand-in Claude that took the last prompt with this text. */
  const agentWith = Effect.fnUntraced(function* (text: string) {
    let agent: number | undefined;
    for (const { frame, pids } of yield* entries) {
      if (frame?.method !== "session/prompt") continue;
      if ((yield* encodeJson(frame.params)).includes(text)) agent = pids?.[0];
    }
    return agent;
  });

  /** The MCP servers a stand-in Claude was last given, with the login for each, and its pid. */
  const claudeServers = entries.pipe(
    Effect.map((all) => all.findLast(({ servers }) => servers !== undefined)),
    Effect.map((given) => ({ pid: given?.pids?.[0], servers: given?.servers ?? {} })),
  );
  /** What the person's own servers answered replay agents that connected to them, oldest first. */
  const connections = entries.pipe(
    Effect.map((all) => all.flatMap(({ connected }) => (connected ? [connected] : []))),
  );
  /** What T3 Code's tools told the agents, oldest first. */
  const toolAnswers = entries.pipe(
    Effect.map((all) => all.flatMap(({ answer }) => (answer === undefined ? [] : [answer]))),
  );

  /** Fails with the end of the server's log, which is gone with the test's home. */
  const failWithLog = Effect.fnUntraced(function* (why: string) {
    const log = yield* readLog;
    return yield* new RealServerError({
      message: `${why}\nDatabases open before its start: ${heldBefore || "none"}. Open now: ${(yield* databasesHeld) || "none"}.\n${log.slice(-6_000)}`,
    });
  });

  /**
   * Reads another process's files until they show what the test waits for: that process has nothing
   * to signal this one with. Its death ends the wait at once.
   */
  const eventually = <A, E, R>(
    server: Running | undefined,
    what: string,
    look: Effect.Effect<A | undefined, E, R>,
    giveUpAfter: typeof GIVE_UP_AFTER | typeof LONG_GIVE_UP_AFTER = GIVE_UP_AFTER,
  ) => {
    const fail = Effect.fnUntraced(function* (why: string) {
      const seen = yield* Effect.all({
        look: Effect.exit(look),
        watches: Effect.exit(watches),
        wakeRuns: Effect.exit(wakeRuns),
        wakesTaken: Effect.exit(wakesTaken),
      });
      return yield* failWithLog(
        `${why} before ${what}. Now: ${yield* Effect.orDie(encodeJson(seen))}`,
      );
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
      Effect.timeoutOrElse({ duration: giveUpAfter, orElse: () => fail("Gave up") }),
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

  interface StartOptions {
    readonly threadId?: string;
    readonly killAt?: AwakesKillPoint;
    readonly holdAt?: AwakesHoldPoint;
    readonly refuseSend?: AwakesSendFault;
    readonly alertsPhones?: boolean;
    /** Set last, such as a `PATH` with stand-ins for the system's own programs. */
    readonly env?: NodeJS.ProcessEnv;
  }

  /** What still had the databases open just before the last start: a killed server can leave some. */
  let heldBefore = "";
  const databasesHeld = Effect.sync(() =>
    (processesHolding(`${stateDir}/`) ?? [])
      .flatMap(({ files, name, pid }) => {
        const databases = files.filter((file) => file.includes(".sqlite"));
        return databases.length === 0 ? [] : [`${name} ${pid}: ${databases.join(", ")}`];
      })
      .join("; "),
  );

  const launch = Effect.fn("RealServer.launch")(function* (options: StartOptions, port: number) {
    heldBefore = yield* databasesHeld;
    const died = yield* Deferred.make<Death>();
    const child = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const log = NodeFS.openSync(at("server.log"), "a");
        const spawned = NodeChildProcess.spawn(
          node,
          [
            "--import",
            clockModule,
            bin,
            "serve",
            "--host",
            "127.0.0.1",
            "--port",
            String(port),
            "--base-dir",
            home,
          ],
          {
            cwd: workspace,
            stdio: ["ignore", log, log],
            env: {
              ...env,
              T3_REAL_SERVER_CLOCK: clockPath,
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
              ...(options.holdAt !== undefined && {
                T3CODE_AWAKES_TEST_FAULT_INJECTION: "1",
                T3CODE_AWAKES_TEST_HOLD_AT: options.holdAt,
                T3CODE_AWAKES_TEST_KILL_MARKER: killMarker,
              }),
              ...(options.alertsPhones === true && {
                T3CODE_AGENT_AWARENESS_MIRROR_URL: `http://127.0.0.1:${phonesPort}`,
              }),
              ...(options.refuseSend !== undefined && {
                T3CODE_AWAKES_TEST_FAULT_INJECTION: "1",
                T3CODE_AWAKES_TEST_REFUSE_SEND: options.refuseSend,
              }),
              ...options.env,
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
      origin: `http://127.0.0.1:${port}`,
      died: Deferred.await(died),
      kill: Effect.sync(() => child.kill("SIGKILL")).pipe(
        Effect.andThen(Deferred.await(died)),
        Effect.asVoid,
      ),
    } satisfies Running;
  });

  const readLog = fs.readFileString(at("server.log")).pipe(Effect.orElseSucceed(() => ""));

  /** Starts `t3 serve` on this home. It is killed when the scope closes, if it still runs. */
  const start = Effect.fn("RealServer.start")(function* (options: StartOptions = {}) {
    for (let attempt = 1; ; attempt += 1) {
      const logged = (yield* readLog).length;
      const server = yield* launch(options, yield* net.reserveLoopbackPort());
      yield* Effect.raceFirst(server.died, Effect.ignore(ready(server)));
      // A port is only free until something else takes it, which a busy machine soon does.
      const lostPort = (yield* readLog).slice(logged).includes("EADDRINUSE");
      if (!lostPort || attempt === PORT_TRIES) return server;
      yield* server.died;
    }
  });

  const ended = (server: Running) =>
    server.died.pipe(
      Effect.timeoutOrElse({
        duration: GIVE_UP_AFTER,
        orElse: () => new RealServerError({ message: "The server is still running." }),
      }),
    );

  /** Waits for a server to be killed, by itself or by the test. Any other end fails. */
  const killed = (server: Running) =>
    ended(server).pipe(
      Effect.filterOrElse(
        ({ signal }) => signal === "SIGKILL",
        ({ code, signal }) =>
          failWithLog(`The server ended (${signal ?? code}) instead of being killed.`),
      ),
    );

  const ready = (server: Running) =>
    eventually(
      server,
      "it listened",
      fs.readFileString(path.join(stateDir, "server-runtime.json")).pipe(
        Effect.flatMap(decodeRuntime),
        Effect.map(({ pid }) => (pid === server.pid ? true : undefined)),
      ),
      LONG_GIVE_UP_AFTER,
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

  /** Another agent's message, and by default its whole turn. */
  const mail = Effect.fn("RealServer.mail")((to: string, text: string, wait = true) =>
    cli(["thread", "send", to, text, ...(wait ? ["--wait"] : [])]),
  );

  /** One real turn in which the thread's agent calls an MCP tool. Returns what it was told. */
  const callTool = Effect.fn("RealServer.callTool")(function* (
    threadId: string,
    input: { readonly [key: string]: unknown },
    tool = "awakes_watch",
    /** What only the Claude stand-in can do: a call by a subagent of its own, or without hooks. */
    claude: { readonly agentId?: string; readonly bare?: boolean } = {},
  ) {
    yield* fs.writeFileString(
      path.join(home, "call-tool.json"),
      yield* encodeJson({ tool, input, ...claude }),
    );
    const before = (yield* toolAnswers).length;
    yield* mail(threadId, "Wait for the marker");
    const answer = (yield* toolAnswers)[before];
    if (answer === undefined) {
      return yield* new RealServerError({ message: "The agent did not call the tool." });
    }
    return yield* decodeRefusal(answer).pipe(
      Effect.map(({ content }) => content[0].text.message),
      Effect.orElseSucceed(() => answer),
    );
  });

  /** Has the thread's agent arm a watch, and returns the watch. */
  const arm = Effect.fn("RealServer.arm")(function* (
    threadId: string,
    input: { readonly [key: string]: unknown },
  ) {
    const answer = yield* callTool(threadId, input);
    const armed = (yield* watches.pipe(Effect.orElseSucceed(() => []))).find(
      ({ label }) => label === input.label,
    );
    return armed ?? (yield* new RealServerError({ message: `No watch was armed: ${answer}` }));
  });

  /** Saves a watch as if the thread had armed it, for an agent with no tool. No server may run. */
  const saveArmed = Effect.fn("RealServer.saveArmed")(function* (
    input:
      | { readonly label: string; readonly command: string; readonly instruction: string }
      | { readonly label: string; readonly machine: AwakesMachineDefinition },
  ) {
    const [thread] = yield* read<{ readonly projectId: string }>(
      "statev2.sqlite",
      `SELECT payload_json ->> '$.projectId' AS projectId
       FROM orchestration_v2_projection_threads WHERE thread_id = '${threadId}'`,
    );
    if (thread === undefined) return yield* new RealServerError({ message: "No thread is saved." });
    const watch = createWatch(
      {
        id: `awake-${input.label.replaceAll(" ", "-")}`,
        threadId: ThreadId.make(threadId),
        projectId: ProjectId.make(thread.projectId),
        label: input.label,
        definition: {
          cwd: workspace,
          checkTimeoutMs: 30_000,
          expiresAt: null,
          ...("machine" in input
            ? { kind: "machine" as const, machine: input.machine }
            : {
                kind: "until" as const,
                command: input.command,
                intervalMs: 1_000,
                wake: "agent" as const,
                instruction: input.instruction,
              }),
        },
      },
      yield* Clock.currentTimeMillis,
    );
    const saved = yield* encodeWatch(watch);
    yield* Effect.sync(() => {
      using file = new NodeSqlite.DatabaseSync(path.join(stateDir, "awakes.sqlite"));
      file.exec(
        "CREATE TABLE IF NOT EXISTS awakes_watches (watch_id TEXT PRIMARY KEY, watch_json TEXT NOT NULL)",
      );
      file.prepare("INSERT INTO awakes_watches VALUES (?, ?)").run(watch.id, saved);
    });
  });

  /** The person at the app: signed in like the web client, over the same socket and HTTP API. */
  const person = Effect.fn("RealServer.person")(function* (server: Running) {
    const token = (yield* cli(["auth", "session", "issue", "--token-only"])).trim();
    const http = yield* HttpApiClient.make(EnvironmentHttpApi, {
      baseUrl: server.origin,
      transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
    });
    const { ticket } = yield* http.auth.webSocketTicket({ headers: {} });
    const socketUrl = new URL("/ws", server.origin.replace("http", "ws"));
    socketUrl.searchParams.set("orchestrationProtocol", String(ORCHESTRATION_PROTOCOL_VERSION));
    socketUrl.searchParams.set("wsTicket", Redacted.value(ticket));
    const protocol = yield* Layer.build(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(Socket.layerWebSocket(socketUrl.href)),
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(Socket.layerWebSocketConstructorGlobal),
      ),
    );
    const client = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
    const self = ThreadId.make(threadId);
    let sent = 0;
    const dispatch = (command: (commandId: CommandId) => OrchestrationV2Command) =>
      Effect.suspend(() =>
        client["orchestration.dispatchCommand"](
          command(CommandId.make(`person:${server.pid}:${sent++}`)),
        ),
      );
    return {
      /** With an instance, the message also moves the thread to that provider. */
      say: (text: string, provider?: "claudeAgent" | "devReplay") =>
        dispatch((commandId) => ({
          type: "message.dispatch",
          commandId,
          threadId: self,
          messageId: MessageId.make(`person:${text}`),
          text,
          attachments: [],
          ...(provider && { modelSelection: PROVIDER_MODELS[provider] }),
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        })),
      /** Runs a schedule in the thread once, in a session of its own beside the conversation. */
      runSchedule: Effect.fnUntraced(function* (
        prompt: string,
        provider: "claudeAgent" | "devReplay",
      ) {
        const [thread] = yield* read<{ readonly projectId: string }>(
          "statev2.sqlite",
          `SELECT payload_json ->> '$.projectId' AS projectId
           FROM orchestration_v2_projection_threads WHERE thread_id = '${threadId}'`,
        );
        const { task } = yield* client["scheduledTasks.upsert"]({
          title: prompt,
          prompt,
          enabled: true,
          schedule: { type: "interval", everyMs: 24 * 60 * 60 * 1_000 },
          projectId: ProjectId.make(thread?.projectId ?? ""),
          threadId: self,
          threadMode: "fresh_session",
          workspaceStrategy: { type: "root" },
          modelSelection: PROVIDER_MODELS[provider],
          runtimeMode: "full-access",
          interactionMode: "default",
        });
        yield* client["scheduledTasks.runNow"]({ id: task.id });
      }),
      /** Forks the thread where it is now. */
      fork: (to: string) =>
        dispatch((commandId) => ({
          type: "thread.fork",
          commandId,
          sourceThreadId: self,
          targetThreadId: ThreadId.make(to),
          sourcePoint: { type: "latest_stable" },
          createdBy: "user",
          creationSource: "web",
        })),
      /** What the app's Stop button sends. */
      stop: dispatch((commandId) => ({ type: "thread.stop", commandId, threadId: self })),
      resumeQueue: dispatch((commandId) => ({ type: "queue.resume", commandId, threadId: self })),
      setAccess: (runtimeMode: RuntimeMode) =>
        dispatch((commandId) => ({
          type: "thread.runtime-mode.set",
          commandId,
          threadId: self,
          runtimeMode,
        })),
      runWake: (watchId: string) => http.awakes.run({ headers: {}, payload: { watchId } }),
      cancelWatch: (watchId: string) => http.awakes.cancel({ headers: {}, payload: { watchId } }),
      dropWake: (watchId: string) =>
        http.awakes.cancel({ headers: {}, payload: { watchId, wakeOnly: true } }),
      /** The app's default list, which leaves out watches that have nothing left to do. */
      listWatches: http.awakes
        .list({ headers: {}, query: { threadId: self } })
        .pipe(Effect.map(({ watches: listed }) => listed)),
      /** Moves the server's clock on, then touches the thread so that its watches look at it. */
      advanceClock: Effect.fnUntraced(function* (ms: number) {
        const before = yield* fs.readFileString(clockPath).pipe(Effect.orElseSucceed(() => "0"));
        const offset = String(Number(before) + ms);
        yield* fs.writeFileString(`${clockPath}.next`, offset);
        yield* fs.rename(`${clockPath}.next`, clockPath);
        yield* eventually(
          server,
          "its clock moved",
          fs
            .readFileString(`${clockPath}.seen`)
            .pipe(Effect.map((seen) => (seen === offset ? true : undefined))),
        );
        yield* dispatch((commandId) => ({
          type: "thread.metadata.update",
          commandId,
          threadId: self,
          title: `Clock moved ${offset} ms`,
        }));
      }),
    };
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

  /** Changes a stopped server's file, to what another server or a badly timed death would leave. */
  const rewrite = (database: "awakes.sqlite" | "statev2.sqlite", sql: string) =>
    Effect.sync(() => {
      using file = new NodeSqlite.DatabaseSync(path.join(stateDir, database));
      file.exec(sql);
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

  // The placeholder that keeps an agent's scope open outlives a killed server, for the next one on the
  // same home to stop. This home has no next one. Added first, so it runs after all servers ended.
  const slice = ownedAgentSlice(stateDir);
  const realRoot = yield* fs.realPath(root);
  yield* Effect.addFinalizer(() =>
    eventually(
      undefined,
      "everything on its home ended",
      Effect.sync(() => {
        const left = processesOf(realRoot, slice);
        for (const pid of left) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // It ended by itself.
          }
        }
        return left.length === 0 ? true : undefined;
      }),
    ).pipe(
      Effect.andThen(
        // systemd keeps the emptied slice; without systemd there is none.
        Effect.callback<void>((resume) => {
          NodeChildProcess.execFile("systemctl", ["--user", "stop", slice], () =>
            resume(Effect.void),
          );
        }),
      ),
      Effect.orDie,
    ),
  );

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
    cli,
    read,
    /** The PATH of its servers, for a test that has to put something before it. */
    path: env.PATH,
    marker: path.join(home, "marker"),
    killMarker,
    holdPath,
    approvalPath: path.join(home, "ask-approval"),
    downPath: path.join(home, "agent-down"),
    fileAt: (name: string) => path.join(home, name),
    start,
    ended,
    killed,
    ready,
    arm,
    saveArmed,
    continueAfterRestart: writeSettings,
    callTool,
    mail,
    person,
    /** Another thread in the same project. */
    startThread: cli(["thread", "start", workspace, "Hello", "--wait", "--json"]).pipe(
      Effect.flatMap(decodeStarted),
      Effect.map((started) => started.threadId),
    ),
    eventually,
    eventuallyAfterAMinute: <A, E, R>(
      server: Running,
      what: string,
      look: Effect.Effect<A | undefined, E, R>,
    ) => eventually(server, what, look, LONG_GIVE_UP_AFTER),
    save,
    hasSaved,
    restore,
    restoreMainDatabase,
    rewrite,
    ageLastTurn,
    watch,
    watches,
    promptsTaken,
    runsOf,
    wakesTaken,
    wakeReceipts,
    approvals,
    wakeRuns,
    wakeTurns,
    openRuns,
    /** Every state phones were told of, oldest first. A null one takes the thread's last back. */
    published: Effect.suspend(() => Effect.forEach(published, (body) => decodePublished(body))),
    queue,
    notices,
    promptsAtAgent,
    agentWith,
    claudeServers,
    connections,
    toolAnswers,
  };
});

export class RealServer extends Context.Service<
  RealServer,
  Effect.Success<ReturnType<typeof make>>
>()("t3/testkit/RealServer") {}

const layerWith = (agentKind: "replay" | "claude") =>
  Layer.effect(RealServer, make(agentKind)).pipe(
    Layer.provide(NetService.layer),
    Layer.provideMerge(FetchHttpClient.layer),
  );

export const layer = layerWith("replay");

/** The real Claude adapter and SDK over a stand-in for the program they launch. */
export const layerClaude = layerWith("claude");
