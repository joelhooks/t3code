import { describe, expect, it } from "vite-plus/test";

import { resolveAppearance, resolveAppearancePreferences } from "./appearancePreferences";

describe("appearancePreferences codeWordBreak", () => {
  it("defaults codeWordBreak to true when unset or null", () => {
    expect(resolveAppearancePreferences(undefined).codeWordBreak).toBe(true);
    expect(resolveAppearancePreferences(null).codeWordBreak).toBe(true);
    expect(resolveAppearancePreferences({}).codeWordBreak).toBe(true);
    expect(resolveAppearancePreferences({ codeWordBreak: null }).codeWordBreak).toBe(true);
    expect(resolveAppearance(resolveAppearancePreferences({})).codeWordBreak).toBe(true);
  });

  it("honors explicit true and false values", () => {
    expect(resolveAppearancePreferences({ codeWordBreak: false }).codeWordBreak).toBe(false);
    expect(
      resolveAppearance(resolveAppearancePreferences({ codeWordBreak: false })).codeWordBreak,
    ).toBe(false);
    expect(resolveAppearancePreferences({ codeWordBreak: true }).codeWordBreak).toBe(true);
  });
});
