import type { NavigationState } from "@react-navigation/native";
import {
  isUsageTelemetryActive,
  recordBackButtonTap,
  recordPostTransitionInteraction,
  recordTransitionLand,
  type UsageBackButtonSource,
  type UsageForegroundState,
  type UsagePostTransitionInteractionKind,
  type UsageScrollOffsetBucket,
} from "@t3tools/client-runtime/cartridges";

import { checkInboxChat, tap } from "./uiTapCounts";
import { isWorkspaceOverlayRoute } from "../layout/workspace-overlay-routes";

// Short window so a specific interaction (scroll, composer_focus, tab_switch, back) can claim
// a touch before falling back to a generic "press" post-transition interaction.
const PRESS_FALLBACK_DELAY_MS = 100;
// React Navigation commits goBack() asynchronously on the next render; if no state change arrives
// within this window, surface the back button tap as a "noop".
const BACK_BUTTON_OUTCOME_DELAY_MS = 150;

let activeWorkspaceTab: string | undefined;
let lastRouteKey: string | undefined;
let lastRouteName: string | undefined;
let lastTab: string | undefined;
let lastHasModal: boolean | undefined;
let navigationStateSeq = 0;

let pendingTransition: {
  readonly routeName: string;
  readonly landedAtMs: number;
} | null = null;
let pendingTouchStartMs: number | null = null;
let pressFallbackTimer: ReturnType<typeof setTimeout> | undefined;

let pendingBackTap: {
  readonly routeName: string;
  readonly source: UsageBackButtonSource;
  readonly timer: ReturnType<typeof setTimeout>;
} | null = null;

function isSettingsTabActive(workspaceRoutes: readonly { readonly name: string }[]): boolean {
  const top = workspaceRoutes.at(-1)?.name ?? "";
  return workspaceRoutes.some((route) => route.name === "Settings") && top.startsWith("Settings");
}

function clearPressFallback(): void {
  if (pressFallbackTimer !== undefined) {
    clearTimeout(pressFallbackTimer);
    pressFallbackTimer = undefined;
  }
  pendingTouchStartMs = null;
}

function armTransition(routeName: string): void {
  clearPressFallback();
  pendingTransition = { routeName, landedAtMs: performance.now() };
}

function resolvePendingBackTap(outcome: "navigated" | "noop"): void {
  if (!pendingBackTap) return;
  const current = pendingBackTap;
  pendingBackTap = null;
  clearTimeout(current.timer);
  recordBackButtonTap({
    routeName: current.routeName,
    outcome,
    source: current.source,
  });
}

export function syncTelemetryActiveTab(tab: string | undefined): void {
  activeWorkspaceTab = tab;
}

export function readNavigationBreadcrumb(
  state: NavigationState | undefined,
): UsageForegroundState | undefined {
  if (!state || state.routes.length === 0) return undefined;
  const activeRoutes = state.routes.slice(0, state.index + 1);
  const topRoute = activeRoutes[activeRoutes.length - 1];
  if (!topRoute) return undefined;
  const hasModal = activeRoutes.some((route) => isWorkspaceOverlayRoute(route.name));
  const workspaceRoutes = activeRoutes.filter((route) => !isWorkspaceOverlayRoute(route.name));
  const tab = isSettingsTabActive(workspaceRoutes) ? "settings" : activeWorkspaceTab;
  return {
    routeName: topRoute.name,
    ...(tab ? { tab } : {}),
    hasModal,
  };
}

export function recordNavigationTransition(state: NavigationState | undefined): void {
  if (!state || state.routes.length === 0) return;
  const activeRoutes = state.routes.slice(0, state.index + 1);
  const topRoute = activeRoutes[activeRoutes.length - 1];
  if (!topRoute) return;

  checkInboxChat(topRoute);
  navigationStateSeq += 1;
  if (pendingBackTap) resolvePendingBackTap("navigated");

  const breadcrumb = readNavigationBreadcrumb(state);
  const routeName = breadcrumb?.routeName ?? topRoute.name;
  const tab = breadcrumb?.tab;
  const hasModal = breadcrumb?.hasModal ?? false;

  if (
    topRoute.key === lastRouteKey &&
    routeName === lastRouteName &&
    tab === lastTab &&
    hasModal === lastHasModal
  ) {
    return;
  }

  const fromRoute = lastRouteName;
  lastRouteKey = topRoute.key;
  lastRouteName = routeName;
  lastTab = tab;
  lastHasModal = hasModal;

  if (!isUsageTelemetryActive()) return;
  recordTransitionLand({
    ...(fromRoute ? { fromRoute } : {}),
    toRoute: routeName,
    ...(tab ? { tab } : {}),
    hasModal,
  });
  armTransition(routeName);
}

export function recordWorkspaceTabChange(
  nextTab: string,
  options?: { readonly userInitiated?: boolean },
): void {
  if (options?.userInitiated) {
    notePostTransitionInteraction("tab_switch");
  }
  const previousTab = activeWorkspaceTab;
  activeWorkspaceTab = nextTab;
  if (!options?.userInitiated || previousTab === nextTab) return;
  if (lastRouteName !== "Home" || lastTab === nextTab) return;
  lastTab = nextTab;
  if (!isUsageTelemetryActive()) return;
  recordTransitionLand({
    fromRoute: "Home",
    toRoute: "Home",
    tab: nextTab,
    ...(lastHasModal !== undefined ? { hasModal: lastHasModal } : {}),
  });
  armTransition("Home");
}

export function notePostTransitionInteraction(
  interactionKind: UsagePostTransitionInteractionKind,
  atMs?: number,
): void {
  if (!pendingTransition) return;
  const current = pendingTransition;
  pendingTransition = null;
  clearPressFallback();
  recordPostTransitionInteraction({
    routeName: current.routeName,
    firstInteractionMs: Math.max(0, Math.round((atMs ?? performance.now()) - current.landedAtMs)),
    interactionKind,
  });
}

export function noteRootTouchStart(): void {
  if (!pendingTransition) return;
  pendingTouchStartMs = performance.now();
}

export function noteRootTouchEnd(): void {
  if (!pendingTransition) {
    pendingTouchStartMs = null;
    return;
  }
  const touchAt = pendingTouchStartMs ?? performance.now();
  pendingTouchStartMs = null;
  if (pressFallbackTimer !== undefined) return;
  pressFallbackTimer = setTimeout(() => {
    pressFallbackTimer = undefined;
    notePostTransitionInteraction("press", touchAt);
  }, PRESS_FALLBACK_DELAY_MS);
}

export function noteRootTouchCancel(): void {
  pendingTouchStartMs = null;
}

export function trackBackButtonTap(
  routeName: string | undefined,
  source: UsageBackButtonSource,
  invoke: () => void,
): void {
  if (source === "header") tap("top.back");
  notePostTransitionInteraction("back");
  if (!isUsageTelemetryActive()) {
    invoke();
    return;
  }
  if (pendingBackTap) resolvePendingBackTap("noop");
  const resolvedRoute = routeName ?? lastRouteName ?? "Unknown";
  const seqBefore = navigationStateSeq;
  const timer = setTimeout(() => {
    if (!pendingBackTap) return;
    resolvePendingBackTap(navigationStateSeq !== seqBefore ? "navigated" : "noop");
  }, BACK_BUTTON_OUTCOME_DELAY_MS);
  pendingBackTap = { routeName: resolvedRoute, source, timer };
  invoke();
}

export function recordThreadFeedLanding(detail: {
  readonly atBottom: boolean;
  readonly scrollOffsetBucket: UsageScrollOffsetBucket;
}): void {
  if (!isUsageTelemetryActive()) return;
  recordTransitionLand({
    ...(lastRouteName && lastRouteName !== "Thread" ? { fromRoute: lastRouteName } : {}),
    toRoute: "Thread",
    ...(activeWorkspaceTab ? { tab: activeWorkspaceTab } : {}),
    atBottom: detail.atBottom,
    scrollOffsetBucket: detail.scrollOffsetBucket,
    ...(lastHasModal !== undefined ? { hasModal: lastHasModal } : {}),
  });
}
