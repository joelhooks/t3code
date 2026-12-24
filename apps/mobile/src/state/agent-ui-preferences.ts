import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  omitAgentUiPreferenceKeys,
  undoAgentUiPreferencesPatch,
  type AgentUiPreferenceKey,
  type AgentUiPreferencesLastPatch,
  type AgentUiPreferencesState,
  type AgentUiPreferencesValues,
} from "@t3tools/contracts/agentUiPreferences";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { createMobileThemePairPatch } from "../lib/mobileTheme";
import type { Preferences } from "../persistence/mobile-preferences";
import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom } from "./preferences";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";

export interface ActiveAgentUiPreferences {
  readonly environmentId: EnvironmentId;
  readonly state: AgentUiPreferencesState;
}

export interface ActiveAgentUiUndoPatch {
  readonly environmentId: EnvironmentId;
  readonly lastPatch: AgentUiPreferencesLastPatch;
}

function hasAnyValue(values: AgentUiPreferencesValues): boolean {
  return (
    values.navigationTabOrder !== undefined ||
    values.hiddenNavigationTabs !== undefined ||
    values.themeMode !== undefined ||
    values.themeId !== undefined ||
    values.codeFontSize !== undefined ||
    values.codeWordBreak !== undefined
  );
}

export function selectActiveAgentUiPreferences(
  configs: ReadonlyMap<
    EnvironmentId,
    { readonly settings: { readonly agentUiPreferences?: AgentUiPreferencesState | undefined } }
  >,
): ActiveAgentUiPreferences | null {
  let newestWithPatch: ActiveAgentUiPreferences | null = null;
  let fallbackWithValues: ActiveAgentUiPreferences | null = null;
  for (const [environmentId, config] of configs.entries()) {
    const state = config.settings.agentUiPreferences;
    if (!state) continue;
    if (state.lastPatch) {
      if (
        newestWithPatch === null ||
        state.lastPatch.updatedAt > newestWithPatch.state.lastPatch!.updatedAt
      ) {
        newestWithPatch = { environmentId, state };
      }
    } else if (fallbackWithValues === null && hasAnyValue(state.values)) {
      fallbackWithValues = { environmentId, state };
    }
  }
  return newestWithPatch ?? fallbackWithValues;
}

export function mergeAgentUiPreferences(
  local: Preferences,
  overrides: AgentUiPreferencesValues | null | undefined,
): Preferences {
  if (!overrides || !hasAnyValue(overrides)) return local;
  return {
    ...local,
    ...(overrides.navigationTabOrder !== undefined
      ? { navigationTabOrder: overrides.navigationTabOrder }
      : {}),
    ...(overrides.hiddenNavigationTabs !== undefined
      ? { hiddenNavigationTabs: overrides.hiddenNavigationTabs }
      : {}),
    ...(overrides.themeMode !== undefined ? { themeMode: overrides.themeMode } : {}),
    ...(overrides.themeId !== undefined ? createMobileThemePairPatch(overrides.themeId) : {}),
    ...(overrides.codeFontSize !== undefined ? { codeFontSize: overrides.codeFontSize } : {}),
    ...(overrides.codeWordBreak !== undefined ? { codeWordBreak: overrides.codeWordBreak } : {}),
  };
}

const suppressedKeysAtom = Atom.make<{
  readonly patchId: string;
  readonly keys: ReadonlySet<AgentUiPreferenceKey>;
}>({ patchId: "", keys: new Set<AgentUiPreferenceKey>() }).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:agent-ui-preferences:suppressed"),
);

const dismissedPatchIdsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:agent-ui-preferences:dismissed"),
);

export const activeAgentUiPreferencesAtom = Atom.make((get) =>
  selectActiveAgentUiPreferences(get(environmentServerConfigsAtom)),
).pipe(Atom.keepAlive, Atom.withLabel("mobile:agent-ui-preferences:active"));

export const effectiveAgentUiPreferencesValuesAtom = Atom.make(
  (get): AgentUiPreferencesValues | null => {
    const active = get(activeAgentUiPreferencesAtom);
    if (!active) return null;
    const suppressed = get(suppressedKeysAtom);
    const currentPatchId = active.state.lastPatch?.id ?? "";
    if (suppressed.keys.size === 0 || suppressed.patchId !== currentPatchId) {
      return active.state.values;
    }
    const filtered: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(active.state.values)) {
      if (value !== undefined && !suppressed.keys.has(key as AgentUiPreferenceKey)) {
        filtered[key] = value;
      }
    }
    return filtered as AgentUiPreferencesValues;
  },
).pipe(Atom.keepAlive, Atom.withLabel("mobile:agent-ui-preferences:values"));

export const effectiveMobilePreferencesAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  const overrides = get(effectiveAgentUiPreferencesValuesAtom);
  return AsyncResult.map(preferences, (local) => mergeAgentUiPreferences(local, overrides));
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:preferences:effective"));

export const activeAgentUiUndoPatchAtom = Atom.make((get): ActiveAgentUiUndoPatch | null => {
  const active = get(activeAgentUiPreferencesAtom);
  const lastPatch = active?.state.lastPatch ?? null;
  if (!active || !lastPatch) return null;
  if (get(dismissedPatchIdsAtom).has(lastPatch.id)) return null;
  return { environmentId: active.environmentId, lastPatch };
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:agent-ui-preferences:undo-patch"));

export function dismissAgentUiUndoPatch(patchId: string): void {
  appAtomRegistry.update(dismissedPatchIdsAtom, (current) => {
    if (current.has(patchId)) return current;
    const next = new Set(current);
    next.add(patchId);
    return next;
  });
}

/** Manual Settings edits take precedence immediately and clear matching server overrides. */
export function clearAgentUiPreferenceOverrides(keys: ReadonlyArray<AgentUiPreferenceKey>): void {
  if (keys.length === 0) return;
  const active = appAtomRegistry.get(activeAgentUiPreferencesAtom);
  if (active) {
    const patchId = active.state.lastPatch?.id ?? "";
    appAtomRegistry.update(suppressedKeysAtom, (current) => {
      const nextKeys =
        current.patchId === patchId ? new Set(current.keys) : new Set<AgentUiPreferenceKey>();
      for (const key of keys) nextKeys.add(key);
      return { patchId, keys: nextKeys };
    });
  }
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  for (const [environmentId, config] of configs.entries()) {
    const nextState = omitAgentUiPreferenceKeys(config.settings.agentUiPreferences, keys);
    if (!nextState) continue;
    void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
      environmentId,
      input: { patch: { agentUiPreferences: nextState } },
    });
  }
}

export async function undoAgentUiPreferences(): Promise<boolean> {
  const active = appAtomRegistry.get(activeAgentUiPreferencesAtom);
  if (!active?.state.lastPatch) return false;
  const restored = undoAgentUiPreferencesPatch(active.state);
  if (!restored) return false;
  const patchId = active.state.lastPatch.id;
  appAtomRegistry.set(suppressedKeysAtom, { patchId: "", keys: new Set<AgentUiPreferenceKey>() });
  const result = await runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
    environmentId: active.environmentId,
    input: { patch: { agentUiPreferences: restored } },
  });
  if (AsyncResult.isSuccess(result)) {
    dismissAgentUiUndoPatch(patchId);
    return true;
  }
  return false;
}
