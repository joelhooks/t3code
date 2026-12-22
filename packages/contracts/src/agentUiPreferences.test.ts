import { describe, expect, it } from "vite-plus/test";
import {
  applyAgentUiPreferencesPatch,
  enforcePinnedNavigationTabSlots,
  formatAgentUiPreferencesSummary,
  undoAgentUiPreferencesPatch,
  validateAndNormalizeAgentUiPreferencesPatch,
} from "./agentUiPreferences.ts";

describe("agentUiPreferences", () => {
  it("rejects forbidden and unknown keys strictly", () => {
    for (const forbidden of [
      { toolCallVisibility: "hideAll" },
      { workingShelfEnabled: false },
      { markupInkColor: "amber" },
      { navigateTo: "inbox" },
      { themeMode: "dark", reasoningVisibility: "hidden" },
    ]) {
      const result = validateAndNormalizeAgentUiPreferencesPatch(forbidden);
      expect(result.ok).toBe(false);
    }
  });

  it("rejects hiding home or inbox and keeps them inside primary slots 0..2", () => {
    expect(validateAndNormalizeAgentUiPreferencesPatch({ hiddenNavigationTabs: ["home"] })).toEqual(
      {
        ok: false,
        error: "Cannot hide unhideable navigation tab(s): home.",
      },
    );
    expect(
      validateAndNormalizeAgentUiPreferencesPatch({ hiddenNavigationTabs: ["usage", "inbox"] }),
    ).toEqual({
      ok: false,
      error: "Cannot hide unhideable navigation tab(s): inbox.",
    });

    const normalized = validateAndNormalizeAgentUiPreferencesPatch({
      navigationTabOrder: ["pullRequests", "usage", "issues", "home", "inbox", "threads"],
      codeFontSize: 24,
      themeMode: "dark",
      codeWordBreak: false,
    });
    expect(normalized).toEqual({
      ok: true,
      patch: {
        navigationTabOrder: ["pullRequests", "home", "inbox", "usage", "issues", "threads"],
        codeFontSize: 18,
        themeMode: "dark",
        codeWordBreak: false,
      },
    });
    expect(
      enforcePinnedNavigationTabSlots(["threads", "pullRequests", "usage", "inbox", "issues"]),
    ).toEqual(["threads", "pullRequests", "inbox", "usage", "issues"]);
  });

  it("captures single durable lastPatch and restores previousValues on undo", () => {
    const first = applyAgentUiPreferencesPatch(
      undefined,
      { themeMode: "dark", codeFontSize: 14 },
      { id: "patch-1", updatedAt: "2026-12-22T18:00:00.000Z" },
    );
    expect(first).toEqual({
      values: { themeMode: "dark", codeFontSize: 14 },
      lastPatch: {
        id: "patch-1",
        summary: "Dark theme · Code 14pt",
        updatedAt: "2026-12-22T18:00:00.000Z",
        previousValues: {},
      },
    });

    const second = applyAgentUiPreferencesPatch(
      first,
      { themeId: "grove" },
      { id: "patch-2", updatedAt: "2026-12-22T18:01:00.000Z" },
    );
    expect(second.values).toEqual({ themeMode: "dark", codeFontSize: 14, themeId: "grove" });
    expect(second.lastPatch?.previousValues).toEqual({ themeMode: "dark", codeFontSize: 14 });
    expect(
      formatAgentUiPreferencesSummary({ navigationTabOrder: ["home", "inbox", "threads"] }),
    ).toBe("Updated rail order");

    const undone = undoAgentUiPreferencesPatch(second);
    expect(undone).toEqual({
      values: { themeMode: "dark", codeFontSize: 14 },
      lastPatch: null,
    });
    expect(undoAgentUiPreferencesPatch(undone ?? undefined)).toBeNull();
  });
});
