import {
  flattenThemeColor,
  themeColorContrastRatio,
  themeColorWithAlpha,
  themeColorWithContrast,
  type MobileThemeAppearance,
  type MobileThemeVariables,
} from "./mobileTheme";

/**
 * The composer floats over messages, and themes colour it within a shade of the page. Hold its edge
 * at 3:1 against the page (WCAG 1.4.11), and lift its glass off the page: white in light, and in
 * dark as far as the placeholder stays readable.
 */
export function composerSurfaceColors(
  theme: MobileThemeVariables,
  appearance: MobileThemeAppearance,
) {
  const page = theme["--color-screen"];
  const surface = flattenThemeColor(theme["--color-composer-surface"], page);
  const lifted = appearance === "dark" ? themeColorWithContrast(surface, page, 1.3) : "#ffffff";
  const readable = themeColorContrastRatio(theme["--color-placeholder"], lifted) >= 4.5;
  return {
    fill: themeColorWithAlpha(readable ? lifted : surface, 0.97),
    edge: themeColorWithContrast(
      flattenThemeColor(theme["--color-composer-border"], page),
      page,
      3,
    ),
  };
}
