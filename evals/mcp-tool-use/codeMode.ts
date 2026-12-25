/**
 * T3's code mode for an eval thread. The tool list comes from T3's own `/mcp` route, asked as a
 * Claude session that can run programs asks it, so descriptions and `tool_execute` are the
 * checkout's. Programs run in T3's sandbox with its allowlist and limits; the eval answers the
 * calls they make from the case's world, as it answers the agent's own.
 */
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { MCP_TOOL_EXPOSURE_HEADER } from "@t3tools/provider-core/server/mcpSession";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import type * as McpServer from "effect/ai/McpServer";
import type * as Tool from "effect/ai/Tool";
import type * as Toolkit from "effect/ai/Toolkit";
import * as HttpRouter from "effect/http/HttpRouter";

import * as CodeMode from "../../apps/server/src/mcp/codeMode.ts";
import * as McpHttpServer from "../../apps/server/src/mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../apps/server/src/mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../../apps/server/src/mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../../apps/server/src/mcp/McpToolAccess.ts";
import { liveThreadShell } from "../../apps/server/src/mcp/McpToolAccess.testkit.ts";
import * as ThreadManagementService from "../../apps/server/src/orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../apps/server/src/serverSettings.ts";

export const TOOL_EXECUTE = CodeMode.TOOL_EXECUTE;

const threadId = ThreadId.make("mcp-tool-use-eval");
const providerInstanceId = ProviderInstanceId.make("claudeAgent");
const PROTOCOL = "2025-06-18";
const CAPABILITIES: ReadonlyArray<McpInvocationContext.McpCapability> = [
  "preview",
  "orchestration",
  "worktree",
  "device",
  "pull-requests",
  "issues",
  "background-wait",
];

const ListedTool = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  inputSchema: Schema.Unknown,
});
const decodeListing = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ result: Schema.Struct({ tools: Schema.Array(ListedTool) }) }),
  ),
);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
export type CodeModeTools = ReadonlyMap<string, typeof ListedTool.Type>;

type AnyToolkit = Toolkit.Toolkit<Record<string, Tool.Any>>;

// A listing reads none of the services the handlers would, so the layer's own needs are left out.
const register = McpHttpServer.toolkitRegistration as unknown as (
  toolkit: AnyToolkit,
  handlers: unknown,
) => Layer.Layer<never, never, McpServer.McpServer>;

/** Registers `toolkit` as T3 does, with handlers that a listing never runs. */
const listedOnly = (toolkit: AnyToolkit) => {
  const handlers = Object.keys(toolkit.tools).map(
    (name) =>
      [
        name,
        McpToolAccess.reads(() => Effect.die(new Error(`${name} has no handler here.`))),
      ] as const,
  );
  return register(toolkit, McpToolAccess.toLayer(toolkit, Object.fromEntries(handlers) as never));
};

/** The tools T3 lists to a Claude session that can run programs, by bare name. */
export const listCodeModeTools = Effect.fn("evaluateMcpToolUse.listCodeModeTools")(function* (
  toolkits: ReadonlyArray<AnyToolkit>,
) {
  const scope: McpInvocationContext.McpThreadInvocationScope = {
    environmentId: EnvironmentId.make("00000000-0000-4000-8000-0000000000e0"),
    requestNamespace: "mcp-tool-use-eval",
    thread: { threadId, providerSessionId: "mcp-tool-use-eval", providerInstanceId },
    client: undefined,
    capabilities: new Set(CAPABILITIES),
    issuedAt: 0,
  };
  const registrations = Layer.mergeAll(
    McpHttpServer.layerToolSearch,
    ...toolkits.map(listedOnly),
  ).pipe(
    Layer.provide(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadShell: () => Effect.succeed({ ...liveThreadShell(threadId), providerInstanceId }),
      }),
    ),
  );
  const server = McpHttpServer.layerMcpTransport(registrations).pipe(
    Layer.provide(FeatureFlags.layerTest({ codeMode: true, homeWidgets: true })),
    Layer.provide(
      Layer.mock(McpSessionRegistry.McpSessionRegistry)({ resolve: () => Effect.succeed(scope) }),
    ),
    // The runner drops what a case's settings hide, so everything a setting shows is listed here.
    Layer.provide(
      ServerSettings.layerTest({
        agentFeedback: { mode: "auto" },
        threadGroupsEnabled: true,
        workflowsEnabled: true,
      }),
    ),
    Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
  );
  // The transport's optional services stay absent, as `serviceOption` allows.
  const { handler, dispose } = HttpRouter.toWebHandler(
    server as unknown as Layer.Layer<never, never, HttpRouter.HttpRouter>,
    { disableLogger: true },
  );
  const post = Effect.fnUntraced(function* (message: object, session?: string) {
    const body = yield* encodeJson({ jsonrpc: "2.0", ...message });
    const request = new Request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: "Bearer mcp-tool-use-eval",
        [MCP_TOOL_EXPOSURE_HEADER]: "code",
        ...(session === undefined
          ? {}
          : { "mcp-session-id": session, "mcp-protocol-version": PROTOCOL }),
      },
      body,
    });
    return yield* Effect.promise(() => handler(request));
  });
  return yield* Effect.gen(function* () {
    const initialize = yield* post({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL,
        capabilities: {},
        clientInfo: { name: "claude-code", version: "2.1.0" },
      },
    });
    const response = yield* post(
      { id: 2, method: "tools/list", params: {} },
      initialize.headers.get("mcp-session-id") ?? "",
    );
    const { result } = yield* Effect.promise(() => response.text()).pipe(
      Effect.flatMap(decodeListing),
    );
    const tools: CodeModeTools = new Map(result.tools.map((tool) => [tool.name, tool]));
    if (!tools.has(TOOL_EXECUTE)) {
      return yield* Effect.die(new Error("T3 lists no tool_execute to a code mode session."));
    }
    return tools;
  }).pipe(Effect.ensuring(Effect.promise(() => dispose())));
});

const decodeProgram = Schema.decodeUnknownOption(
  Schema.Struct({
    code: Schema.String.check(Schema.isMaxLength(CodeMode.MAX_CODE_CHARS)),
    timeoutMs: Schema.optional(Schema.Number),
  }),
);
const programs = CodeMode.make();

/** Runs an agent's `tool_execute` input, answering each call it makes with `call`. */
export const runProgram = async (
  input: unknown,
  tools: CodeModeTools,
  call: (tool: string, args: Record<string, unknown>) => Promise<CodeMode.CallOutcome>,
) => {
  const program = Option.getOrUndefined(decodeProgram(input));
  if (program === undefined) return { text: "tool_execute needs `code`.", isError: true };
  const { result } = await programs.run({
    code: program.code,
    timeoutMs: Math.min(program.timeoutMs ?? CodeMode.DEFAULT_TIMEOUT_MS, CodeMode.MAX_TIMEOUT_MS),
    tools: [...tools.keys()],
    call,
    signal: new AbortController().signal,
  });
  const fitted = CodeMode.fitResult(result, CodeMode.MAX_RESULT_BYTES);
  return { text: JSON.stringify(fitted), isError: !fitted.ok };
};
