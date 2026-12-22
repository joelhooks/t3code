import {
  MOBILE_RAIL_PRIMARY_CAPACITY,
  selectedNavigationTab,
  visibleNavigationTabs,
} from "./navigation-tab-order";
import { requireNativeView } from "expo";
import { useGT, useMessages } from "gt-react-native";
import { View, useWindowDimensions, type NativeSyntheticEvent, type ViewProps } from "react-native";
import { useControlTheme } from "../../../components/ui/useControlTheme";
import { nativeSidebarColumnWidth } from "../../../lib/layout";
import { useDeviceType } from "../../../native/native-layout-metrics";
import { useDecisionInboxUrgentCount } from "../../decision-inbox/decisionInboxStore";
import { useAccentPalette } from "../../settings/appearance/useAccentPalette";
import { JsGlassTabDock, usesJsGlassTabDock } from "./JsGlassTabDock";
import {
  resolveNavigationTabLabel,
  useHomeTabLabel,
  useNavigationTabOptions,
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

/**
 * The workspace tab bar wherever it's drawn. A sidebar column hosts it so it slides with the
 * column; over a page the window hosts it at the column's width, so both draw the same bar.
 */
export function WorkspaceTabDock(props: {
  readonly placement: "column" | "window";
  readonly hidden?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const workspace = useWorkspaceTabs()!;
  const { layout } = useAdaptiveWorkspaceLayout();
  const deviceType = useDeviceType();
  const { width: windowWidth } = useWindowDimensions();
  const tabOptions = useNavigationTabOptions();
  const homeLabel = useHomeTabLabel();
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const tabs = [
    ...visibleNavigationTabs(order, hidden, MOBILE_RAIL_PRIMARY_CAPACITY, tabOptions),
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
  const { colorScheme } = useControlTheme();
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
    tabOptions,
  );
  const handleSelectTab = (tab: (typeof tabs)[number]) => {
    selectTab(tab, { repeated: tab === selected });
  };
  if (usesJsGlassTabDock(tabs)) {
    return (
      <JsGlassTabDock
        tabs={tabs}
        selected={selected}
        tabLabels={tabLabels}
        inboxBadge={inboxBadge}
        compact={compact}
        width={width}
        constrainMediumWidth={layout.variant === "medium" && !sidebarCompose}
        composeLabel={compose?.label}
        hidden={props.hidden}
        onSelectTab={handleSelectTab}
        onCompose={onCompose}
      />
    );
  }
  if (props.hidden) return null;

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
        selectedColor={palette.activeTab}
        appearance={colorScheme}
        showsCompose={onCompose !== undefined}
        composeLabel={compose?.label ?? ""}
        compact={compact}
        onCompose={() => onCompose?.()}
        onSelectionChange={({ nativeEvent }) => {
          const tab = tabs.find((candidate) => candidate === nativeEvent.tab);
          if (tab) handleSelectTab(tab);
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
