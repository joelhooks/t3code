import {
  AgentUiPreferencesLastPatch,
  AgentUiPreferencesValues,
} from "@t3tools/contracts/agentUiPreferences";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const UiPreferencesTool = Tool.make("t3_ui_preferences", {
  description:
    "Read, update, or undo allowlisted UI preferences (`navigationTabOrder`, `hiddenNavigationTabs`, `themeMode`, `themeId`, `codeFontSize`, `codeWordBreak`). Rejects all other keys; `home` and `inbox` stay visible in rail slots 1-3.",
  parameters: Schema.Struct({
    action: Schema.Literals(["get", "set", "undo"]),
    preferences: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Unknown).annotate({
        description: "Allowlisted preference overrides for action `set`.",
      }),
    ),
  }),
  success: Schema.Struct({
    values: AgentUiPreferencesValues,
    lastPatch: Schema.NullOr(AgentUiPreferencesLastPatch),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerSettings.ServerSettingsService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Update UI preferences")
  .annotate(Tool.Destructive, false);

export const UiPreferencesToolkit = Toolkit.make(UiPreferencesTool);
