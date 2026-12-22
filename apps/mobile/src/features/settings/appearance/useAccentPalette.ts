import { themeColorWithAlpha } from "../../../lib/mobileTheme";
import { useAppearancePreferences } from "./AppearancePreferencesProvider";

const CATPPUCCIN = {
  dark: {
    hero: "#f5c2e7",
    onHero: "#11111b",
    heroFill: "#2d1f30",
    urgent: "#fab387",
    info: "#89b4fa",
    danger: "#f38ba8",
    inset: "#11111b",
  },
  light: {
    hero: "#ea76cb",
    onHero: "#11111b",
    heroFill: "#f9e2f3",
    urgent: "#fe640b",
    info: "#1e66f5",
    danger: "#d20f39",
    inset: "#dce0e8",
  },
} as const;

/** Accents the theme tokens do not name. Catppuccin gives each its own hue; others reuse tokens. */
export function useAccentPalette() {
  const { themeId, themeAppearance, themeVariables } = useAppearancePreferences();
  if (themeId === "catppuccin") return CATPPUCCIN[themeAppearance];
  const hero = themeVariables["--color-prominent-action"];
  return {
    hero,
    onHero: themeVariables["--color-prominent-action-foreground"],
    heroFill: themeColorWithAlpha(hero, 0.1),
    urgent: themeVariables["--color-warning-foreground"],
    info: themeVariables["--color-primary-text"],
    danger: themeVariables["--color-danger-foreground"],
    inset: themeVariables["--color-md-code-bg"],
  };
}
