import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { AgentUiPreferencesState } from "@t3tools/contracts/agentUiPreferences";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

const threadId = ThreadId.make("thread:ui-prefs-mcp");

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "ui-prefs", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "ui-prefs", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const callUiPrefs = (args: Record<string, unknown>) =>
  Effect.flatMap(McpServer.McpServer, (server) =>
    server.callTool({ name: "t3_ui_preferences", arguments: args }),
  ).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "ui-prefs-session",
      thread: {
        threadId,
        providerSessionId: "ui-prefs-session",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration"] as const),
      toolExposure: "deferred-proxy",
    }),
    Effect.provideService(McpSchema.McpServerClient, client),
  );

const decodeState = Schema.decodeUnknownEffect(AgentUiPreferencesState);
const failureText = (result: McpSchema.CallToolResult) => {
  const [content] = result.content;
  return result.isError === true && content?.type === "text" ? content.text : undefined;
};

const layerThreads = Layer.effect(
  ThreadManagementService.ThreadManagementService,
  Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
    ThreadManagementService.ThreadManagementService.of({
      ...real,
      getThreadShell: (id) =>
        Effect.succeed({
          ...McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "full-access" }),
          worktreePath: import.meta.dirname,
        }),
    }),
  ),
);

const layerServer = Layer.mergeAll(McpHttpServer.layerUiPreferencesToolkit).pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
  Layer.provide(NodeCrypto.layerSecureRandom),
  Layer.provide(layerThreads),
  Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "ui-prefs-mcp" })),
);

it.layer(layerServer)("t3_ui_preferences", (it) => {
  it.effect(
    "gets, sets allowlisted prefs with clamping and rail guards, rejects forbidden keys, and undoes",
    () =>
      Effect.gen(function* () {
        const initial = yield* callUiPrefs({ action: "get" });
        expect(initial.isError).not.toBe(true);
        expect(yield* decodeState(initial.structuredContent)).toEqual({
          values: {},
          lastPatch: null,
        });

        const forbidden = yield* callUiPrefs({
          action: "set",
          preferences: { toolCallVisibility: "hideAll", workingShelfEnabled: false },
        });
        expect(failureText(forbidden)).toContain("Disallowed UI preference key(s)");

        const hiddenHome = yield* callUiPrefs({
          action: "set",
          preferences: { hiddenNavigationTabs: ["home"] },
        });
        expect(failureText(hiddenHome)).toContain("Cannot hide unhideable navigation tab(s): home");

        const updated = yield* callUiPrefs({
          action: "set",
          preferences: {
            themeMode: "dark",
            themeId: "grove",
            codeFontSize: 99,
            codeWordBreak: false,
            navigationTabOrder: ["pullRequests", "usage", "issues", "home", "inbox", "threads"],
          },
        });
        expect(updated.isError).not.toBe(true);
        const saved = yield* decodeState(updated.structuredContent);
        expect(saved.values).toEqual({
          themeMode: "dark",
          themeId: "grove",
          codeFontSize: 18,
          codeWordBreak: false,
          navigationTabOrder: ["pullRequests", "home", "inbox", "usage", "issues", "threads"],
        });
        expect(saved.lastPatch?.previousValues).toEqual({});
        expect(saved.lastPatch?.summary).toBe(
          "Dark Grove theme · Code 18pt · Code wrap off · Updated rail order",
        );

        const settings = yield* ServerSettings.ServerSettingsService;
        expect((yield* settings.getSettings).agentUiPreferences).toEqual(saved);

        const undone = yield* callUiPrefs({ action: "undo" });
        expect(undone.isError).not.toBe(true);
        expect(yield* decodeState(undone.structuredContent)).toEqual({
          values: {},
          lastPatch: null,
        });

        const secondUndo = yield* callUiPrefs({ action: "undo" });
        expect(failureText(secondUndo)).toContain("No recent UI preference change to undo");
      }),
  );
});
