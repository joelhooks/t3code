import { RegistryContext, useAtomMount, useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import {
  createContext,
  use,
  useMemo,
  useState,
  type Dispatch,
  type ReactNode,
  useLayoutEffect,
  useRef,
} from "react";
import { saveMobilePreferences } from "../../../state/preferences";
import { useAtomCommand } from "../../../state/use-atom-command";
import {
  isSharedSlotTab,
  resolveSelectedNavigationTab,
  enabledNavigationTabs,
  resolveHiddenNavigationTabs,
} from "./navigation-tab-order";
import { recordThreadsListShown } from "./workspace-selection-store";
import {
  initialWorkspaceTabsState,
  resolveWorkspaceTabOrder,
  workspaceTabsReducer,
  type WorkspaceSearchTab,
  type WorkspaceTab,
  type WorkspaceTabsAction,
  type WorkspaceTabsState,
  workspaceRootThread,
  workspaceTabForRoutes,
} from "./workspace-tabs-state";
import { homeThreadIds, matchesAnchoredThread } from "@t3tools/client-runtime/cartridges";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { effectiveMobilePreferencesAtom } from "../../../state/agent-ui-preferences";
import { useInboxTabAvailable } from "./navigation-tabs";
import { syncTelemetryActiveTab } from "../../diagnostics/uxNavigationTelemetry";
import { mobileHomeThreadId } from "../../threads/homeThread";

// The context carries no tab state, so its value survives tab switches. Every mounted tab reads it,
// and a value that changed per switch re-rendered all of them, hidden ones included.
export const WorkspaceTabsContext = createContext<{
  readonly stateAtom: Atom.Atom<WorkspaceTabsState>;
  readonly dispatch: Dispatch<WorkspaceTabsAction>;
  readonly isTabActive: (tab: WorkspaceTab) => boolean;
  readonly bottomClearance: number;
  readonly settingsOpen: boolean;
  readonly getScrollOffset: (tab: WorkspaceSearchTab) => number;
  readonly recordScrollOffset: (tab: WorkspaceSearchTab, offset: number) => void;
  /** Leaves search and returns the list to where it was when search began. */
  readonly cancelSearch: (tab: WorkspaceSearchTab) => void;
} | null>(null);

const noWorkspaceTabsAtom = Atom.make<WorkspaceTabsState | null>(null);

export function useWorkspaceTabControls() {
  return use(WorkspaceTabsContext);
}

/** Re-renders only when the selected value changes, unlike `useWorkspaceTabs`. */
export function useWorkspaceTabsSelector<A>(
  select: (state: WorkspaceTabsState) => A,
): A | undefined {
  const controls = use(WorkspaceTabsContext);
  return useAtomValue(controls?.stateAtom ?? noWorkspaceTabsAtom, (state) =>
    state === null ? undefined : select(state),
  );
}

/** The whole tab state. Re-renders on every tab change, so tab panes use the selector instead. */
export function useWorkspaceTabs() {
  const controls = use(WorkspaceTabsContext);
  const state = useWorkspaceTabsSelector((current) => current);
  return useMemo(() => (controls && state ? { ...controls, state } : null), [controls, state]);
}

type MobilePreferencesResult = Atom.Type<typeof effectiveMobilePreferencesAtom>;

/** Whether the workspace's first page is the Home thread; undefined outside the root stack. */
type HomeThreadOpen = boolean | undefined;

/** Settles Home or Chats by the routes, and moves off a tab that is hidden or no longer exists. */
function resolveWorkspaceTabsSelection(
  state: WorkspaceTabsState,
  preferences: MobilePreferencesResult,
  inboxAvailable: boolean,
  homeThreadOpen: HomeThreadOpen,
): WorkspaceTabsState {
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value : undefined;
  const homeConfigured = mobileHomeThreadId(saved?.homeThreadId) !== null;
  const options = { homeConfigured, inboxAvailable };
  const order = resolveWorkspaceTabOrder(saved?.navigationTabOrder, options);
  const hidden = resolveHiddenNavigationTabs(saved?.hiddenNavigationTabs, options);
  const routeTab =
    homeThreadOpen === undefined
      ? state.selectedTab
      : workspaceTabForRoutes(
          state.selectedTab,
          homeThreadOpen,
          enabledNavigationTabs(order, hidden, options),
        );
  const selected = resolveSelectedNavigationTab(order, hidden, routeTab, options);
  return selected && selected !== state.selectedTab
    ? workspaceTabsReducer(state, { type: "select", tab: selected })
    : state;
}

// One model per provider. Handlers on frozen screens keep stale closures, so
// they read the current selection from the registry at call time.
function createWorkspaceTabsModel(selectedTab?: WorkspaceTab) {
  const stored = Atom.make(initialWorkspaceTabsState(selectedTab));
  const inboxAvailable = Atom.make(false);
  const scrollOffsets: Record<WorkspaceSearchTab, number> = {
    home: 0,
    threads: 0,
    inbox: 0,
    pullRequests: 0,
    issues: 0,
    workflows: 0,
    usage: 0,
    settings: 0,
  };
  const resolvedFor = (homeThreadOpen: HomeThreadOpen) =>
    Atom.make((get) =>
      resolveWorkspaceTabsSelection(
        get(stored),
        get(effectiveMobilePreferencesAtom),
        get(inboxAvailable),
        homeThreadOpen,
      ),
    );
  const resolved = {
    home: resolvedFor(true),
    list: resolvedFor(false),
    any: resolvedFor(undefined),
  };
  return {
    stored,
    inboxAvailable,
    // One atom per answer, so the render that shows new routes also reads their tab.
    resolved: (homeThreadOpen: HomeThreadOpen) =>
      homeThreadOpen === undefined ? resolved.any : homeThreadOpen ? resolved.home : resolved.list,
    getScrollOffset: (tab: WorkspaceSearchTab) => scrollOffsets[tab],
    recordScrollOffset: (tab: WorkspaceSearchTab, offset: number) => {
      scrollOffsets[tab] = offset;
    },
  };
}

function WorkspaceInboxAvailabilitySync(props: {
  readonly atom: Atom.Writable<boolean, boolean>;
  readonly resolvedAtom: Atom.Atom<WorkspaceTabsState>;
}) {
  const registry = use(RegistryContext);
  const available = useInboxTabAvailable();
  const selectedTab = useAtomValue(props.resolvedAtom, (state) => state.selectedTab);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes inbox availability into the workspace tab model atom without re-rendering the provider or its mounted tabs
  useLayoutEffect(() => {
    if (registry.get(props.atom) !== available) {
      registry.set(props.atom, available);
    }
  }, [available, props.atom, registry]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the resolved workspace tab for structural telemetry breadcrumbs without re-rendering the provider
  useLayoutEffect(() => {
    syncTelemetryActiveTab(selectedTab);
  }, [selectedTab]);
  return null;
}

export function WorkspaceTabsProvider(props: {
  readonly children: ReactNode;
  readonly settingsOpen?: boolean;
  readonly initialTab?: WorkspaceTab;
  /** The root stack's routes without its sheets and modals; they decide Home or Chats. */
  readonly workspaceRoutes?: Parameters<typeof workspaceRootThread>[0];
}) {
  const registry = use(RegistryContext);
  const [model] = useState(() => createWorkspaceTabsModel(props.initialTab));
  const rootThread = props.workspaceRoutes && workspaceRootThread(props.workspaceRoutes);
  const homeThreadOpen = useAtomValue(effectiveMobilePreferencesAtom, (preferences) => {
    if (!rootThread) return rootThread === null ? false : undefined;
    const saved = AsyncResult.isSuccess(preferences) ? preferences.value : undefined;
    const home = homeThreadIds(mobileHomeThreadId(saved?.homeThreadId));
    const thread = {
      environmentId: EnvironmentId.make(rootThread.environmentId),
      id: rootThread.threadId,
    };
    return home !== null && matchesAnchoredThread(thread, home);
  });
  const stateAtom = model.resolved(homeThreadOpen);
  // Handlers on frozen screens keep the atom of the routes they rendered with.
  const latestStateAtom = useRef(stateAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- points the handlers of frozen screens at the atom this commit rendered
  useLayoutEffect(() => {
    latestStateAtom.current = stateAtom;
  }, [stateAtom]);
  // Keeps the tab state alive without re-rendering this provider on each change.
  useAtomMount(stateAtom);
  const onlyListOpen = props.workspaceRoutes?.every((route) => route.name === "Home") === true;
  const threadsListShown = useAtomValue(
    stateAtom,
    (state) => onlyListOpen && state.selectedTab === "threads",
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the tab's memory outlives this provider, and Back can reach the list without a handler of ours
  useLayoutEffect(() => {
    if (threadsListShown) recordThreadsListShown();
  }, [threadsListShown]);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const dispatch = (action: WorkspaceTabsAction) => {
    const nextState = workspaceTabsReducer(registry.get(latestStateAtom.current), action);
    registry.set(model.stored, nextState);
    if (action.type === "select") {
      syncTelemetryActiveTab(nextState.selectedTab);
      if (isSharedSlotTab(action.tab)) void savePreferences({ sharedSlotTab: action.tab });
    }
  };
  const context = {
    stateAtom,
    dispatch,
    isTabActive: (tab: WorkspaceTab) => registry.get(latestStateAtom.current).selectedTab === tab,
    bottomClearance: 0,
    settingsOpen: props.settingsOpen ?? false,
    getScrollOffset: model.getScrollOffset,
    recordScrollOffset: model.recordScrollOffset,
    cancelSearch: (tab: WorkspaceSearchTab) => {
      model.recordScrollOffset(
        tab,
        registry.get(latestStateAtom.current).tabs[tab].searchEntryOffset,
      );
      dispatch({ type: "cancel", tab });
    },
  };
  return (
    <WorkspaceTabsContext value={context}>
      <WorkspaceInboxAvailabilitySync atom={model.inboxAvailable} resolvedAtom={stateAtom} />
      {props.children}
    </WorkspaceTabsContext>
  );
}
