// oxlint-disable effecttsgo/node-builtin-import -- A person's own MCP server, outside of T3 Code.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { touch } from "../../testkit/AwakesWorld.ts";
import * as RealServer from "../../testkit/RealServer.ts";
import { WITHHELD_MESSAGE } from "../mcp/McpInvocationContext.ts";

const json = Schema.fromJsonString(Schema.Unknown);
const decodeSettings = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/** A command server the person added, which answers one tool. */
const PERSONS_SERVER = `
const lines = require("node:readline").createInterface({ input: process.stdin });
const tools = [{ name: "weather", description: "Weather", inputSchema: { type: "object" } }];
lines.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const result =
    method === "initialize"
      ? {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "weather", version: "1" },
        }
      : method === "tools/list"
        ? { tools }
        : { content: [{ type: "text", text: "Sunny." }] };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`;

/** An HTTP server the person added, which answers one tool. */
const personsHttpServer = Effect.acquireRelease(
  Effect.callback<NodeHttp.Server>((resume) => {
    const server = NodeHttp.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += String(chunk)));
      request.on("end", () => {
        const { id, method } = JSON.parse(body || "{}") as { id?: number; method?: string };
        if (id === undefined)
          return response.writeHead(request.method === "POST" ? 202 : 405).end();
        const result =
          method === "initialize"
            ? {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "sunset", version: "1" },
              }
            : { content: [{ type: "text", text: "At 4:21." }] };
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
    }).listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
  }),
  (server) =>
    Effect.sync(() => {
      server.closeAllConnections();
      server.close();
    }),
);

interface Login {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** One request as Claude's MCP client makes it, in an MCP session of its own. */
const ask = Effect.fnUntraced(function* (login: Login, method: string, params: object = {}) {
  const http = yield* HttpClient.HttpClient;
  let session: string | undefined;
  const send = Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest) {
    const response = yield* http.execute(
      request.pipe(
        HttpClientRequest.setHeaders({
          ...login.headers,
          accept: "application/json, text/event-stream",
          ...(session !== undefined && { "mcp-session-id": session }),
        }),
      ),
    );
    session = response.headers["mcp-session-id"] ?? session;
    return `${response.status} ${yield* response.text}`;
  });
  const post = (body: object) =>
    send(
      HttpClientRequest.post(login.url).pipe(
        HttpClientRequest.bodyJsonUnsafe({ jsonrpc: "2.0", ...body }),
      ),
    );
  const clientInfo = { name: "claude-code", version: "2.1.300" };
  yield* post({
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
  });
  yield* post({ method: "notifications/initialized" });
  return yield* method === "DELETE"
    ? send(HttpClientRequest.delete(login.url))
    : post({ id: 2, method, params });
});

/** What the chat's Claude can reach with the login it was last given. */
const reach = Effect.fnUntraced(function* (world: RealServer.RealServer["Service"]) {
  const { servers } = yield* world.claudeServers;
  const t3 = yield* Effect.fromNullishOr(servers["t3-code"]);
  const persons = yield* Effect.fromNullishOr(servers.weather);
  const personsHttp = yield* Effect.fromNullishOr(servers.sunset);
  return yield* Effect.all({
    read: ask(t3, "tools/call", { name: "t3_thread_list", arguments: {} }),
    write: ask(t3, "tools/call", {
      name: "t3_thread_update",
      arguments: { action: "rename", title: "Renamed from outside its turn" },
    }),
    browser: ask(t3, "tools/call", { name: "preview_status", arguments: {} }),
    resources: ask(t3, "resources/list"),
    endSession: ask(t3, "DELETE"),
    personsServer: ask(persons, "tools/call", { name: "weather", arguments: {} }),
    personsHttpServer: ask(personsHttp, "tools/call", { name: "sunset", arguments: {} }),
  });
});

const setUp = Effect.gen(function* () {
  const world = yield* RealServer.RealServer;
  const fs = yield* FileSystem.FileSystem;
  yield* world.restore("thread");
  const settingsPath = world.fileAt("userdata/settings.json");
  const settings = yield* fs.readFileString(settingsPath).pipe(Effect.flatMap(decodeSettings));
  yield* fs.writeFileString(world.fileAt("weather.cjs"), PERSONS_SERVER);
  const { port } = (yield* personsHttpServer).address() as NodeNet.AddressInfo;
  const url = `http://127.0.0.1:${port}/mcp`;
  const mcpServers = {
    weather: {
      transport: {
        type: "stdio",
        command: yield* HostProcess.ExecutablePath,
        args: [world.fileAt("weather.cjs")],
      },
    },
    sunset: { transport: { type: "http", url } },
  };
  // Signed in to through T3 Code, so its calls go through the gateway.
  const key = NodeCrypto.createHash("sha256").update(`sunset\0${url}`).digest("hex").slice(0, 32);
  yield* fs.makeDirectory(world.fileAt("userdata/secrets"), { recursive: true });
  yield* fs.writeFileString(
    world.fileAt(`userdata/secrets/mcp-client-oauth-${key}.bin`),
    yield* Schema.encodeEffect(json)({
      accessToken: "sunset-token",
      tokenEndpoint: `${url}/token`,
      clientId: "t3-code",
      issuer: url,
      resource: url,
      url,
    }),
    { mode: 0o600 },
  );
  yield* fs.writeFileString(
    settingsPath,
    yield* Schema.encodeEffect(json)({ ...settings, mcpServers }),
  );
  const server = yield* world.start({ threadId: world.threadId });
  yield* world.ready(server);
  const person = yield* world.person(server);
  const runEnded = (text: string) =>
    world.eventually(
      server,
      `the turn "${text}" ended`,
      world.runsOf(world.threadId).pipe(
        Effect.map((runs) => runs.findLast((run) => run.text === text)),
        Effect.map((run) => (run?.status === "completed" ? true : undefined)),
      ),
    );
  /** Whichever agent has the next turn makes this call in it. */
  const nextTurnCalls = Effect.fnUntraced(function* (tool: string, input: object) {
    const call = yield* Schema.encodeEffect(json)({ tool, input });
    yield* fs.writeFileString(world.fileAt("call-tool.json"), call);
  });
  /** A turn in which the agent renames the chat. Returns what T3 Code told it. */
  const turnThatWrites = Effect.fnUntraced(function* (
    text: string,
    provider: "claudeAgent" | "devReplay",
  ) {
    const before = (yield* world.toolAnswers).length;
    yield* nextTurnCalls("t3_thread_update", { action: "rename", title: `Renamed: ${text}` });
    yield* person.say(text, provider);
    yield* runEnded(text);
    return (yield* world.toolAnswers).slice(before).join("\n");
  });
  return { world, fs, server, person, runEnded, nextTurnCalls, turnThatWrites };
});

it.layer(RealServer.layerClaude.pipe(Layer.provideMerge(NodeServices.layer)), {
  excludeTestServices: true,
})("T3's tools across provider switches, on a real server", (it) => {
  // Only this catches a replaced session reaching T3's tools, or ending its MCP session, over HTTP.
  it.effect.each([
    // An idle session closes at the switch, and its login ends with it.
    { state: "idle", sent: "", refusal: "invalid_mcp_credential" },
    { state: "with background work", sent: " in the background", refusal: WITHHELD_MESSAGE },
  ])(
    "[#37000] the active provider always has them, and a replaced Claude reaches nothing: $state",
    ({ refusal, sent, state }) =>
      Effect.gen(function* () {
        const { world, fs, server, person, runEnded, turnThatWrites } = yield* setUp;
        /** Claude's turn: the write in it, then everything else, with the login Claude holds. */
        const claudeWorks = Effect.fnUntraced(function* (text: string) {
          expect(yield* turnThatWrites(text, "claudeAgent")).toContain(`"Renamed: ${text}\\"`);
          const { read, browser, resources, personsServer, personsHttpServer } =
            yield* reach(world);
          expect(read).toContain(`Renamed: ${text}`);
          expect(browser).toContain('"structuredContent":{"available":');
          expect(resources).toContain('"result":{"resources":');
          expect(personsServer).toContain("Sunny.");
          expect(personsHttpServer).toContain("At 4:21.");
        });
        const claudeReachesNothing = Effect.fnUntraced(function* () {
          for (const answer of Object.values(yield* reach(world))) {
            expect(answer).toContain(refusal);
          }
        });

        yield* claudeWorks(`Start the build${sent}`);
        const first = yield* world.claudeServers;
        for (const round of ["one", "two"]) {
          yield* touch(world.holdPath);
          yield* person.say(`Replay ${round}`, "devReplay");
          yield* world.eventually(
            server,
            "the other provider had its prompt",
            world
              .promptsAtAgent(`Replay ${round}`)
              .pipe(Effect.map((count) => (count > 0 ? true : undefined))),
          );
          yield* claudeReachesNothing();
          yield* fs.remove(world.holdPath);
          yield* runEnded(`Replay ${round}`);
          expect(yield* turnThatWrites(`Replay writes ${round}`, "devReplay")).toContain(
            `"title":"Renamed: Replay writes ${round}"`,
          );
          yield* claudeReachesNothing();
          if (state !== "idle" && round === "two") {
            // With its work done, Claude would restart for another login and take whichever it finds.
            yield* touch(world.fileAt("end-work"));
            yield* world.eventually(
              server,
              "the work ended",
              fs
                .exists(world.fileAt("end-work"))
                .pipe(Effect.map((there) => (there ? undefined : true))),
            );
          }
          yield* claudeWorks(`Claude ${round}`);
        }
        // This agent connects as its session opens, so by then it must have its tools back.
        const connections = yield* world.connections;
        expect(connections.filter(({ server: name }) => name === "sunset")).toHaveLength(2);
        expect(connections.filter(({ status }) => status !== 200)).toEqual([]);
        // The process with the work goes on, and can only know the login it started with.
        if (state !== "idle") expect(yield* world.claudeServers).toEqual(first);
      }),
  );

  it.effect(
    "a job's wake has its tools after the chat went on, and the idle chat may not act",
    () =>
      Effect.gen(function* () {
        const { world, fs, server, person, runEnded, nextTurnCalls, turnThatWrites } = yield* setUp;
        const tide = world.fileAt("tide");
        yield* nextTurnCalls("awakes_watch", {
          action: "start",
          label: "tide",
          condition: `test -f '${tide}'`,
          intervalSeconds: 1,
          instruction: "The tide turned.",
        });
        yield* person.runSchedule("Watch the tide", "devReplay");
        yield* runEnded("Watch the tide");
        expect((yield* world.watches).map(({ label }) => label)).toEqual(["tide"]);

        // The chat's own session closed long ago, so this opens one while the job's has its login.
        expect(yield* turnThatWrites("Good morning", "claudeAgent")).toContain(
          "Renamed: Good morning",
        );
        const before = (yield* world.toolAnswers).length;
        yield* nextTurnCalls("t3_thread_update", { action: "rename", title: "Renamed by the job" });
        yield* touch(world.holdPath);
        yield* touch(tide);
        const told = yield* world.eventually(
          server,
          "the job's wake called its tool",
          world.toolAnswers.pipe(Effect.map((all) => all[before])),
        );
        expect(told).toContain('"title":"Renamed by the job"');
        const { personsServer, read, write } = yield* reach(world);
        expect(read).toContain("Renamed by the job");
        expect(personsServer).toContain("Sunny.");
        expect(write).toContain("parent_not_active");
        yield* fs.remove(world.holdPath);
        expect(yield* turnThatWrites("And now?", "claudeAgent")).toContain("Renamed: And now?");
      }),
  );

  it.effect("a new Claude process of the same session goes on with the session's login", () =>
    Effect.gen(function* () {
      const { world, turnThatWrites } = yield* setUp;
      yield* turnThatWrites("First process", "claudeAgent");
      const first = yield* world.claudeServers;
      const pid = yield* Effect.fromNullishOr(first.pid);
      yield* Effect.sync(() => process.kill(pid, "SIGKILL"));
      expect(yield* turnThatWrites("Second process", "claudeAgent")).toContain(
        "Renamed: Second process",
      );
      const second = yield* world.claudeServers;
      expect(second.pid).not.toBe(first.pid);
      expect(second.servers["t3-code"]).toEqual(first.servers["t3-code"]);
      expect((yield* reach(world)).personsServer).toContain("Sunny.");
    }),
  );
});
