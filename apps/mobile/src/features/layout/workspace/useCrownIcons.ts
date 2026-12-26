import { requireOptionalNativeModule } from "expo";
import { useMemo } from "react";
import { PixelRatio, type ImageURISource } from "react-native";

import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import { TAB_COLORS } from "./tab-colors";

const NativeControls = requireOptionalNativeModule<{
  tabIcon?(symbol: string, tint: string, scale: number): ImageURISource | null;
}>("T3NativeControls");

/**
 * Home's crown for the upright bar, the open one already gold: UIKit draws a tab's first selection
 * in the bar's own tint, whatever color the tab asks for. Null in an app without the native function.
 */
export function useCrownIcons() {
  const { themeAppearance } = useAppearancePreferences();
  return useMemo(() => {
    const scale = PixelRatio.get();
    const gold = TAB_COLORS[themeAppearance].crown;
    // UIKit tints the outline itself, so any color does.
    const icon = NativeControls?.tabIcon?.("crown", "#000000", scale);
    const selectedIcon = NativeControls?.tabIcon?.("crown.fill", gold, scale);
    if (!icon || !selectedIcon) return null;
    return {
      icon: { type: "imageSource", imageSource: icon, renderingMode: "template" },
      selectedIcon: { type: "imageSource", imageSource: selectedIcon, renderingMode: "original" },
    } as const;
  }, [themeAppearance]);
}
