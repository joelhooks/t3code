import { useGT, useMessages } from "gt-react-native";
import { tapTab } from "../../diagnostics/uiTapCounts";
import { useActiveNewTask } from "../../../state/active-new-task";
import {
  MOBILE_RAIL_PRIMARY_CAPACITY,
  selectedNavigationTab,
  visibleNavigationTabs,
} from "./navigation-tab-order";
import { Toolbar } from "../../../components/ui/Toolbar";
import { createNativeHeaderMenu } from "../../../components/ui/nativeHeaderMenu.ios";
import { useControlTheme } from "../../../components/ui/useControlTheme";
import { useDecisionInboxUrgentCount } from "../../decision-inbox/decisionInboxStore";
import {
  NAVIGATION_TAB_ICONS,
  resolveNavigationTabLabel,
  useHomeTabLabel,
  useNavigationTabOptions,
  useNavigationTabOrder,
  useHiddenNavigationTabs,
} from "./navigation-tabs";
import { TAB_COLORS } from "./tab-colors";
import { useInboxDotIcons } from "./useInboxDotIcons";
import { useOverflowNavigationMenu } from "./useOverflowNavigationMenu";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import { useFloatingWorkspaceTabs, useSidebarWorkspaceTabs } from "./useSystemWorkspaceTabBar";
import { useWorkspaceCompose } from "./useWorkspaceCompose";

const PULL_REQUEST_ICON = require("../../../../assets/icons/pull-request.png");
const ISSUE_ICON = require("../../../../assets/icons/issue.png");

export function WorkspaceTabToolbarButtons() {
  const gt = useGT();
  const m = useMessages();
  const tabOptions = useNavigationTabOptions();
  const homeLabel = useHomeTabLabel();
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const workspace = useWorkspaceTabs()!;
  const selectTab = useSelectWorkspaceTab();
  const selected = selectedNavigationTab(
    order,
    workspace.state.selectedTab,
    workspace.settingsOpen,
    hidden,
    MOBILE_RAIL_PRIMARY_CAPACITY,
    tabOptions,
  );
  const { colorScheme, colors } = useControlTheme();
  const selectedTint = colors["--color-primary"];
  const urgentInboxCount = useDecisionInboxUrgentCount();
  const inboxDotIcons = useInboxDotIcons(selectedTint);
  const inboxDotIcon = selected === "inbox" ? inboxDotIcons?.selectedIcon : inboxDotIcons?.icon;
  return (
    <>
      {visibleNavigationTabs(order, hidden, MOBILE_RAIL_PRIMARY_CAPACITY, tabOptions).map((tab) => (
        <Toolbar.Button
          key={tab}
          identifier={`workspace-tab-${tab}`}
          accessibilityLabel={
            tab === "inbox" && urgentInboxCount > 0
              ? `${resolveNavigationTabLabel(tab, homeLabel, m)}, ${gt`${{ count: urgentInboxCount }} urgent`}`
              : resolveNavigationTabLabel(tab, homeLabel, m)
          }
          icon={
            tab === "pullRequests"
              ? { type: "image", source: PULL_REQUEST_ICON, tinted: true }
              : tab === "issues"
                ? { type: "image", source: ISSUE_ICON, tinted: true }
                : tab === "home" && selected === "home"
                  ? "crown.fill"
                  : tab === "inbox" && inboxDotIcon
                    ? { type: "image", source: inboxDotIcon, tinted: false }
                    : tab === "inbox" && selected === "inbox"
                      ? "tray.fill"
                      : NAVIGATION_TAB_ICONS[tab]
          }
          tintColor={
            selected !== tab
              ? undefined
              : tab === "home"
                ? TAB_COLORS[colorScheme].crown
                : selectedTint
          }
          onPress={() => {
            tapTab(tab);
            selectTab(tab, { repeated: selected === tab });
          }}
        />
      ))}
      <Toolbar.Button
        identifier="workspace-tab-settings"
        accessibilityLabel={gt`Settings`}
        icon="gearshape"
        tintColor={selected === "settings" ? selectedTint : undefined}
        onPress={() => {
          tapTab("settings");
          selectTab("settings");
        }}
      />
    </>
  );
}

export function useSectionHeaderCompose() {
  const sidebarTabs = useSidebarWorkspaceTabs();
  const floatingTabs = useFloatingWorkspaceTabs();
  const compose = useWorkspaceCompose();
  const activeNewTask = useActiveNewTask();
  return compose !== null && sidebarTabs !== "picker" && !floatingTabs && activeNewTask === null
    ? compose
    : null;
}

export function WorkspaceSectionToolbar({
  showCompose = true,
  showMoreMenu = true,
}: {
  readonly showCompose?: boolean;
  readonly showMoreMenu?: boolean;
}) {
  const sidebarTabs = useSidebarWorkspaceTabs();
  const compose = useSectionHeaderCompose();
  const { menu: moreMenu } = useOverflowNavigationMenu();
  const renderCompose = showCompose && compose !== null;
  const renderMore = showMoreMenu && moreMenu !== null;
  return (
    <>
      {renderCompose || renderMore ? (
        <Toolbar placement="right">
          {renderCompose ? (
            <Toolbar.Button
              identifier="workspace-compose"
              accessibilityLabel={compose.label}
              icon="square.and.pencil"
              onPress={compose.onPress}
              separateBackground
            />
          ) : null}
          {renderMore ? createNativeHeaderMenu(moreMenu) : null}
        </Toolbar>
      ) : null}
      {sidebarTabs === "toolbar" ? (
        <Toolbar placement="bottom">
          <WorkspaceTabToolbarButtons />
        </Toolbar>
      ) : null}
    </>
  );
}
