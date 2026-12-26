import { requireNativeModule } from "expo";
import { useGT, useMessages } from "gt-react-native";
import {
  NAVIGATION_TAB_ICONS,
  resolveNavigationTabLabel,
  useEnabledNavigationTabs,
  useHomeTabLabel,
} from "./navigation-tabs";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { PixelRatio, View, type ImageURISource, type NativeSyntheticEvent } from "react-native";
import { Tabs, type TabSelectedEvent, type TabSelectionRejectedEvent } from "react-native-screens";

import { WorkspaceTabsContext, useWorkspaceTabs } from "./WorkspaceTabsContext";
import { MOBILE_RAIL_PRIMARY_CAPACITY, type NavigationTab } from "./navigation-tab-order";
import {
  NATIVE_WORKSPACE_TAB_SLOTS,
  pinnedWorkspaceTabsAtom,
  workspaceTabForNativeSlot,
  workspaceUsesColumns,
} from "./workspace-tabs-state";
import {
  NativeWorkspaceTabActivityContext,
  WorkspaceColumnMetricsContext,
  WorkspaceSlotOptionsContext,
} from "../../../native/v5-workspace-context";
import type { NativeLayoutMetrics } from "../../../lib/reserved-regions";
import { useCompactWorkspaceTabs, useSystemWorkspaceTabBar } from "./useSystemWorkspaceTabBar";
import { useDeviceType } from "../../../native/native-layout-metrics";
import { WorkspaceTabDock } from "./WorkspaceTabDock";
import { useAdaptiveWorkspaceLayout, useWorkspacePaneState } from "../AdaptiveWorkspaceLayout";
import { useCrownIcons } from "./useCrownIcons";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import { useDecisionInboxUrgentCount } from "../../decision-inbox/decisionInboxStore";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import { useAccentPalette } from "../../settings/appearance/useAccentPalette";
import { TAB_COLORS } from "./tab-colors";

const NativeControls = requireNativeModule<{
  inboxDotIcon(filled: boolean, tint: string, dot: string, scale: number): ImageURISource | null;
}>("T3NativeControls");

const goldCrown = (gold: string) => {
  const item = { selected: { tabBarItemIconColor: gold } };
  return { stacked: item, inline: item, compactInline: item };
};
const GOLD_CROWN = {
  dark: goldCrown(TAB_COLORS.dark.crown),
  light: goldCrown(TAB_COLORS.light.crown),
};

const PULL_REQUEST_ICON = require("../../../../assets/icons/pull-request.png");
const ISSUE_ICON = require("../../../../assets/icons/issue.png");

const RetainedTabBody = memo(
  function RetainedTabBody(props: {
    readonly active: boolean;
    readonly headerOnly: boolean;
    readonly workspace: SlotWorkspace;
    readonly render: (workspace: SlotWorkspace, headerOnly: boolean) => ReactNode;
  }) {
    return (
      <WorkspaceTabsContext value={props.workspace}>
        {props.render(props.workspace, props.headerOnly)}
      </WorkspaceTabsContext>
    );
  },
  (prev, next) => {
    // Keep a mounted inactive tab frozen on its own tree and workspace snapshot.
    if (!next.active && !next.headerOnly && !prev.headerOnly) return true;
    return (
      prev.active === next.active &&
      prev.headerOnly === next.headerOnly &&
      prev.workspace === next.workspace &&
      prev.render === next.render
    );
  },
);

/** Retain each native controller tree; removing its root can leave RNS's stack empty. */
function RetainedWorkspaceTab(props: {
  readonly slot: string;
  readonly tab: NavigationTab;
  readonly active: boolean;
  /** Render a slot that hasn't been shown yet: its header, and the page it opens with. */
  readonly prewarm: boolean;
  readonly setMountedSlots: Dispatch<SetStateAction<ReadonlySet<string>>>;
  readonly setPrewarmRequests: Dispatch<SetStateAction<ReadonlyMap<string, number>>>;
  readonly children: (workspace: SlotWorkspace, headerOnly: boolean) => ReactNode;
}) {
  const workspace = useWorkspaceTabs()!;
  // Whether this slot is the visible one, read by cleanups after the switch has committed.
  const activeRef = useRef(props.active);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the committed active flag to a ref that header cleanups read after the tab switch commits
  useLayoutEffect(() => {
    activeRef.current = props.active;
  }, [props.active]);
  const isActive = useCallback(() => activeRef.current, []);
  const [everMounted, setEverMounted] = useState(props.active);
  if (props.active && !everMounted) setEverMounted(true);
  const mounted = everMounted || props.active;
  const headerOnly = !mounted && props.prewarm;
  const rendered = mounted || headerOnly;
  // Bound to this slot's tab, so a hidden slot keeps the page it showed while its search state
  // stays live.
  const slotAtom = useMemo(
    () => pinnedWorkspaceTabsAtom(workspace.stateAtom, props.tab),
    [workspace.stateAtom, props.tab],
  );
  // The settings slot also shows an overflow tab, which it does without Settings open.
  const settingsOpen = props.active ? workspace.settingsOpen : props.slot === "settings";
  const slotWorkspace = useMemo(
    () => ({
      ...workspace,
      settingsOpen,
      state: { ...workspace.state, selectedTab: props.tab },
      stateAtom: slotAtom,
    }),
    [workspace, settingsOpen, props.tab, slotAtom],
  );
  const activity = useMemo(
    () => ({
      active: props.active,
      isActive,
      headerOnly,
    }),
    [props.active, isActive, headerOnly],
  );
  const [optionsByRoute, setOptionsByRoute] = useState<ReadonlyMap<string, object>>(
    () => new Map(),
  );
  // Stable, so writers and the cleanups that depend on them don't re-run on every write.
  const setRouteOptions = useCallback(
    (routeKey: string, options: object) =>
      setOptionsByRoute((current) =>
        new Map(current).set(routeKey, { ...current.get(routeKey), ...options }),
      ),
    [],
  );
  const slotOptions = useMemo(
    () => ({ byRoute: optionsByRoute, set: setRouteOptions }),
    [optionsByRoute, setRouteOptions],
  );
  const { slot, setMountedSlots, setPrewarmRequests } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reports the slot's mount to the host, which uncovers the tab then
  useEffect(() => {
    if (!mounted) return;
    // Each header write commits in the render after it; the slot is ready once a frame passes
    // without one, which is when its native header and content are in place.
    const frame = requestAnimationFrame(() =>
      setMountedSlots((current) => (current.has(slot) ? current : new Set(current).add(slot))),
    );
    return () => cancelAnimationFrame(frame);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each header write re-arms the frame
  }, [mounted, optionsByRoute, slot, setMountedSlots]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a replacement slot (e.g. a re-enabled fourth tab) must report its own mount
  useEffect(
    () => () =>
      setMountedSlots((current) => {
        if (!current.has(slot)) return current;
        const next = new Set(current);
        next.delete(slot);
        return next;
      }),
    [slot, setMountedSlots],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks UIKit to prewarm a hidden header after each write, since bar items it rebuilds fade in on their own first entry
  useEffect(() => {
    if (!headerOnly || optionsByRoute.size === 0) return;
    const frame = requestAnimationFrame(() =>
      setPrewarmRequests((current) => new Map(current).set(slot, (current.get(slot) ?? 0) + 1)),
    );
    return () => cancelAnimationFrame(frame);
  }, [headerOnly, optionsByRoute, slot, setPrewarmRequests]);
  return rendered ? (
    <NativeWorkspaceTabActivityContext value={activity}>
      <WorkspaceSlotOptionsContext value={slotOptions}>
        <RetainedTabBody
          active={props.active}
          headerOnly={headerOnly}
          workspace={slotWorkspace}
          render={props.children}
        />
      </WorkspaceSlotOptionsContext>
    </NativeWorkspaceTabActivityContext>
  ) : null;
}

type SlotWorkspace = NonNullable<ReturnType<typeof useWorkspaceTabs>>;

export function WorkspaceNativeTabs(props: {
  /** Renders a slot's tree for its own tab, which can lay out differently from the shown one. */
  readonly children: (workspace: SlotWorkspace, headerOnly: boolean) => ReactNode;
  readonly hidden: boolean;
  /** The sidebar column draws the tabs itself, so they leave with it. */
  readonly tabsInSidebarColumn?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const workspace = useWorkspaceTabs()!;
  const order = useEnabledNavigationTabs();
  const homeLabel = useHomeTabLabel();
  const primaryTabs = order.slice(0, MOBILE_RAIL_PRIMARY_CAPACITY);
  const overflow = order[MOBILE_RAIL_PRIMARY_CAPACITY];
  const selectTab = useSelectWorkspaceTab();
  const urgentInboxCount = useDecisionInboxUrgentCount();
  const [provenance, setProvenance] = useState(0);
  const systemTabBar = useSystemWorkspaceTabBar();
  const deviceType = useDeviceType();
  const compactTabs = useCompactWorkspaceTabs();
  const crownIcons = useCrownIcons();
  const { layout } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  // The tabs belong to the sidebar; over a page with the sidebar hidden they'd cover the composer.
  const hiddenWithSidebar =
    deviceType === "pad" &&
    layout.usesSplitView &&
    workspaceUsesColumns(workspace.state.selectedTab, workspace.settingsOpen) &&
    !panes.primarySidebarVisible;
  const { activeTab: activeTabTintColor } = useAccentPalette();
  const { themeAppearance } = useAppearancePreferences();
  const showsInboxDot = urgentInboxCount > 0;
  const inboxDotIcons = useMemo(() => {
    if (!showsInboxDot) return null;
    const image = (filled: boolean, tint: string) => {
      const dot = TAB_COLORS[themeAppearance].inboxDot;
      const imageSource = NativeControls.inboxDotIcon(filled, tint, dot, PixelRatio.get());
      return (
        imageSource && ({ type: "imageSource", imageSource, renderingMode: "original" } as const)
      );
    };
    return {
      // UIKit's own unselected tab color, which an image in its own colors must carry.
      icon: image(false, themeAppearance === "dark" ? "#ffffff" : "#000000"),
      selectedIcon: image(true, activeTabTintColor),
    };
  }, [activeTabTintColor, showsInboxDot, themeAppearance]);
  const selectedTab = workspace.state.selectedTab;
  const selectedSlot = workspace.settingsOpen
    ? -1
    : primaryTabs.includes(selectedTab)
      ? primaryTabs.indexOf(selectedTab)
      : selectedTab === "home" && primaryTabs.includes("threads")
        ? primaryTabs.indexOf("threads")
        : -1;
  const selectedScreenKey =
    selectedSlot === -1 ? "settings" : NATIVE_WORKSPACE_TAB_SLOTS[selectedSlot]!;
  // A slot renders its body the first time it's selected. Until it has, UIKit keeps the last
  // tab's snapshot over it, so the switch never shows a half-built tab.
  const [mountedSlots, setMountedSlots] = useState<ReadonlySet<string>>(() => new Set());
  // Once the first tab is up, the others mount their headers for UIKit to put in the window
  // once: iOS 26 fades bar items in the first time they enter it, which a first visit would show.
  const [prewarm, setPrewarm] = useState(false);
  const [columnMetrics, setColumnMetrics] = useState<ReadonlyMap<string, NativeLayoutMetrics>>(
    () => new Map(),
  );
  const publishColumnMetrics = useCallback(
    (column: string, metrics: NativeLayoutMetrics) =>
      setColumnMetrics((current) =>
        JSON.stringify(current.get(column)) === JSON.stringify(metrics)
          ? current
          : new Map(current).set(column, metrics),
      ),
    [],
  );
  const sharedColumnMetrics = useMemo(
    () => ({
      byColumn: columnMetrics,
      publish: publishColumnMetrics,
    }),
    [columnMetrics, publishColumnMetrics],
  );
  const [prewarmRequests, setPrewarmRequests] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const prewarmReady = mountedSlots.size > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits for the JS thread to go idle after the first tab mounts
  useEffect(() => {
    if (!prewarmReady || prewarm) return;
    const handle = requestIdleCallback(() => setPrewarm(true), { timeout: 2_000 });
    return () => cancelIdleCallback(handle);
  }, [prewarmReady, prewarm]);
  const request = { selectedScreenKey, baseProvenance: provenance };
  return (
    <View style={{ flex: 1 }}>
      <WorkspaceColumnMetricsContext value={sharedColumnMetrics}>
        <Tabs.Host
          navStateRequest={request}
          tabBarHidden={props.hidden || !systemTabBar}
          ios={{
            tabBarControllerMode: "tabBar",
            tabBarMinimizeBehavior: "never",
            tabBarTintColor: activeTabTintColor,
          }}
          onTabSelectionRejected={({
            nativeEvent,
          }: NativeSyntheticEvent<TabSelectionRejectedEvent>) =>
            setProvenance(nativeEvent.provenance)
          }
          onTabSelected={({ nativeEvent }: NativeSyntheticEvent<TabSelectedEvent>) => {
            setProvenance(nativeEvent.provenance);
            if (nativeEvent.actionOrigin === "programmaticJs") return;
            const tab = workspaceTabForNativeSlot(primaryTabs, nativeEvent.selectedScreenKey);
            if (tab) selectTab(tab, { repeated: nativeEvent.isRepeated });
          }}
        >
          {NATIVE_WORKSPACE_TAB_SLOTS.map((slot, index) => {
            const settings = slot === "settings";
            const tab = settings
              ? selectedSlot === -1 && !workspace.settingsOpen
                ? selectedTab
                : (overflow ?? selectedTab)
              : primaryTabs[index];
            if (!tab) return null;
            const label = settings ? gt`Settings` : resolveNavigationTabLabel(tab, homeLabel, m);
            const dotIcons = !settings && tab === "inbox" ? inboxDotIcons : null;
            return (
              <Tabs.Screen
                // Stable slot controllers keep UIKit's stacks attached when a section moves into Settings.
                key={slot}
                screenKey={slot}
                title=""
                tabBarItemAccessibilityLabel={
                  dotIcons ? `${label}, ${gt`${{ count: urgentInboxCount }} urgent`}` : label
                }
                ios={{
                  prewarmRequest: prewarmRequests.get(slot) ?? 0,
                  contentReady: mountedSlots.has(slot),
                  icon: settings
                    ? { type: "sfSymbol", name: "gearshape" }
                    : tab === "pullRequests"
                      ? {
                          type: "imageSource",
                          imageSource: PULL_REQUEST_ICON,
                          renderingMode: "template",
                        }
                      : tab === "issues"
                        ? {
                            type: "imageSource",
                            imageSource: ISSUE_ICON,
                            renderingMode: "template",
                          }
                        : (dotIcons?.icon ?? { type: "sfSymbol", name: NAVIGATION_TAB_ICONS[tab] }),
                  selectedIcon: !settings
                    ? tab === "home"
                      ? { type: "sfSymbol", name: "crown.fill" }
                      : tab === "threads"
                        ? { type: "sfSymbol", name: "text.bubble.fill" }
                        : tab === "inbox"
                          ? (dotIcons?.selectedIcon ?? { type: "sfSymbol", name: "tray.fill" })
                          : undefined
                    : undefined,
                  standardAppearance:
                    !settings && tab === "home" ? GOLD_CROWN[themeAppearance] : undefined,
                  ...(!settings && tab === "home" ? crownIcons : null),
                  overrideScrollViewContentInsetAdjustmentBehavior: false,
                }}
              >
                <RetainedWorkspaceTab
                  slot={slot}
                  tab={tab}
                  prewarm={prewarm}
                  setMountedSlots={setMountedSlots}
                  setPrewarmRequests={setPrewarmRequests}
                  active={settings ? selectedSlot === -1 : selectedSlot === index}
                >
                  {props.children}
                </RetainedWorkspaceTab>
              </Tabs.Screen>
            );
          })}
        </Tabs.Host>
      </WorkspaceColumnMetricsContext>
      {(deviceType === "pad" ||
        compactTabs ||
        (layout.variant === "medium" &&
          !workspaceUsesColumns(selectedTab, workspace.settingsOpen))) &&
      !props.tabsInSidebarColumn ? (
        <WorkspaceTabDock placement="window" hidden={props.hidden || hiddenWithSidebar} />
      ) : null}
    </View>
  );
}
