import type { QuotaPace } from "@t3tools/client-runtime/cartridges";
import type { PortfolioMilestoneStatus } from "@t3tools/contracts";

import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

const DEFAULT_COLORS = {
  dark: { red: "#fb7185", peach: "#fbbf24", green: "#34d399", blue: "#38bdf8" },
  light: { red: "#be123c", peach: "#b45309", green: "#047857", blue: "#0369a1" },
};

// Latte's own peach, green and blue are too pale for small text, so light uses darker shades.
const CATPPUCCIN_COLORS = {
  dark: { red: "#f38ba8", peach: "#fab387", green: "#a6e3a1", blue: "#89b4fa" },
  light: { red: "#d20f39", peach: "#b34700", green: "#2c701e", blue: "#1a56cf" },
};

export function usePortfolioPalette() {
  const { themeId, themeAppearance, themeVariables } = useAppearancePreferences();
  const colors = (themeId === "catppuccin" ? CATPPUCCIN_COLORS : DEFAULT_COLORS)[themeAppearance];
  const pace: Record<QuotaPace, string> = {
    burning: colors.red,
    tight: colors.peach,
    safe: colors.green,
  };
  const milestone: Record<PortfolioMilestoneStatus, string> = {
    done: colors.green,
    in_progress: colors.peach,
    queued: colors.blue,
    blocked: colors.red,
  };
  return {
    pace,
    milestone,
    live: colors.green,
    shipped: colors.green,
    muted: themeVariables["--color-foreground-tertiary"],
  };
}
