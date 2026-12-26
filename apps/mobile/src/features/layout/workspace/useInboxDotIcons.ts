import { requireOptionalNativeModule } from "expo";
import { useMemo } from "react";
import { PixelRatio, type ImageURISource } from "react-native";

import { useDecisionInboxUrgentCount } from "../../decision-inbox/decisionInboxStore";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import { TAB_COLORS } from "./tab-colors";

// Android has this module too, but not the function.
const NativeControls = requireOptionalNativeModule<{
  inboxDotIcon?(filled: boolean, tint: string, dot: string, scale: number): ImageURISource | null;
}>("T3NativeControls");

/** The inbox's tray with its urgent dot, for UIKit bars that take icons from JavaScript. */
export function useInboxDotIcons(selectedTint: string) {
  const { themeAppearance } = useAppearancePreferences();
  const showsDot = useDecisionInboxUrgentCount() > 0;
  return useMemo(() => {
    if (!showsDot || !NativeControls?.inboxDotIcon) return null;
    const dot = TAB_COLORS[themeAppearance].inboxDot;
    const scale = PixelRatio.get();
    // UIKit's own unselected color, which an image in its own colors must carry.
    const unselectedTint = themeAppearance === "dark" ? "#ffffff" : "#000000";
    return {
      icon: NativeControls.inboxDotIcon(false, unselectedTint, dot, scale),
      selectedIcon: NativeControls.inboxDotIcon(true, selectedTint, dot, scale),
    };
  }, [selectedTint, showsDot, themeAppearance]);
}
