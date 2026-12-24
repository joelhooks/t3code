import type { QuotaPace } from "@t3tools/client-runtime/cartridges";
import type { PortfolioMilestoneStatus } from "@t3tools/contracts/portfolio";

import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useAccentPalette } from "../settings/appearance/useAccentPalette";

export function usePortfolioPalette() {
  const { themeVariables } = useAppearancePreferences();
  const { status } = useAccentPalette();
  const pace: Record<QuotaPace, string> = {
    burning: status.danger,
    tight: status.warning,
    safe: status.success,
  };
  const milestone: Record<PortfolioMilestoneStatus, string> = {
    done: status.success,
    in_progress: status.warning,
    queued: status.info,
    blocked: status.danger,
  };
  return {
    pace,
    milestone,
    live: status.success,
    shipped: status.success,
    muted: themeVariables["--color-foreground-tertiary"],
  };
}
