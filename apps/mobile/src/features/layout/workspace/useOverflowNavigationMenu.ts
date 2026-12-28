import { useGT, useMessages } from "gt-react-native";

import type { AppBarMenu, AppBarMenuItem } from "../../../components/ui/AppBar.types";
import { tapTab } from "../../diagnostics/uiTapCounts";
import { useDecisionInboxUrgentCount } from "../../decision-inbox/decisionInboxStore";
import { MOBILE_RAIL_PRIMARY_CAPACITY } from "./navigation-tab-order";
import {
  NAVIGATION_TAB_MENU_ICONS,
  resolveNavigationTabLabel,
  useHomeTabLabel,
  useOverflowNavigationTabs,
} from "./navigation-tabs";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import { useWorkspaceTabControls, useWorkspaceTabsSelector } from "./WorkspaceTabsContext";

/**
 * Automatic `···` More menu entries for enabled destinations outside the primary rail slots.
 * Reordering or toggling tabs updates every More menu surface immediately.
 */
export function useOverflowNavigationMenu(capacity = MOBILE_RAIL_PRIMARY_CAPACITY): {
  readonly items: readonly AppBarMenuItem[];
  readonly menu: AppBarMenu | null;
} {
  const gt = useGT();
  const m = useMessages();
  const overflowTabs = useOverflowNavigationTabs(capacity);
  const homeLabel = useHomeTabLabel();
  const urgentInboxCount = useDecisionInboxUrgentCount();
  const workspace = useWorkspaceTabControls();
  const selectedTab = useWorkspaceTabsSelector((state) => state.selectedTab);
  const settingsOpen = workspace?.settingsOpen ?? false;
  const selectTab = useSelectWorkspaceTab();

  const items: AppBarMenuItem[] = overflowTabs.map((tab) => ({
    id: `overflow-tab:${tab}`,
    title: resolveNavigationTabLabel(tab, homeLabel, m, "menu"),
    icon: NAVIGATION_TAB_MENU_ICONS[tab],
    subtitle:
      tab === "inbox" && urgentInboxCount > 0
        ? gt`${{ count: urgentInboxCount }} urgent`
        : undefined,
    selected: !settingsOpen && selectedTab === tab,
    onPress: () => {
      tapTab(tab);
      selectTab(tab);
    },
  }));

  const menu: AppBarMenu | null =
    items.length > 0
      ? {
          title: gt({ context: "navigation overflow menu button" })`More`,
          icon: "ellipsis",
          items,
        }
      : null;

  return { items, menu };
}
