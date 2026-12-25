import {
  AGENT_UI_RAIL_PRIMARY_CAPACITY,
  AGENT_UI_UNHIDEABLE_TABS,
  enforcePinnedNavigationTabSlots,
} from "@t3tools/contracts/agentUiPreferences";
import { msg, type Msg } from "gt-react-native";

export const NAVIGATION_TAB_ORDER = [
  "home",
  "inbox",
  "threads",
  "pullRequests",
  "usage",
  "issues",
] as const;
/** Built, but left out of the primary tab bar and Settings customization. */
type UnlistedTab = "workflows";
export type NavigationTab = (typeof NAVIGATION_TAB_ORDER)[number] | UnlistedTab;

/** Maximum primary destinations shown in the mobile rail beside Settings (4 items total). */
export const MOBILE_RAIL_PRIMARY_CAPACITY = AGENT_UI_RAIL_PRIMARY_CAPACITY;

export const UNHIDEABLE_NAVIGATION_TABS: readonly NavigationTab[] = AGENT_UI_UNHIDEABLE_TABS;

export function isUnhideableNavigationTab(tab: NavigationTab): boolean {
  return UNHIDEABLE_NAVIGATION_TABS.includes(tab);
}

export interface NavigationTabOptions {
  readonly homeConfigured?: boolean;
  readonly inboxAvailable?: boolean;
}

const SHARED_SLOT_TABS = ["pullRequests", "issues"] as const;
export type SharedSlotTab = (typeof SHARED_SLOT_TABS)[number];

export function isSharedSlotTab(value: unknown): value is SharedSlotTab {
  return SHARED_SLOT_TABS.some((tab) => tab === value);
}

export function availableNavigationTabOrder(
  options?: NavigationTabOptions,
): readonly NavigationTab[] {
  return NAVIGATION_TAB_ORDER.filter(
    (tab) =>
      (tab !== "home" || Boolean(options?.homeConfigured)) &&
      (tab !== "inbox" || Boolean(options?.inboxAvailable)),
  );
}

export function navigationCustomizationAvailable(
  registeredSections: number = availableNavigationTabOrder().length,
) {
  return registeredSections > MOBILE_RAIL_PRIMARY_CAPACITY;
}

export const NAVIGATION_TAB_LABELS: Readonly<Record<NavigationTab, string | Msg>> = {
  home: msg({ context: "navigation tab, configured Home thread" })`Home`,
  threads: msg({ context: "navigation tab, list of chat threads" })`Threads`,
  inbox: msg({ context: "navigation tab, decisions waiting for the user" })`Inbox`,
  pullRequests: msg({ context: "navigation tab, pull requests" })`Pulls`,
  issues: msg({ context: "navigation tab, issues from an issue tracker" })`Issues`,
  workflows: msg({ context: "navigation tab, durable workflow runs" })`Workflows`,
  usage: msg({ context: "navigation tab, provider usage limits" })`Usage`,
};

export const NAVIGATION_TAB_MENU_LABELS: Readonly<Record<NavigationTab, string | Msg>> = {
  ...NAVIGATION_TAB_LABELS,
  pullRequests: msg("Pull requests"),
};

function isAvailableNavigationTab(
  value: unknown,
  available: readonly NavigationTab[],
): value is NavigationTab {
  return available.some((tab) => tab === value);
}

/** Complete older preferences without losing their order or retaining removed sections. */
export function resolveNavigationTabOrder(
  saved?: readonly unknown[],
  options?: NavigationTabOptions,
): readonly NavigationTab[] {
  const available = availableNavigationTabOrder(options);
  if (!saved?.length) return enforcePinnedNavigationTabSlots(available, UNHIDEABLE_NAVIGATION_TABS);
  return enforcePinnedNavigationTabSlots(
    [
      ...new Set([
        ...saved.filter((tab): tab is NavigationTab => isAvailableNavigationTab(tab, available)),
        ...available,
      ]),
    ],
    UNHIDEABLE_NAVIGATION_TABS,
  );
}

export function moveNavigationTab(
  saved: readonly unknown[] | undefined,
  tab: NavigationTab,
  position: number,
  options?: NavigationTabOptions,
): readonly NavigationTab[] {
  const order = [...resolveNavigationTabOrder(saved, options)];
  const from = order.indexOf(tab);
  if (from === -1) return order;
  const to = Math.max(0, Math.min(order.length - 1, position));
  order.splice(from, 1);
  order.splice(to, 0, tab);
  return enforcePinnedNavigationTabSlots(order, UNHIDEABLE_NAVIGATION_TABS);
}

export function resolveHiddenNavigationTabs(
  saved?: readonly unknown[],
  options?: NavigationTabOptions,
): readonly NavigationTab[] {
  const available = availableNavigationTabOrder(options);
  return [
    ...new Set(
      saved?.filter(
        (tab): tab is NavigationTab =>
          isAvailableNavigationTab(tab, available) && !isUnhideableNavigationTab(tab),
      ) ?? [],
    ),
  ];
}

export function toggleNavigationTabVisibility(
  saved: readonly unknown[] | undefined,
  tab: NavigationTab,
  options?: NavigationTabOptions,
): readonly NavigationTab[] {
  const available = availableNavigationTabOrder(options);
  const hidden = resolveHiddenNavigationTabs(saved, options);
  if (isUnhideableNavigationTab(tab)) return hidden;
  if (hidden.includes(tab)) {
    return hidden.filter((candidate) => candidate !== tab);
  }
  const enabledCount = available.filter((candidate) => !hidden.includes(candidate)).length;
  // Never leave zero primary destinations enabled.
  if (enabledCount <= 1) return hidden;
  return [...hidden, tab];
}

export function enabledNavigationTabs(
  saved?: readonly unknown[],
  hidden?: readonly unknown[],
  options?: NavigationTabOptions,
) {
  const excluded = resolveHiddenNavigationTabs(hidden, options);
  return resolveNavigationTabOrder(saved, options).filter((tab) => !excluded.includes(tab));
}

export function visibleNavigationTabs(
  saved?: readonly unknown[],
  hidden?: readonly unknown[],
  capacity = MOBILE_RAIL_PRIMARY_CAPACITY,
  options?: NavigationTabOptions,
) {
  return enabledNavigationTabs(saved, hidden, options).slice(0, capacity);
}

export function overflowNavigationTabs(
  saved?: readonly unknown[],
  hidden?: readonly unknown[],
  capacity = MOBILE_RAIL_PRIMARY_CAPACITY,
  options?: NavigationTabOptions,
) {
  return enabledNavigationTabs(saved, hidden, options).slice(capacity);
}

export function selectedNavigationTab(
  saved: readonly unknown[] | undefined,
  selected: NavigationTab,
  settingsOpen: boolean,
  hidden?: readonly unknown[],
  capacity = MOBILE_RAIL_PRIMARY_CAPACITY,
  options?: NavigationTabOptions,
): NavigationTab | "settings" {
  if (settingsOpen) return "settings";
  const visible = visibleNavigationTabs(saved, hidden, capacity, options);
  if (visible.includes(selected)) return selected;
  if (selected === "home" && visible.includes("threads")) return "threads";
  return "settings";
}

export function resolveSelectedNavigationTab(
  saved: readonly unknown[] | undefined,
  hidden: readonly unknown[] | undefined,
  selected: NavigationTab,
  options?: NavigationTabOptions,
) {
  const enabled = enabledNavigationTabs(saved, hidden, options);
  if (enabled.includes(selected)) return selected;
  if (selected === "inbox" && enabled.includes("threads")) return "threads";
  return enabled[0];
}

/**
 * What VoiceOver calls each tab, and the key a UIKit bar is built under. UIKit loses accessible
 * names when nil-titled items change in place, so new names rebuild the bar. The urgent count stays
 * out of the key: it changes often, and a rebuild would drop a touch on the bar.
 */
export function tabBarNames(
  tabs: readonly (NavigationTab | "settings")[],
  names: Readonly<Record<string, string>>,
  inboxUrgent: string | null,
) {
  return {
    labels:
      inboxUrgent !== null && names.inbox !== undefined
        ? { ...names, inbox: `${names.inbox}, ${inboxUrgent}` }
        : names,
    key: tabs.map((tab) => `${tab}=${names[tab]}`).join(":"),
  };
}
