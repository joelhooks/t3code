import { requireOptionalNativeModule } from "expo";
import { useGT } from "gt-react-native";
import { useEffect } from "react";
import { I18nManager, Pressable, View } from "react-native";
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { GlassSurface } from "../../../components/ui/GlassSurface";
import { useControlTheme } from "../../../components/ui/useControlTheme";
import { MOBILE_MOTION } from "../../../lib/designTokens";
import { themeColorWithAlpha } from "../../../lib/mobileTheme";
import { useAccentPalette } from "../../settings/appearance/useAccentPalette";
import type { NavigationTab } from "./navigation-tab-order";
import { NAVIGATION_TAB_ICONS } from "./navigation-tabs";

const nativeControlsModule = requireOptionalNativeModule<{
  readonly supportedSidebarTabs?: readonly string[];
}>("T3NativeControls");

const NATIVE_SIDEBAR_TABS = new Set(
  nativeControlsModule?.supportedSidebarTabs ?? [
    "threads",
    "pullRequests",
    "issues",
    "workflows",
    "usage",
    "settings",
  ],
);

const DOCK_HIDE_TRANSLATE_Y = 24;

export function usesJsGlassTabDock(tabs: readonly string[]): boolean {
  return tabs.some((tab) => !NATIVE_SIDEBAR_TABS.has(tab));
}

function dockTabIcon(tab: NavigationTab | "settings", selected: boolean): AppSymbolName {
  if (tab === "settings") return "gearshape";
  if (tab === "home" && selected) return "crown.fill";
  if (tab === "threads" && selected) return "text.bubble.fill";
  if (tab === "inbox" && selected) return "tray.fill";
  return NAVIGATION_TAB_ICONS[tab] ?? "circle";
}

export function JsGlassTabDock(props: {
  readonly tabs: readonly (NavigationTab | "settings")[];
  readonly selected: NavigationTab | "settings";
  readonly tabLabels: Readonly<Record<string, string>>;
  readonly inboxBadge: string | undefined;
  readonly compact: boolean;
  readonly width: number | undefined;
  readonly constrainMediumWidth: boolean;
  readonly composeLabel: string | undefined;
  readonly hidden?: boolean;
  readonly onSelectTab: (tab: NavigationTab | "settings") => void;
  readonly onCompose: (() => void) | undefined;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { colorScheme, colors } = useControlTheme();
  const palette = useAccentPalette();
  const inactiveTabColor = colors["--color-foreground-muted"];
  const activePillColor = themeColorWithAlpha(
    palette.activeTab,
    colorScheme === "dark" ? 0.18 : 0.14,
  );
  const bottomOffset = Math.max(insets.bottom, 12) + 4;
  const hidden = props.hidden === true;
  const { onCompose } = props;

  const dockVisibility = useSharedValue(hidden ? 0 : 1);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the UI-thread dock show/hide transition when visibility toggles
  useEffect(() => {
    dockVisibility.set(
      withTiming(hidden ? 0 : 1, {
        duration: hidden ? MOBILE_MOTION.exit : MOBILE_MOTION.enter,
        easing: Easing.out(Easing.cubic),
        reduceMotion: ReduceMotion.System,
      }),
    );
  }, [dockVisibility, hidden]);

  const dockVisibilityStyle = useAnimatedStyle(() => {
    const progress = dockVisibility.get();
    return {
      opacity: progress,
      transform: [{ translateY: (1 - progress) * DOCK_HIDE_TRANSLATE_Y }],
    };
  });

  const selectedIndex = props.tabs.indexOf(props.selected);
  const tabCount = props.tabs.length;
  const pillTrackWidth = useSharedValue(0);
  const pillIndex = useSharedValue(Math.max(0, selectedIndex));
  const pillVisible = useSharedValue(selectedIndex >= 0 ? 1 : 0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- slides the UI-thread active-tab indicator pill to the selected tab index
  useEffect(() => {
    const timing = {
      duration: MOBILE_MOTION.adjust,
      easing: Easing.out(Easing.cubic),
      reduceMotion: ReduceMotion.System,
    };
    if (selectedIndex < 0) {
      pillVisible.set(withTiming(0, timing));
      return;
    }
    pillVisible.set(withTiming(1, timing));
    pillIndex.set(withTiming(selectedIndex, timing));
  }, [pillIndex, pillVisible, selectedIndex]);

  const direction = I18nManager.isRTL ? -1 : 1;
  const pillStyle = useAnimatedStyle(() => {
    const trackWidth = pillTrackWidth.get();
    if (trackWidth <= 0 || tabCount <= 0) {
      return { opacity: 0, width: 0, transform: [{ translateX: 0 }] };
    }
    const slotWidth = trackWidth / tabCount;
    const clamped = Math.max(0, Math.min(tabCount - 1, pillIndex.get()));
    return {
      opacity: pillVisible.get(),
      width: slotWidth,
      transform: [{ translateX: clamped * slotWidth * direction }],
    };
  });

  return (
    <View
      pointerEvents={hidden ? "none" : "box-none"}
      style={{
        position: "absolute",
        left: 0,
        bottom: 0,
        paddingBottom: bottomOffset,
        paddingLeft: props.compact ? 16 : 12,
        paddingRight: props.compact ? 16 : 12,
        ...(props.width === undefined ? { right: 0 } : { width: props.width }),
      }}
    >
      <Animated.View
        pointerEvents={hidden ? "none" : "box-none"}
        accessibilityElementsHidden={hidden}
        importantForAccessibility={hidden ? "no-hide-descendants" : "auto"}
        className="flex-row items-center gap-3"
        style={[props.constrainMediumWidth ? { maxWidth: 280 } : undefined, dockVisibilityStyle]}
      >
        <GlassSurface
          pointerEvents={hidden ? "none" : "auto"}
          className="h-14 flex-1 justify-center rounded-full px-1.5"
          fallbackColor={colors["--color-card"]}
          style={{ borderRadius: 28 }}
        >
          <View
            className="h-11 flex-row items-center"
            onLayout={(event) => {
              pillTrackWidth.set(event.nativeEvent.layout.width);
            }}
          >
            <Animated.View
              pointerEvents="none"
              className="absolute inset-y-0 start-0 rounded-full"
              style={[{ backgroundColor: activePillColor }, pillStyle]}
            />
            {props.tabs.map((tab) => {
              const isSelected = props.selected === tab;
              const label = props.tabLabels[tab] ?? tab;
              const showBadge = tab === "inbox" && props.inboxBadge !== undefined;
              return (
                <Pressable
                  key={tab}
                  accessibilityRole="tab"
                  accessibilityLabel={label}
                  accessibilityState={{ selected: isSelected }}
                  onPress={() => props.onSelectTab(tab)}
                  className="h-11 min-w-[44px] flex-1 items-center justify-center rounded-full active:opacity-70"
                >
                  <View className="items-center justify-center">
                    <SymbolView
                      name={dockTabIcon(tab, isSelected)}
                      size={21}
                      tintColor={isSelected ? palette.activeTab : inactiveTabColor}
                    />
                    {showBadge ? (
                      <View
                        className="absolute -right-1.5 -top-0.5 min-w-[16px] items-center justify-center rounded-full px-1"
                        style={{ backgroundColor: palette.urgent, height: 16 }}
                      >
                        <Text
                          maxFontSizeMultiplier={1}
                          className="text-[10px] font-t3-bold tabular-nums"
                          style={{ color: palette.onHero }}
                        >
                          {props.inboxBadge}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                </Pressable>
              );
            })}
          </View>
        </GlassSurface>
        {onCompose !== undefined ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={props.composeLabel ?? gt`New thread`}
            onPress={() => onCompose()}
            className="active:opacity-75"
          >
            <GlassSurface
              pointerEvents={hidden ? "none" : "auto"}
              className="size-14 items-center justify-center rounded-full"
              fallbackColor={colors["--color-card"]}
              style={{ borderRadius: 28 }}
            >
              <SymbolView
                name="square.and.pencil"
                size={20}
                tintColor={colors["--color-foreground"]}
              />
            </GlassSurface>
          </Pressable>
        ) : null}
      </Animated.View>
    </View>
  );
}
