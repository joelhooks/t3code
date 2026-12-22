import {
  themeColorWithAlpha,
  type MobileThemeAppearance,
  type MobileThemeId,
} from "../../../lib/mobileTheme";
import { useAppearancePreferences } from "./AppearancePreferencesProvider";

interface HomeDockPalette {
  readonly warning: string;
  readonly warningHalo: string;
  readonly attentionCardBorder: string;
  readonly live: string;
  readonly unreadDot: string;
  readonly unreadCardBorder: string;
  readonly activeCardBorder: string;
  readonly badgeBackground: string | undefined;
  readonly badgeBorder: string | undefined;
  readonly activeBadgeBorder: string;
  readonly unreadBadgeBorder: string;
  readonly badgeIcon: string | undefined;
  readonly pillExpandedBorder: string | undefined;
  readonly pillExpandedBackground: string | undefined;
}

interface StatusTonePalette {
  readonly danger: string;
  readonly warning: string;
  readonly success: string;
  readonly info: string;
}

interface AccentPalette {
  readonly hero: string;
  readonly onHero: string;
  readonly heroFill: string;
  readonly activeTab: string;
  readonly urgent: string;
  readonly info: string;
  readonly danger: string;
  readonly inset: string;
  readonly status: StatusTonePalette;
  readonly homeDock: HomeDockPalette;
}

const DEFAULT_STATUS: Readonly<Record<MobileThemeAppearance, StatusTonePalette>> = {
  dark: { danger: "#fb7185", warning: "#fbbf24", success: "#34d399", info: "#38bdf8" },
  light: { danger: "#be123c", warning: "#b45309", success: "#047857", info: "#0369a1" },
};

const DEFAULT_HOME_DOCK: HomeDockPalette = {
  warning: "#f59e0b",
  warningHalo: "rgba(245, 158, 11, 0.22)",
  attentionCardBorder: "rgba(245, 158, 11, 0.48)",
  live: "#10b981",
  unreadDot: "#346bf1",
  unreadCardBorder: "rgba(52, 107, 241, 0.45)",
  activeCardBorder: "rgba(16, 185, 129, 0.55)",
  badgeBackground: undefined,
  badgeBorder: undefined,
  activeBadgeBorder: "rgba(16, 185, 129, 0.35)",
  unreadBadgeBorder: "rgba(52, 107, 241, 0.35)",
  badgeIcon: undefined,
  pillExpandedBorder: undefined,
  pillExpandedBackground: undefined,
};

// Themes that define dedicated semantic accents beyond the shared theme variables.
// Latte's own peach, green, and blue are too pale for small text, so light status tones use darker shades.
const THEME_ACCENT_OVERRIDES: Partial<
  Record<MobileThemeId, Readonly<Record<MobileThemeAppearance, AccentPalette>>>
> = {
  catppuccin: {
    dark: {
      hero: "#f5c2e7",
      onHero: "#11111b",
      heroFill: "#2d1f30",
      activeTab: "#f5c2e7",
      urgent: "#fab387",
      info: "#89b4fa",
      danger: "#f38ba8",
      inset: "#11111b",
      status: { danger: "#f38ba8", warning: "#fab387", success: "#a6e3a1", info: "#89b4fa" },
      homeDock: {
        warning: "#fab387",
        warningHalo: "rgba(250, 179, 135, 0.22)",
        attentionCardBorder: "rgba(250, 179, 135, 0.5)",
        live: "#a6e3a1",
        unreadDot: "#f5c2e7",
        unreadCardBorder: "rgba(245, 194, 231, 0.48)",
        activeCardBorder: "rgba(245, 194, 231, 0.68)",
        badgeBackground: "#2d1f30",
        badgeBorder: "rgba(245, 194, 231, 0.16)",
        activeBadgeBorder: "rgba(245, 194, 231, 0.56)",
        unreadBadgeBorder: "rgba(245, 194, 231, 0.42)",
        badgeIcon: "#f5c2e7",
        pillExpandedBorder: "rgba(245, 194, 231, 0.38)",
        pillExpandedBackground: "#2d1f30",
      },
    },
    light: {
      hero: "#ea76cb",
      onHero: "#11111b",
      heroFill: "#f9e2f3",
      activeTab: "#ea76cb",
      urgent: "#fe640b",
      info: "#1e66f5",
      danger: "#d20f39",
      inset: "#dce0e8",
      status: { danger: "#d20f39", warning: "#b34700", success: "#2c701e", info: "#1a56cf" },
      homeDock: {
        warning: "#fe640b",
        warningHalo: "rgba(254, 100, 11, 0.16)",
        attentionCardBorder: "rgba(254, 100, 11, 0.45)",
        live: "#40a02b",
        unreadDot: "#ea76cb",
        unreadCardBorder: "rgba(234, 118, 203, 0.48)",
        activeCardBorder: "rgba(234, 118, 203, 0.68)",
        badgeBackground: "#f9e2f3",
        badgeBorder: "rgba(234, 118, 203, 0.22)",
        activeBadgeBorder: "rgba(234, 118, 203, 0.56)",
        unreadBadgeBorder: "rgba(234, 118, 203, 0.42)",
        badgeIcon: "#ea76cb",
        pillExpandedBorder: "rgba(234, 118, 203, 0.38)",
        pillExpandedBackground: "#f9e2f3",
      },
    },
  },
};

/** Accents the theme tokens do not name. Themes with overrides supply dedicated hues; others derive from tokens. */
export function useAccentPalette(): AccentPalette {
  const { themeId, themeAppearance, themeVariables } = useAppearancePreferences();
  const override = THEME_ACCENT_OVERRIDES[themeId]?.[themeAppearance];
  if (override) return override;
  const hero = themeVariables["--color-prominent-action"];
  return {
    hero,
    onHero: themeVariables["--color-prominent-action-foreground"],
    heroFill: themeColorWithAlpha(hero, 0.1),
    activeTab: themeVariables["--color-primary"],
    urgent: themeVariables["--color-warning-foreground"],
    info: themeVariables["--color-primary-text"],
    danger: themeVariables["--color-danger-foreground"],
    inset: themeVariables["--color-md-code-bg"],
    status: DEFAULT_STATUS[themeAppearance],
    homeDock: DEFAULT_HOME_DOCK,
  };
}
