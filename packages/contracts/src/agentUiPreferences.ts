import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";

const AGENT_UI_NAVIGATION_TABS = [
  "home",
  "inbox",
  "threads",
  "pullRequests",
  "usage",
  "issues",
] as const;
type AgentUiNavigationTab = (typeof AGENT_UI_NAVIGATION_TABS)[number];

export const AGENT_UI_UNHIDEABLE_TABS = ["home", "inbox"] as const;
const AGENT_UI_HIDEABLE_NAVIGATION_TABS = ["threads", "pullRequests", "usage", "issues"] as const;
type AgentUiHideableNavigationTab = (typeof AGENT_UI_HIDEABLE_NAVIGATION_TABS)[number];
export const AGENT_UI_RAIL_PRIMARY_CAPACITY = 3;

const AGENT_UI_THEME_MODES = ["system", "light", "dark"] as const;
type AgentUiThemeMode = (typeof AGENT_UI_THEME_MODES)[number];

const AGENT_UI_THEME_IDS = [
  "t3-code",
  "t3-chat",
  "grove",
  "ocean",
  "ember",
  "iris",
  "catppuccin",
] as const;
type AgentUiThemeId = (typeof AGENT_UI_THEME_IDS)[number];

const AGENT_UI_MIN_CODE_FONT_SIZE = 8;
const AGENT_UI_MAX_CODE_FONT_SIZE = 18;

const AGENT_UI_PREFERENCE_KEYS = [
  "navigationTabOrder",
  "hiddenNavigationTabs",
  "themeMode",
  "themeId",
  "codeFontSize",
  "codeWordBreak",
] as const;
export type AgentUiPreferenceKey = (typeof AGENT_UI_PREFERENCE_KEYS)[number];

const AGENT_UI_PREFERENCE_KEY_SET: ReadonlySet<string> = new Set(AGENT_UI_PREFERENCE_KEYS);
const AGENT_UI_NAVIGATION_TAB_SET: ReadonlySet<string> = new Set(AGENT_UI_NAVIGATION_TABS);
const AGENT_UI_UNHIDEABLE_TAB_SET: ReadonlySet<string> = new Set(AGENT_UI_UNHIDEABLE_TABS);
const AGENT_UI_THEME_MODE_SET: ReadonlySet<string> = new Set(AGENT_UI_THEME_MODES);
const AGENT_UI_THEME_ID_SET: ReadonlySet<string> = new Set(AGENT_UI_THEME_IDS);

export const AgentUiNavigationTab = Schema.Literals(AGENT_UI_NAVIGATION_TABS);
export const AgentUiHideableNavigationTab = Schema.Literals(AGENT_UI_HIDEABLE_NAVIGATION_TABS);
export const AgentUiThemeMode = Schema.Literals(AGENT_UI_THEME_MODES);
export const AgentUiThemeId = Schema.Literals(AGENT_UI_THEME_IDS);
export const AgentUiCodeFontSize = Schema.Int.check(
  Schema.isBetween({ minimum: AGENT_UI_MIN_CODE_FONT_SIZE, maximum: AGENT_UI_MAX_CODE_FONT_SIZE }),
);

export const AgentUiPreferencesValues = Schema.Struct({
  navigationTabOrder: Schema.optionalKey(Schema.Array(AgentUiNavigationTab)),
  hiddenNavigationTabs: Schema.optionalKey(Schema.Array(AgentUiHideableNavigationTab)),
  themeMode: Schema.optionalKey(AgentUiThemeMode),
  themeId: Schema.optionalKey(AgentUiThemeId),
  codeFontSize: Schema.optionalKey(Schema.NullOr(AgentUiCodeFontSize)),
  codeWordBreak: Schema.optionalKey(Schema.Boolean),
});
export type AgentUiPreferencesValues = typeof AgentUiPreferencesValues.Type;

export const AgentUiPreferencesLastPatch = Schema.Struct({
  id: TrimmedNonEmptyString,
  summary: TrimmedNonEmptyString,
  updatedAt: IsoDateTime,
  previousValues: AgentUiPreferencesValues,
});
export type AgentUiPreferencesLastPatch = typeof AgentUiPreferencesLastPatch.Type;

export const AgentUiPreferencesState = Schema.Struct({
  values: AgentUiPreferencesValues.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  lastPatch: Schema.NullOr(AgentUiPreferencesLastPatch).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
});
export type AgentUiPreferencesState = typeof AgentUiPreferencesState.Type;

export const EMPTY_AGENT_UI_PREFERENCES_STATE: AgentUiPreferencesState = {
  values: {},
  lastPatch: null,
};

/**
 * Keeps pinned tabs (`home`, `inbox`) inside primary rail slots `0..capacity-1` while preserving
 * relative order of both pinned and non-pinned tabs.
 */
export function enforcePinnedNavigationTabSlots<T extends string>(
  order: readonly T[],
  pinnedTabs: readonly T[] = AGENT_UI_UNHIDEABLE_TABS as unknown as readonly T[],
  capacity = AGENT_UI_RAIL_PRIMARY_CAPACITY,
): readonly T[] {
  if (capacity <= 0 || order.length <= capacity) return order;
  const pinnedSet = new Set<T>(pinnedTabs);
  const presentPinned = order.filter((tab) => pinnedSet.has(tab));
  if (presentPinned.length === 0) return order;
  if (presentPinned.every((tab) => order.indexOf(tab) < capacity)) return order;

  const primaryNonPinnedLimit = Math.max(0, capacity - presentPinned.length);
  const primary: T[] = [];
  const overflow: T[] = [];
  let nonPinnedInPrimary = 0;

  for (const tab of order) {
    if (pinnedSet.has(tab)) {
      primary.push(tab);
    } else if (nonPinnedInPrimary < primaryNonPinnedLimit) {
      primary.push(tab);
      nonPinnedInPrimary += 1;
    } else {
      overflow.push(tab);
    }
  }
  return [...primary, ...overflow];
}

export type AgentUiPreferencesPatchValidation =
  | { readonly ok: true; readonly patch: AgentUiPreferencesValues }
  | { readonly ok: false; readonly error: string };

export function validateAndNormalizeAgentUiPreferencesPatch(
  raw: unknown,
): AgentUiPreferencesPatchValidation {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "Preferences payload must be an object." };
  }
  const entries = Object.entries(raw as Record<string, unknown>).filter(
    ([, value]) => value !== undefined,
  );
  if (entries.length === 0) {
    return {
      ok: false,
      error: `Provide at least one allowlisted preference: ${AGENT_UI_PREFERENCE_KEYS.join(", ")}.`,
    };
  }
  const disallowedKeys = entries
    .map(([key]) => key)
    .filter((key) => !AGENT_UI_PREFERENCE_KEY_SET.has(key));
  if (disallowedKeys.length > 0) {
    return {
      ok: false,
      error: `Disallowed UI preference key(s): ${disallowedKeys.join(", ")}. Allowed keys: ${AGENT_UI_PREFERENCE_KEYS.join(", ")}.`,
    };
  }

  const normalized: {
    navigationTabOrder?: ReadonlyArray<AgentUiNavigationTab>;
    hiddenNavigationTabs?: ReadonlyArray<AgentUiHideableNavigationTab>;
    themeMode?: AgentUiThemeMode;
    themeId?: AgentUiThemeId;
    codeFontSize?: number | null;
    codeWordBreak?: boolean;
  } = {};

  for (const [key, value] of entries) {
    switch (key as AgentUiPreferenceKey) {
      case "navigationTabOrder": {
        if (!Array.isArray(value) || value.length === 0) {
          return { ok: false, error: "`navigationTabOrder` must be a non-empty array of tab IDs." };
        }
        const invalid = value.filter(
          (item) => typeof item !== "string" || !AGENT_UI_NAVIGATION_TAB_SET.has(item),
        );
        if (invalid.length > 0) {
          return {
            ok: false,
            error: `Invalid tab ID(s) in \`navigationTabOrder\`: ${invalid.map(String).join(", ")}.`,
          };
        }
        const deduped = [...new Set(value as ReadonlyArray<AgentUiNavigationTab>)];
        normalized.navigationTabOrder = enforcePinnedNavigationTabSlots(deduped);
        break;
      }
      case "hiddenNavigationTabs": {
        if (!Array.isArray(value)) {
          return { ok: false, error: "`hiddenNavigationTabs` must be an array of tab IDs." };
        }
        const invalid = value.filter(
          (item) => typeof item !== "string" || !AGENT_UI_NAVIGATION_TAB_SET.has(item),
        );
        if (invalid.length > 0) {
          return {
            ok: false,
            error: `Invalid tab ID(s) in \`hiddenNavigationTabs\`: ${invalid.map(String).join(", ")}.`,
          };
        }
        const unhideable = value.filter(
          (item): item is string =>
            typeof item === "string" && AGENT_UI_UNHIDEABLE_TAB_SET.has(item),
        );
        if (unhideable.length > 0) {
          return {
            ok: false,
            error: `Cannot hide unhideable navigation tab(s): ${[...new Set(unhideable)].join(", ")}.`,
          };
        }
        normalized.hiddenNavigationTabs = [
          ...new Set(value as ReadonlyArray<AgentUiHideableNavigationTab>),
        ];
        break;
      }
      case "themeMode": {
        if (typeof value !== "string" || !AGENT_UI_THEME_MODE_SET.has(value)) {
          return {
            ok: false,
            error: `\`themeMode\` must be one of: ${AGENT_UI_THEME_MODES.join(", ")}.`,
          };
        }
        normalized.themeMode = value as AgentUiThemeMode;
        break;
      }
      case "themeId": {
        if (typeof value !== "string" || !AGENT_UI_THEME_ID_SET.has(value)) {
          return {
            ok: false,
            error: `\`themeId\` must be one of: ${AGENT_UI_THEME_IDS.join(", ")}.`,
          };
        }
        normalized.themeId = value as AgentUiThemeId;
        break;
      }
      case "codeFontSize": {
        if (value === null) {
          normalized.codeFontSize = null;
          break;
        }
        if (typeof value !== "number" || !Number.isFinite(value)) {
          return { ok: false, error: "`codeFontSize` must be a finite number or null." };
        }
        normalized.codeFontSize = Math.min(
          AGENT_UI_MAX_CODE_FONT_SIZE,
          Math.max(AGENT_UI_MIN_CODE_FONT_SIZE, Math.round(value)),
        );
        break;
      }
      case "codeWordBreak": {
        if (typeof value !== "boolean") {
          return { ok: false, error: "`codeWordBreak` must be a boolean." };
        }
        normalized.codeWordBreak = value;
        break;
      }
    }
  }

  return { ok: true, patch: normalized };
}

const THEME_LABELS: Readonly<Record<AgentUiThemeId, string>> = {
  "t3-code": "T3 Code",
  "t3-chat": "T3 Chat",
  grove: "Grove",
  ocean: "Ocean",
  ember: "Ember",
  iris: "Iris",
  catppuccin: "Catppuccin",
};

const THEME_MODE_LABELS: Readonly<Record<AgentUiThemeMode, string>> = {
  light: "Light",
  dark: "Dark",
  system: "System",
};

export function formatAgentUiPreferencesSummary(patch: AgentUiPreferencesValues): string {
  const parts: string[] = [];
  if (patch.themeMode !== undefined && patch.themeId !== undefined) {
    parts.push(`${THEME_MODE_LABELS[patch.themeMode]} ${THEME_LABELS[patch.themeId]} theme`);
  } else if (patch.themeMode !== undefined) {
    parts.push(`${THEME_MODE_LABELS[patch.themeMode]} theme`);
  } else if (patch.themeId !== undefined) {
    parts.push(`${THEME_LABELS[patch.themeId]} theme`);
  }
  if (patch.codeFontSize !== undefined) {
    parts.push(patch.codeFontSize === null ? "Default code size" : `Code ${patch.codeFontSize}pt`);
  }
  if (patch.codeWordBreak !== undefined) {
    parts.push(patch.codeWordBreak ? "Code wrap on" : "Code wrap off");
  }
  if (patch.navigationTabOrder !== undefined && patch.hiddenNavigationTabs !== undefined) {
    parts.push("Updated rail tabs");
  } else if (patch.navigationTabOrder !== undefined) {
    parts.push("Updated rail order");
  } else if (patch.hiddenNavigationTabs !== undefined) {
    parts.push("Updated hidden tabs");
  }
  return parts.join(" · ") || "Updated UI preferences";
}

export function applyAgentUiPreferencesPatch(
  current: AgentUiPreferencesState | undefined,
  patch: AgentUiPreferencesValues,
  meta: { readonly id: string; readonly updatedAt: string },
): AgentUiPreferencesState {
  const previousValues = current?.values ?? {};
  return {
    values: { ...previousValues, ...patch },
    lastPatch: {
      id: meta.id,
      summary: formatAgentUiPreferencesSummary(patch),
      updatedAt: meta.updatedAt,
      previousValues,
    },
  };
}

export function undoAgentUiPreferencesPatch(
  current: AgentUiPreferencesState | undefined,
): AgentUiPreferencesState | null {
  if (!current?.lastPatch) return null;
  return {
    values: current.lastPatch.previousValues,
    lastPatch: null,
  };
}

export function omitAgentUiPreferenceKeys(
  current: AgentUiPreferencesState | undefined,
  keys: ReadonlyArray<AgentUiPreferenceKey>,
): AgentUiPreferencesState | null {
  if (!current) return null;
  let changed = false;
  const nextValues: Record<string, unknown> = { ...current.values };
  for (const key of keys) {
    if (nextValues[key] !== undefined) {
      delete nextValues[key];
      changed = true;
    }
  }
  if (!changed) return null;
  return {
    values: nextValues as AgentUiPreferencesValues,
    lastPatch: current.lastPatch,
  };
}
