import { offersDecisionInbox } from "@t3tools/client-runtime/cartridges";
import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-react-native";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Platform } from "react-native";
import {
  MOBILE_RAIL_PRIMARY_CAPACITY,
  NAVIGATION_TAB_LABELS,
  NAVIGATION_TAB_MENU_LABELS,
  enabledNavigationTabs,
  overflowNavigationTabs,
  resolveHiddenNavigationTabs,
  type NavigationTab,
  type NavigationTabOptions,
} from "./navigation-tab-order";
import type { AppSymbolName } from "../../../components/ui/AppSymbol";
import type { MessageResolver } from "../../../i18n/messages";
import { effectiveMobilePreferencesAtom } from "../../../state/agent-ui-preferences";
import { mobilePreferencesAtom } from "../../../state/preferences";
import {
  pendingDecisionInboxDeepLinkAtom,
  useDecisionInbox,
  useDecisionInboxTarget,
} from "../../decision-inbox/decisionInboxStore";
import { PullRequestGlyph } from "../../pull-requests/pullRequestGlyphs";
import { mobileHomeThreadId, useConfiguredHomeThread } from "../../threads/homeThread";
import { resolveWorkspaceTabOrder } from "./workspace-tabs-state";

export const WORKSPACE_TAB_LABELS = {
  ...NAVIGATION_TAB_LABELS,
  ...(Platform.OS === "ios"
    ? {
        threads: msg({ context: "navigation tab, list of chat threads" })`Chats`,
        pullRequests: msg({ context: "navigation tab, pull requests" })`PRs`,
      }
    : {}),
};

export const NAVIGATION_TAB_ICONS = {
  home: "crown",
  threads: "text.bubble",
  inbox: "tray",
  pullRequests: PullRequestGlyph.pullRequest,
  issues: "git.issue",
  workflows: "point.3.connected.trianglepath.dotted",
  usage: "chart.bar.xaxis",
} as const satisfies Readonly<Record<NavigationTab, AppSymbolName>>;

/** Standard SF Symbols (also mapped on Android) safe for native UIMenu actions. */
export const NAVIGATION_TAB_MENU_ICONS = {
  home: "crown",
  threads: "text.bubble",
  inbox: "tray",
  pullRequests: "arrow.triangle.branch",
  issues: "circle.inset.filled",
  workflows: "point.3.connected.trianglepath.dotted",
  usage: "chart.bar.xaxis",
} as const satisfies Readonly<Record<NavigationTab, Extract<AppSymbolName, string>>>;

export function resolveNavigationTabLabel(
  tab: NavigationTab,
  homeLabel: string | null | undefined,
  resolve: MessageResolver,
  style: "tab" | "menu" = "tab",
): string {
  if (tab === "home" && homeLabel) return homeLabel;
  return resolve(style === "menu" ? NAVIGATION_TAB_MENU_LABELS[tab] : WORKSPACE_TAB_LABELS[tab]);
}

function useHomeTabConfigured(): boolean {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const homePreference = AsyncResult.isSuccess(preferences)
    ? preferences.value.homeThreadId
    : undefined;
  return mobileHomeThreadId(homePreference) !== null;
}

export function useInboxTabAvailable(): boolean {
  const pendingDeepLink = useAtomValue(pendingDecisionInboxDeepLinkAtom);
  const { environmentId } = useDecisionInboxTarget();
  const inbox = useDecisionInbox(environmentId, true);
  return (
    pendingDeepLink !== null || offersDecisionInbox({ response: inbox.value, error: inbox.error })
  );
}

export function useNavigationTabOptions(): NavigationTabOptions {
  const homeConfigured = useHomeTabConfigured();
  const inboxAvailable = useInboxTabAvailable();
  return { homeConfigured, inboxAvailable };
}

export function useHomeTabLabel(): string | null {
  return useConfiguredHomeThread().homeLabel;
}

export function useNavigationTabOrder() {
  const preferences = useAtomValue(effectiveMobilePreferencesAtom);
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value : undefined;
  const options = useNavigationTabOptions();
  return resolveWorkspaceTabOrder(saved?.navigationTabOrder, options);
}

export function useHiddenNavigationTabs() {
  const preferences = useAtomValue(effectiveMobilePreferencesAtom);
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value : undefined;
  const options = useNavigationTabOptions();
  return resolveHiddenNavigationTabs(saved?.hiddenNavigationTabs, options);
}

export function useEnabledNavigationTabs() {
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const options = useNavigationTabOptions();
  return enabledNavigationTabs(order, hidden, options);
}

export function useOverflowNavigationTabs(capacity = MOBILE_RAIL_PRIMARY_CAPACITY) {
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const options = useNavigationTabOptions();
  return overflowNavigationTabs(order, hidden, capacity, options);
}
