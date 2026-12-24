import {
  EMPTY_AGENT_UI_PREFERENCES_STATE,
  applyAgentUiPreferencesPatch,
  undoAgentUiPreferencesPatch,
  validateAndNormalizeAgentUiPreferencesPatch,
  type AgentUiPreferencesState,
} from "@t3tools/contracts/agentUiPreferences";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { UiPreferencesToolkit } from "./tools.ts";

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const readAgentUiPreferences = Effect.fn("UiPreferences.read")(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const current = yield* settings.getSettings.pipe(Effect.mapError(() => unavailable()));
  return current.agentUiPreferences ?? EMPTY_AGENT_UI_PREFERENCES_STATE;
});

const applyAgentUiPreferences = Effect.fn("UiPreferences.set")(function* (rawPreferences: unknown) {
  const validation = validateAndNormalizeAgentUiPreferencesPatch(rawPreferences);
  if (!validation.ok) {
    return yield* invalidRequest(validation.error);
  }
  const settings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const current = yield* settings.getSettings.pipe(Effect.mapError(() => unavailable()));
  const nextState = applyAgentUiPreferencesPatch(current.agentUiPreferences, validation.patch, {
    id: yield* random.uuidV4(),
    updatedAt: DateTime.formatIso(yield* DateTime.now),
  });
  const saved = yield* settings
    .updateSettings({ agentUiPreferences: nextState })
    .pipe(Effect.mapError(() => unavailable()));
  return saved.agentUiPreferences ?? nextState;
});

const undoAgentUiPreferences = Effect.fn("UiPreferences.undo")(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const current = yield* settings.getSettings.pipe(Effect.mapError(() => unavailable()));
  const restored = undoAgentUiPreferencesPatch(current.agentUiPreferences);
  if (restored === null) {
    return yield* invalidRequest("No recent UI preference change to undo.");
  }
  const saved = yield* settings
    .updateSettings({ agentUiPreferences: restored })
    .pipe(Effect.mapError(() => unavailable()));
  return saved.agentUiPreferences ?? restored;
});

export const layer = McpToolAccess.toLayer(UiPreferencesToolkit, {
  t3_ui_preferences: McpToolAccess.either(
    ({ action }) => action === "get",
    McpToolAccess.reads(
      (): Effect.Effect<
        AgentUiPreferencesState,
        OrchestratorMcpFailure,
        ServerSettings.ServerSettingsService
      > => readAgentUiPreferences(),
    ),
    McpToolAccess.writesEnvironment(({ action, preferences }, check) =>
      Effect.gen(function* () {
        yield* check;
        if (action === "undo") {
          return yield* undoAgentUiPreferences();
        }
        return yield* applyAgentUiPreferences(preferences);
      }),
    ),
  ),
});
