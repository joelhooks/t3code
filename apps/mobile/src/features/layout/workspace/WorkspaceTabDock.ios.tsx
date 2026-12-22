import {
  MOBILE_RAIL_PRIMARY_CAPACITY,
  selectedNavigationTab,
  visibleNavigationTabs,
} from "./navigation-tab-order";
import { requireNativeView, requireOptionalNativeModule } from "expo";
import { useGT, useMessages } from "gt-react-native";
import {
  Pressable,
  View,
  useWindowDimensions,
  type NativeSyntheticEvent,
  type ViewProps,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SymbolView, type AppSymbolName } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { GlassSurface } from "../../../components/ui/GlassSurface";
import { useControlTheme } from "../../../components/ui/useControlTheme";
import { nativeSidebarColumnWidth } from "../../../lib/layout";
import { useDeviceType } from "../../../native/native-layout-metrics";
import { useDecisionInboxUrgentCount } from "../../decision-inbox/decisionInboxStore";
import { useAccentPalette } from "../../settings/appearance/useAccentPalette";
import {
  NAVIGATION_TAB_ICONS,
  resolveNavigationTabLabel,
  useHomeTabConfigured,
  useHomeTabLabel,
  useNavigationTabOrder,
  useHiddenNavigationTabs,
} from "./navigation-tabs";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import { useFloatingWorkspaceTabs, useSidebarWorkspaceTabs } from "./useSystemWorkspaceTabBar";
import { useWorkspaceCompose } from "./useWorkspaceCompose";
import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";

const NativeSidebarTabBar = requireNativeView<
  ViewProps & {
    tabs: readonly string[];
    selectedTab: string;
    tabLabels: Readonly<Record<string, string>>;
    tabBadges?: Readonly<Record<string, string>>;
    selectedColor: string;
    appearance: string;
    showsCompose: boolean;
    composeLabel: string;
    compact?: boolean;
    onSelectionChange: (event: NativeSyntheticEvent<{ tab: string }>) => void;
    onCompose: () => void;
  }
>("T3NativeControls", "SidebarTabBar");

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

function dockTabIcon(tab: string, selected: boolean): AppSymbolName {
  if (tab === "settings") return "gearshape";
  if (tab === "home" && selected) return "crown.fill";
  if (tab === "threads" && selected) return "text.bubble.fill";
  if (tab === "inbox" && selected) return "tray.fill";
  return NAVIGATION_TAB_ICONS[tab as keyof typeof NAVIGATION_TAB_ICONS] ?? "circle";
}

/**
 * The workspace tab bar wherever it's drawn. A sidebar column hosts it so it slides with the
 * column; over a page the window hosts it at the column's width, so both draw the same bar.
 */
export function WorkspaceTabDock(props: { readonly placement: "column" | "window" }) {
  const gt = useGT();
  const m = useMessages();
  const workspace = useWorkspaceTabs()!;
  const { layout } = useAdaptiveWorkspaceLayout();
  const deviceType = useDeviceType();
  const { width: windowWidth } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const homeConfigured = useHomeTabConfigured();
  const homeLabel = useHomeTabLabel();
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const tabs = [
    ...visibleNavigationTabs(order, hidden, MOBILE_RAIL_PRIMARY_CAPACITY, { homeConfigured }),
    "settings" as const,
  ];
  const selectTab = useSelectWorkspaceTab();
  const urgentInboxCount = useDecisionInboxUrgentCount();
  const inboxBadge =
    urgentInboxCount > 0 ? (urgentInboxCount > 99 ? "99+" : String(urgentInboxCount)) : undefined;
  const palette = useAccentPalette();
  const tabLabels = Object.fromEntries(
    tabs.map((tab) => [
      tab,
      tab === "settings" ? gt`Settings` : resolveNavigationTabLabel(tab, homeLabel, m),
    ]),
  );
  const tabBadges: Readonly<Record<string, string>> = inboxBadge ? { inbox: inboxBadge } : {};
  const { colors, colorScheme, themeId } = useControlTheme();
  const activeTabColor =
    themeId === "catppuccin" ? colors["--color-focus"] : colors["--color-primary"];
  const inactiveTabColor = colors["--color-foreground-muted"];
  const compose = useWorkspaceCompose();
  // Floating tabs carry compose beside them, and keep its room when it's gone so the tabs hold still.
  const compact = useFloatingWorkspaceTabs();
  // A split view keeps compose in its sidebar, beside the tabs, and never in the detail column.
  const sidebarPicker = useSidebarWorkspaceTabs() === "picker";
  const sidebarCompose = sidebarPicker || (deviceType === "pad" && layout.usesSplitView);
  const onCompose = compact || sidebarCompose ? compose?.onPress : undefined;
  const width =
    props.placement === "column"
      ? undefined
      : deviceType === "pad" && compact
        ? Math.min(280, windowWidth)
        : layout.usesSplitView
          ? nativeSidebarColumnWidth(layout)
          : windowWidth;
  const selected = selectedNavigationTab(
    order,
    workspace.state.selectedTab,
    workspace.settingsOpen,
    hidden,
    MOBILE_RAIL_PRIMARY_CAPACITY,
    { homeConfigured },
  );
  const usesJsGlassDock = tabs.some((tab) => !NATIVE_SIDEBAR_TABS.has(tab));

  if (usesJsGlassDock) {
    const bottomOffset = Math.max(insets.bottom, 12) + 4;
    return (
      <View
        pointerEvents="box-none"
        style={{
          position: "absolute",
          left: 0,
          bottom: 0,
          paddingBottom: bottomOffset,
          paddingLeft: compact ? 16 : 12,
          paddingRight: compact ? 16 : 12,
          ...(width === undefined ? { right: 0 } : { width }),
        }}
      >
        <View
          pointerEvents="box-none"
          className="flex-row items-center gap-3"
          style={layout.variant === "medium" && !sidebarCompose ? { maxWidth: 280 } : undefined}
        >
          <GlassSurface
            className="h-14 flex-1 flex-row items-center justify-around rounded-full px-1.5"
            fallbackColor={colors["--color-card"]}
            style={{ borderRadius: 28 }}
          >
            {tabs.map((tab) => {
              const isSelected = selected === tab;
              const label =
                tab === "settings" ? gt`Settings` : resolveNavigationTabLabel(tab, homeLabel, m);
              const showBadge = tab === "inbox" && inboxBadge !== undefined;
              return (
                <Pressable
                  key={tab}
                  accessibilityRole="tab"
                  accessibilityLabel={label}
                  accessibilityState={{ selected: isSelected }}
                  onPress={() => selectTab(tab)}
                  className="h-11 min-w-[44px] flex-1 items-center justify-center rounded-full active:opacity-70"
                >
                  <View className="items-center justify-center">
                    <SymbolView
                      name={dockTabIcon(tab, isSelected)}
                      size={21}
                      tintColor={isSelected ? activeTabColor : inactiveTabColor}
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
                          {inboxBadge}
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
              accessibilityLabel={compose?.label ?? gt`New thread`}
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

  // UIKit loses accessible names when updating nil-titled items in place.
  const tabBarKey = tabs.map((tab) => `${tab}=${tabLabels[tab]}`).join(":");
  return (
    <View
      pointerEvents="box-none"
      style={{
        position: "absolute",
        left: 0,
        bottom: 0,
        height: 128,
        ...(width === undefined ? { right: 0 } : { width }),
      }}
    >
      <NativeSidebarTabBar
        key={tabBarKey}
        tabs={tabs}
        selectedTab={selected}
        tabLabels={tabLabels}
        tabBadges={tabBadges}
        selectedColor={activeTabColor}
        appearance={colorScheme}
        showsCompose={onCompose !== undefined}
        composeLabel={compose?.label ?? ""}
        compact={compact}
        onCompose={() => onCompose?.()}
        onSelectionChange={({ nativeEvent }) => {
          const tab = tabs.find((candidate) => candidate === nativeEvent.tab);
          if (tab) selectTab(tab);
        }}
        // Keep the host stable while UIKit updates the bars' intrinsic size and safe area together.
        style={{
          position: "absolute",
          bottom: 0,
          left: compact ? 8 : 0,
          maxWidth: layout.variant === "medium" && !sidebarCompose ? 280 : undefined,
          right: compact ? 12 + (onCompose ? 0 : 64) : sidebarCompose && !onCompose ? 74 : 0,
          height: 128,
        }}
      />
    </View>
  );
}
