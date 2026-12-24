import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import { AwakesWatchRecord } from "@t3tools/contracts/awakes";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as AwakesService from "../../../awakes/AwakesService.ts";
import { CHECK_STARTED } from "../../../awakes/checkRunner.ts";
import { isAwakesAllowedForThread } from "../../../awakes/gate.ts";
import { claudeWatchHooks } from "../../../awakes/subagents.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../../processRunner.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

function setAwakesEnv(options: {
  readonly enabled?: string | undefined;
  readonly threads?: string | undefined;
  readonly actions?: string | undefined;
}) {
  if (options.enabled === undefined) delete process.env.T3CODE_AWAKES_ENABLED;
  else process.env.T3CODE_AWAKES_ENABLED = options.enabled;
  if (options.threads === undefined) delete process.env.T3CODE_AWAKES_ALLOWED_THREADS;
  else process.env.T3CODE_AWAKES_ALLOWED_THREADS = options.threads;
  if (options.actions === undefined) delete process.env.T3CODE_AWAKES_ALLOWED_ACTIONS;
  else process.env.T3CODE_AWAKES_ALLOWED_ACTIONS = options.actions;
}

const previousAwakesEnabled = process.env.T3CODE_AWAKES_ENABLED;
beforeEach(async () => {
  setAwakesEnv({ enabled: "1" });
  await vouch();
});
afterEach(() => {
  setAwakesEnv({ enabled: previousAwakesEnabled });
});

const threadId = ThreadId.make("thread:awakes-mcp");
const otherThreadId = ThreadId.make("thread:awakes-mcp-other");
const supervisedThreadId = ThreadId.make("thread:awakes-mcp-supervised");

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "awakes", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "awakes", version: "1" },
  },
  requestMetadata: { "claudecode/toolUseId": "own-call" },
  getClient: Effect.die("unused"),
});

const taskThreadId = ThreadId.make("thread:awakes-mcp-task");
const remoteTaskThreadId = ThreadId.make("thread:awakes-mcp-remote-task");

/** Has Claude's hook see the main agent make a call, whose id every call below carries. */
const vouch = () => {
  const input = {
    hook_event_name: "PreToolUse",
    session_id: "session",
    transcript_path: "",
    cwd: "/work",
    tool_name: "mcp__t3-code__awakes_watch",
    tool_input: { action: "start" },
    tool_use_id: "own-call",
  } as const;
  const { signal } = new AbortController();
  return claudeWatchHooks("t3-code").PreToolUse?.[0]?.hooks[0]?.(input, "own-call", { signal });
};

/** What T3 Code's session manager gives such a thread's session. */
const watchesOf = (caller: ThreadId): ReadonlyArray<McpInvocationContext.McpCapability> =>
  caller === taskThreadId || !isAwakesAllowedForThread(caller) ? [] : ["watches"];

const call = (
  tool: string,
  args: Record<string, unknown>,
  caller: ThreadId = threadId,
  capabilities = watchesOf(caller),
) =>
  Effect.flatMap(McpServer.McpServer, (server) =>
    server.callTool({ name: tool, arguments: args }),
  ).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "awakes-session",
      thread: {
        threadId: caller,
        providerSessionId: "awakes-session",
        providerInstanceId: ProviderInstanceId.make("codex"),
        subagent: caller === taskThreadId,
      },
      client: undefined,
      issuedAt: 0,
      capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration", ...capabilities]),
      toolExposure: "deferred-proxy",
    }),
    Effect.provideService(McpSchema.McpServerClient, client),
  );

const awakes = (
  args: Record<string, unknown>,
  caller?: ThreadId,
  capabilities?: ReadonlyArray<McpInvocationContext.McpCapability>,
) => call("awakes_watch", args, caller, capabilities);

const failureText = (result: McpSchema.CallToolResult) => {
  const [content] = result.content;
  return result.isError === true && content?.type === "text" ? content.text : undefined;
};

const decodeWatch = Schema.decodeUnknownEffect(Schema.Struct({ watch: AwakesWatchRecord }));
const watchOf = (result: McpSchema.CallToolResult) =>
  decodeWatch(result.structuredContent).pipe(Effect.map(({ watch }) => watch));

const layerThreads = Layer.effect(
  ThreadManagementService.ThreadManagementService,
  Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
    ThreadManagementService.ThreadManagementService.of({
      ...real,
      getThreadShell: (id) =>
        Effect.succeed({
          ...McpToolAccessTestkit.liveThreadShell(id, {
            runtimeMode: id === supervisedThreadId ? "approval-required" : "full-access",
          }),
          worktreePath: import.meta.dirname,
          ...(id === remoteTaskThreadId
            ? {
                delegatedFrom: {
                  environmentId: EnvironmentId.make("env-elsewhere"),
                  threadId,
                  title: "Elsewhere",
                },
              }
            : {}),
        }),
    }),
  ),
);

/** No command passes, so every watch stays armed until the test ends it. */
const layerShell = Layer.succeed(ProcessRunner.ProcessRunner, {
  run: ({ onStdoutChunk }) => {
    onStdoutChunk?.(new TextEncoder().encode(CHECK_STARTED));
    return Effect.succeed({
      stdout: "",
      stderr: "",
      code: ChildProcessSpawner.ExitCode(1),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
  },
});

const layerServer = Layer.mergeAll(
  McpHttpServer.layerAwakesToolkit,
  McpHttpServer.layerToolSearch,
).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(AwakesService.layer),
  Layer.provide(Layer.merge(layerThreads, layerShell)),
  Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "awakes-mcp" })),
);

const until = { action: "start", label: "Build", command: "test -f ready" };
const machine = {
  initial: "building",
  sensors: { built: { condition: "test -f built", intervalSeconds: 30 } },
  states: {
    building: { on: { built: "done" } },
    done: { entry: [{ wake: "Ship it." }], final: true },
  },
};

it.effect("arms, reads and ends watches through awakes_watch", () =>
  Effect.gen(function* () {
    const build = yield* watchOf(yield* awakes(until));
    expect(build).toMatchObject({ kind: "until", status: "active", threadId, intervalMs: 30_000 });
    const sweep = yield* watchOf(
      yield* awakes({
        action: "repeat",
        label: "Sweep",
        intervalMs: 600_000,
        expiresInMs: 3_600_000,
        instruction: "Sweep the queue.",
      }),
    );
    const release = yield* watchOf(
      yield* awakes({ action: "machine", label: "Release", machine }, otherThreadId),
    );
    expect(release).toMatchObject({ kind: "machine", currentState: "building" });

    const labels = (result: McpSchema.CallToolResult) =>
      (result.structuredContent as { watches: ReadonlyArray<{ label: string }> }).watches
        .map(({ label }) => label)
        .sort();
    expect(labels(yield* awakes({ action: "list" }))).toEqual(["Build", "Sweep"]);
    // A session from before this was removed can still ask for every thread's watches.
    expect(yield* Effect.flip(awakes({ action: "list", allThreads: true }))).toMatchObject({
      _tag: "InvalidParams",
      message: expect.stringContaining('Unknown argument "allThreads"'),
    });

    // Another thread's watch reads as one that does not exist.
    for (const action of ["status", "cancel", "complete"]) {
      const refused = failureText(yield* awakes({ action, watchId: release.id }));
      const missing = failureText(yield* awakes({ action, watchId: "awake-missing" }));
      expect(refused).toContain("This thread has no watch with id");
      expect(refused?.replaceAll(release.id, "awake-missing")).toBe(missing);
    }
    expect(
      yield* watchOf(yield* awakes({ action: "status", watchId: release.id }, otherThreadId)),
    ).toMatchObject({ label: "Release", status: "active" });

    expect(yield* watchOf(yield* awakes({ action: "cancel", watchId: build.id }))).toMatchObject({
      status: "cancelled",
      nextDueAt: null,
    });
    expect(yield* watchOf(yield* awakes({ action: "complete", watchId: sweep.id }))).toMatchObject({
      status: "completed",
    });
    expect((yield* awakes({ action: "list" })).structuredContent).toMatchObject({
      watches: [],
      activeCount: 0,
    });
    expect(labels(yield* awakes({ action: "list", includeCompleted: true }))).toEqual([
      "Build",
      "Sweep",
    ]);
  }).pipe(Effect.provide(layerServer)),
);

it.effect("refuses commands from a thread without full access, and machines that cannot end", () =>
  Effect.gen(function* () {
    // The server runs these itself, so allowing them would bypass the thread's approvals.
    for (const args of [
      until,
      { action: "machine", label: "Release", machine },
      {
        action: "repeat",
        label: "Gated",
        intervalMs: 600_000,
        expiresInMs: 3_600_000,
        instruction: "Look.",
        command: "true",
      },
    ]) {
      expect(failureText(yield* awakes(args, supervisedThreadId))).toContain("capability_denied");
    }
    const plain = yield* awakes(
      {
        action: "repeat",
        label: "Plain",
        intervalMs: 600_000,
        expiresInMs: 3_600_000,
        instruction: "Look.",
      },
      supervisedThreadId,
    );
    expect(yield* watchOf(plain)).toMatchObject({ status: "active" });

    const endless = { ...machine, states: { building: { on: { built: "building" } } } };
    expect(
      failureText(yield* awakes({ action: "machine", label: "Release", machine: endless })),
    ).toContain("no final state is reachable");
    expect(failureText(yield* awakes({ ...until, cwd: "missing-folder" }))).toContain(
      "is not a folder",
    );
  }).pipe(Effect.provide(layerServer)),
);

it.effect("arms nothing from text with a secret in it, and never repeats the secret", () =>
  Effect.gen(function* () {
    const secret = ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0", "A1b2C3d4E5f6G7h8I9j0"].join("");
    for (const [field, args] of [
      ["label", { ...until, label: secret }],
      ["command", { ...until, command: `curl -u me:${secret} https://api.example.com` }],
      ["instruction", { ...until, instruction: `Sign in with ${secret}.` }],
      [
        "machine.sensors.built.condition",
        {
          action: "machine",
          label: "Release",
          machine: { ...machine, sensors: { built: { condition: secret, intervalSeconds: 30 } } },
        },
      ],
      // The check of the machine itself would otherwise answer with the unknown state's name.
      [
        "machine.initial",
        { action: "machine", label: "Release", machine: { ...machine, initial: secret } },
      ],
    ] as const) {
      const refused = failureText(yield* awakes(args));
      expect(refused).toContain(`\`${field}\` looks like it contains a GitHub token`);
      expect(refused).not.toContain(secret.slice(4));
    }
    expect((yield* awakes({ action: "list", includeCompleted: true })).structuredContent).toEqual({
      watches: [],
      activeCount: 0,
    });
  }).pipe(Effect.provide(layerServer)),
);

it.effect("is hidden from a delegated task, and refuses one from another machine", () =>
  Effect.gen(function* () {
    const query = { query: "wait until a command passes" };
    expect((yield* call("tool_search", query, taskThreadId)).structuredContent).toMatchObject({
      tools: [],
    });
    expect(yield* Effect.flip(awakes(until, taskThreadId))).toMatchObject({
      _tag: "InvalidParams",
    });
    expect(failureText(yield* awakes(until, remoteTaskThreadId, ["own-watches"]))).toContain(
      "A delegated task cannot arm a watch",
    );
    expect((yield* awakes({ action: "list" }, remoteTaskThreadId)).structuredContent).toMatchObject(
      {
        watches: [],
      },
    );
  }).pipe(Effect.provide(layerServer)),
);

it.effect(
  "lets a thread whose provider cannot be checked see and end its watches, not arm one",
  () =>
    Effect.gen(function* () {
      const { id } = yield* watchOf(yield* awakes(until));
      const own = ["own-watches"] as const;
      const query = { query: "wait until a command passes" };
      expect((yield* call("tool_search", query, threadId, own)).structuredContent).toMatchObject({
        tools: [{ name: "awakes_watch" }],
      });
      const refused = failureText(yield* awakes(until, threadId, own));
      expect(refused).toContain("this thread can't arm new watches");
      expect(refused).toContain("`schedule_task`");
      expect((yield* awakes({ action: "list" }, threadId, own)).structuredContent).toMatchObject({
        activeCount: 1,
      });
      expect(
        yield* watchOf(yield* awakes({ action: "cancel", watchId: id }, threadId, own)),
      ).toMatchObject({ status: "cancelled" });

      expect((yield* call("tool_search", query, threadId, [])).structuredContent).toMatchObject({
        tools: [],
      });
      expect(yield* Effect.flip(awakes(until, threadId, []))).toMatchObject({
        _tag: "InvalidParams",
      });
    }).pipe(Effect.provide(layerServer)),
);

it.effect("is found by tool_search and runs through tool_call", () =>
  Effect.gen(function* () {
    const found = yield* call("tool_search", { query: "wait until a command passes" });
    expect(found.structuredContent).toMatchObject({
      tools: [{ name: "awakes_watch", inputSchema: { type: "object" } }],
    });
    const armed = yield* call("tool_call", { name: "awakes_watch", arguments: until });
    expect(yield* watchOf(armed)).toMatchObject({ label: "Build", status: "active" });
  }).pipe(Effect.provide(layerServer)),
);

it.effect(
  "stays hidden and refuses calls unless T3CODE_AWAKES_ENABLED and allowlists permit it",
  () =>
    Effect.gen(function* () {
      yield* Effect.sync(() => setAwakesEnv({}));
      const hidden = yield* call("tool_search", { query: "wait until a command passes" });
      expect(hidden.structuredContent).toMatchObject({ tools: [] });
      const refused = yield* Effect.flip(awakes(until));
      expect(refused).toMatchObject({ _tag: "InvalidParams" });

      yield* Effect.sync(() =>
        setAwakesEnv({ enabled: "1", threads: threadId, actions: "start,list" }),
      );
      const hiddenFromOther = yield* call(
        "tool_search",
        { query: "wait until a command passes" },
        otherThreadId,
      );
      expect(hiddenFromOther.structuredContent).toMatchObject({ tools: [] });
      const wrongThread = yield* Effect.flip(awakes(until, otherThreadId));
      expect(wrongThread).toMatchObject({ _tag: "InvalidParams" });
      expect(
        failureText(
          yield* awakes({
            action: "repeat",
            label: "Blocked",
            intervalMs: 600_000,
            expiresInMs: 3_600_000,
            instruction: "No.",
          }),
        ),
      ).toContain("not allowed");
      expect(yield* watchOf(yield* awakes(until, threadId))).toMatchObject({
        label: "Build",
        status: "active",
      });
    }).pipe(Effect.provide(layerServer)),
);
