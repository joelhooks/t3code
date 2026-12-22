import { useAtomValue } from "@effect/atom-react";
import { msg } from "gt-react-native";
import { AsyncResult } from "effect/reactivity";
import { Platform } from "react-native";
import {
  MOBILE_RAIL_PRIMARY_CAPACITY,
  NAVIGATION_TAB_LABELS,
  NAVIGATION_TAB_MENU_LABELS,
  enabledNavigationTabs,
  overflowNavigationTabs,
  resolveHiddenNavigationTabs,
  type NavigationTab,
} from "./navigation-tab-order";
import type { AppSymbolName } from "../../../components/ui/AppSymbol";
import type { MessageResolver } from "../../../i18n/messages";
import { mobilePreferencesAtom } from "../../../state/preferences";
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

export function useHomeTabConfigured(): boolean {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const homePreference = AsyncResult.isSuccess(preferences)
    ? preferences.value.homeThreadId
    : undefined;
  return mobileHomeThreadId(homePreference) !== null;
}

export function useHomeTabLabel(): string | null {
  return useConfiguredHomeThread().homeLabel;
}

export function useNavigationTabOrder() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value : undefined;
  const homeConfigured = mobileHomeThreadId(saved?.homeThreadId) !== null;
  return resolveWorkspaceTabOrder(saved?.navigationTabOrder, { homeConfigured });
}

export function useHiddenNavigationTabs() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value : undefined;
  const homeConfigured = mobileHomeThreadId(saved?.homeThreadId) !== null;
  return resolveHiddenNavigationTabs(saved?.hiddenNavigationTabs, { homeConfigured });
}

export function useEnabledNavigationTabs() {
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const homeConfigured = useHomeTabConfigured();
  return enabledNavigationTabs(order, hidden, { homeConfigured });
}

export function useOverflowNavigationTabs(capacity = MOBILE_RAIL_PRIMARY_CAPACITY) {
  const order = useNavigationTabOrder();
  const hidden = useHiddenNavigationTabs();
  const homeConfigured = useHomeTabConfigured();
  return overflowNavigationTabs(order, hidden, capacity, { homeConfigured });
}
