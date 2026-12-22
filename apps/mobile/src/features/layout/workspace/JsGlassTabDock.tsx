import { requireOptionalNativeModule } from "expo";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { GlassSurface } from "../../../components/ui/GlassSurface";
import { useControlTheme } from "../../../components/ui/useControlTheme";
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
  readonly onSelectTab: (tab: NavigationTab | "settings") => void;
  readonly onCompose: (() => void) | undefined;
}) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { colors } = useControlTheme();
  const palette = useAccentPalette();
  const inactiveTabColor = colors["--color-foreground-muted"];
  const bottomOffset = Math.max(insets.bottom, 12) + 4;
  const { onCompose } = props;

  return (
    <View
      pointerEvents="box-none"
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
      <View
        pointerEvents="box-none"
        className="flex-row items-center gap-3"
        style={props.constrainMediumWidth ? { maxWidth: 280 } : undefined}
      >
        <GlassSurface
          className="h-14 flex-1 flex-row items-center justify-around rounded-full px-1.5"
          fallbackColor={colors["--color-card"]}
          style={{ borderRadius: 28 }}
        >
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
                      className="absolute -right-2.5 -top-1.5 min-w-[16px] items-center justify-center rounded-full px-1"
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
        </GlassSurface>
        {onCompose !== undefined ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={props.composeLabel ?? gt`New thread`}
            onPress={() => onCompose()}
            className="active:opacity-75"
          >
            <GlassSurface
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
      </View>
    </View>
  );
}
