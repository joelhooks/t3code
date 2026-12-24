import type { WorkspaceSelections } from "../../../persistence/mobile-preferences";
import {
  SETTINGS_PAGE_TARGETS,
  type SettingsPageTarget,
} from "../../settings/components/settings-page-targets";
import { settingsNavigationState } from "../../settings/settings-navigation";
import { withDraftFlowOf } from "../../threads/thread-route-state";
import { firstWorkspacePage } from "../workspace-overlay-routes";
import type { WorkspaceTab } from "./workspace-tabs-state";

type RouteLike = {
  readonly name: string;
  readonly key?: string;
  readonly params?: object | undefined;
};
type ThreadSelection = NonNullable<WorkspaceSelections["threads"]>;
type PullRequestSelection = NonNullable<WorkspaceSelections["pullRequests"]>;
type IssueSelection = NonNullable<WorkspaceSelections["issues"]>;
type HomeThread = { readonly environmentId: string; readonly threadId: string };

/** Opened when Settings has columns and none of its pages has been opened yet. */
export const DEFAULT_SETTINGS_PAGE = "SettingsEnvironments" satisfies SettingsPageTarget;

export function workspaceTabColumns(
  platform: string,
  tab: WorkspaceTab | "settings",
  columns: boolean,
) {
  return columns && (platform === "ios" || (platform === "android" && tab === "settings"));
}

// Pages a Settings row opens, minus Project overview: it shows the project chosen in the
// Settings scope, which resets whenever Settings closes.
const REMEMBERED_SETTINGS_PAGES: ReadonlySet<string> = new Set(
  SETTINGS_PAGE_TARGETS.filter((page) => page !== "SettingsProjectOverview"),
);

export function rememberedSettingsPage(selections: WorkspaceSelections): SettingsPageTarget {
  if (selections.settings === "SettingsMicrophone") return "SettingsVoice";
  return selections.settings && REMEMBERED_SETTINGS_PAGES.has(selections.settings)
    ? (selections.settings as SettingsPageTarget)
    : DEFAULT_SETTINGS_PAGE;
}

/**
 * Whether a remembered chat is reopened. Shells leave idle subagents and older settled chats out,
 * so a missing row does not say the chat is gone; a removal the shell applied does. A chat
 * reopened without a row closes itself when its detail says it was archived or deleted.
 */
export function rememberedThreadReopens(input: {
  readonly listed: boolean;
  readonly removed: boolean;
}) {
  return input.listed || !input.removed;
}

function showsThread(route: RouteLike, thread: ThreadSelection) {
  return (
    route.name === "Thread" &&
    stringParam(route.params, "environmentId") === thread.environmentId &&
    stringParam(route.params, "threadId") === thread.threadId
  );
}

/**
 * The remembered chat, when opening a tab put it on screen. A chat that was on screen and stays
 * is "unchanged": opening its tab again is no choice of that chat, so it keeps what it was.
 */
export function threadReopenedByTab(
  previous: readonly RouteLike[],
  next: readonly RouteLike[],
  selections: WorkspaceSelections,
) {
  const thread = selections.threads;
  if (!thread || !next.some((route) => showsThread(route, thread))) return undefined;
  return previous.some((route) => showsThread(route, thread)) ? "unchanged" : thread;
}

/**
 * Whether the user opened something from the chat: a page or a sheet on its route, or a subagent
 * beside it, which lives in the route's `inspector` param. A chat that is not on screen says no.
 */
export function threadHasPageOpened(routes: readonly RouteLike[], thread: ThreadSelection) {
  const index = routes.findLastIndex((route) => showsThread(route, thread));
  const params = routes[index]?.params as { readonly inspector?: unknown } | undefined;
  return index >= 0 && (index < routes.length - 1 || params?.inspector !== undefined);
}

/** Whether a remembered chat, pull request or issue can still be opened. */
export interface WorkspaceSelectionCheck {
  readonly thread: (selection: ThreadSelection) => boolean;
  readonly pullRequest: (selection: PullRequestSelection) => boolean;
  readonly issue: (selection: IssueSelection) => boolean;
}

function stringParam(params: object | undefined, key: string) {
  const value = (params as Record<string, unknown> | undefined)?.[key];
  return typeof value === "string" ? value : undefined;
}

function pullRequestSelection(
  params: object | undefined,
): Omit<PullRequestSelection, "key"> | undefined {
  const value = params as Record<string, unknown> | undefined;
  if (
    typeof value?.environmentId !== "string" ||
    typeof value.projectId !== "string" ||
    typeof value.repository !== "string" ||
    typeof value.number !== "number"
  ) {
    return undefined;
  }
  return {
    environmentId: value.environmentId,
    projectId: value.projectId,
    repository: value.repository,
    number: value.number,
    ...(typeof value.host === "string" ? { host: value.host } : {}),
  };
}

function samePullRequest(
  left: PullRequestSelection | undefined,
  right: Omit<PullRequestSelection, "key">,
) {
  return (
    left?.environmentId === right.environmentId &&
    left.projectId === right.projectId &&
    left.repository === right.repository &&
    left.number === right.number &&
    left.host === right.host
  );
}

const ISSUE_IDENTITY = ["environmentId", "projectId", "tracker", "scope", "issueKey"] as const;

function issueSelection(params: object | undefined): Omit<IssueSelection, "key"> | undefined {
  const value = params as Record<string, unknown> | undefined;
  if (ISSUE_IDENTITY.some((key) => typeof value?.[key] !== "string")) return undefined;
  const identity = value as Record<(typeof ISSUE_IDENTITY)[number], string>;
  return {
    environmentId: identity.environmentId,
    projectId: identity.projectId,
    tracker: identity.tracker,
    scope: identity.scope,
    issueKey: identity.issueKey,
    ...(typeof value?.host === "string" ? { host: value.host } : {}),
  };
}

function sameIssue(left: IssueSelection | undefined, right: Omit<IssueSelection, "key">) {
  return (
    left !== undefined &&
    ISSUE_IDENTITY.every((key) => left[key] === right[key]) &&
    left.host === right.host
  );
}

/**
 * The page each tab shows in a root route chain: the newest chat, pull request and issue, and
 * the Settings page directly above the Settings route. A tab reopens on its page alone, so only
 * the first page's key is remembered; see `firstWorkspacePage`. Returns `previous` when nothing
 * changed.
 */
export function workspaceSelectionsIn(
  routes: readonly RouteLike[],
  previous: WorkspaceSelections,
  options?: {
    readonly isHomeThread?: (thread: {
      readonly environmentId: string;
      readonly threadId: string;
    }) => boolean;
  },
): WorkspaceSelections {
  let next = previous;
  const first = firstWorkspacePage(routes);
  const keyOf = (route: RouteLike | undefined) => (route === first ? route?.key : undefined);
  const thread = routes.findLast((route) => route.name === "Thread");
  const environmentId = stringParam(thread?.params, "environmentId");
  const threadId = stringParam(thread?.params, "threadId");
  const isHome =
    environmentId !== undefined &&
    threadId !== undefined &&
    options?.isHomeThread?.({ environmentId, threadId }) === true;
  if (
    environmentId &&
    threadId &&
    !isHome &&
    (next.threads?.environmentId !== environmentId ||
      next.threads.threadId !== threadId ||
      next.threads.key !== keyOf(thread) ||
      next.threadsDraft ||
      next.threadsList)
  ) {
    const { threadsDraft: _, threadsList: _list, ...rest } = next;
    next = { ...rest, threads: { environmentId, threadId, key: keyOf(thread) } };
  } else if (
    thread?.key !== undefined &&
    !threadId &&
    (next.threadsDraft?.key !== thread.key ||
      next.threadsDraft.params !== thread.params ||
      next.threadsList)
  ) {
    const pushed = thread !== first;
    const { threadsList: _, ...rest } = next;
    next = { ...rest, threadsDraft: { key: thread.key, params: thread.params, pushed } };
  }
  const pullRequestRoute = routes.findLast((route) => route.name === "PullRequest");
  const pullRequest = pullRequestSelection(pullRequestRoute?.params);
  if (
    pullRequest &&
    (!samePullRequest(next.pullRequests, pullRequest) ||
      next.pullRequests?.key !== keyOf(pullRequestRoute))
  ) {
    next = { ...next, pullRequests: { ...pullRequest, key: keyOf(pullRequestRoute) } };
  }
  const issueRoute = routes.findLast((route) => route.name === "Issue");
  const issue = issueSelection(issueRoute?.params);
  if (issue && (!sameIssue(next.issues, issue) || next.issues?.key !== keyOf(issueRoute))) {
    next = { ...next, issues: { ...issue, key: keyOf(issueRoute) } };
  }
  const list = routes.findIndex((route) => route.name === "Settings");
  const page = list < 0 ? undefined : routes[list + 1];
  if (
    page &&
    REMEMBERED_SETTINGS_PAGES.has(page.name) &&
    (page.name !== next.settings || keyOf(page) !== next.settingsKey)
  ) {
    next = { ...next, settings: page.name, settingsKey: keyOf(page) };
  }
  return next;
}

function identityOf<Selection extends { readonly key?: string }>({
  key: _key,
  ...identity
}: Selection) {
  return identity;
}

let routeKeys = 0;

/** New routes get their key here, so the caller knows which route it is about to show. */
function keyed<Route extends RouteLike>(route: Route): Route & { readonly key: string } {
  if (route.key !== undefined) return route as Route & { readonly key: string };
  routeKeys += 1;
  return { ...route, key: `${route.name}-workspace-${routeKeys}` };
}

// A hidden tab renders the page it would open under this key, so opening it reuses that screen.
function keyedPage<Route extends RouteLike>(route: Route): Route & { readonly key: string } {
  return route.key === undefined
    ? { ...route, key: `${route.name}-workspace-page` }
    : (route as Route & { readonly key: string });
}

function detailRoute(
  state: { readonly routes: readonly RouteLike[] },
  tab: "threads" | "pullRequests" | "issues",
  selections: WorkspaceSelections,
  check: WorkspaceSelectionCheck,
  seedPullRequest?: (identity: Omit<PullRequestSelection, "key">) => object,
  homeThread?: HomeThread,
): RouteLike | undefined {
  if (tab === "threads") {
    const draft = selections.threadsDraft;
    // The draft's unsent state is filed under the key it had, which it can't keep as first page.
    if (draft?.pushed) return { name: "Thread", params: withDraftFlowOf(draft) };
    if (draft) {
      return (
        state.routes.find((route) => route.key === draft.key) ?? {
          key: draft.key,
          name: "Thread",
          params: draft.params as object | undefined,
        }
      );
    }
    const thread = selections.threads;
    // A chat made Home after it was remembered belongs to the Home tab.
    if (!thread || sameChat(thread, homeThread) || !check.thread(thread)) return undefined;
    return (
      state.routes.find((route) => showsThread(route, thread)) ?? {
        key: thread.key,
        name: "Thread",
        params: { environmentId: thread.environmentId, threadId: thread.threadId },
      }
    );
  }
  if (tab === "issues") {
    const issue = selections.issues;
    if (!issue || !check.issue(issue)) return undefined;
    return (
      state.routes.find((route) => {
        const shown = route.name === "Issue" ? issueSelection(route.params) : undefined;
        return shown !== undefined && sameIssue(issue, shown);
      }) ?? { key: issue.key, name: "Issue", params: identityOf(issue) }
    );
  }
  const pullRequest = selections.pullRequests;
  if (!pullRequest || !check.pullRequest(pullRequest)) return undefined;
  return (
    state.routes.find(
      (route) =>
        route.name === "PullRequest" &&
        samePullRequest(pullRequestSelection(route.params), pullRequest),
    ) ?? {
      key: pullRequest.key,
      name: "PullRequest",
      params: seedPullRequest?.(identityOf(pullRequest)) ?? identityOf(pullRequest),
    }
  );
}

function sameChat(thread: HomeThread, other: HomeThread | undefined) {
  return thread.environmentId === other?.environmentId && thread.threadId === other.threadId;
}

/**
 * Whether Threads opens on its last chat without columns: it does when the chat was still open
 * as the user left the tab, not when they had gone back to the list. Pressed in a chat of its
 * own it opens the list, like any selected tab pressed again.
 */
function threadsReturnsToChat(
  state: { readonly routes: readonly RouteLike[] },
  selections: WorkspaceSelections,
  homeThread: HomeThread | undefined,
) {
  const first = firstWorkspacePage(state.routes);
  const inHome = homeThread !== undefined && first !== undefined && showsThread(first, homeThread);
  return !selections.threadsList && (first?.name !== "Thread" || inHome);
}

function homeThreadRoute(
  state: { readonly routes: readonly RouteLike[] },
  homeThread: HomeThread | undefined,
): RouteLike | undefined {
  if (!homeThread) return undefined;
  return (
    state.routes.find((route) => showsThread(route, homeThread)) ?? {
      name: "Thread",
      params: { environmentId: homeThread.environmentId, threadId: homeThread.threadId },
    }
  );
}

/**
 * Root stack for opening a workspace tab. Columns reopen the tab's last page (Settings falls back
 * to its default); without columns, `home` opens the configured Home thread directly, Threads
 * returns to the chat it was left on with `returnsToChat`, and other tabs open on their list.
 * Existing routes keep their keys and `overlays` stay on top.
 */
export function workspaceTabNavigationState<
  State extends { readonly routes: readonly RouteLike[] },
>(
  state: State,
  tab: WorkspaceTab | "settings",
  selections: WorkspaceSelections,
  options: {
    readonly columns: boolean;
    readonly check: WorkspaceSelectionCheck;
    readonly overlays?: readonly RouteLike[];
    readonly seedPullRequest?: (identity: Omit<PullRequestSelection, "key">) => object;
    readonly homeThread?: HomeThread;
    readonly returnsToChat?: boolean;
  },
) {
  const overlays = options.overlays ?? [];
  if (tab === "settings") {
    const page = options.columns ? rememberedSettingsPage(selections) : undefined;
    const settings = settingsNavigationState(
      state,
      page,
      page && state.routes.find((route) => route.name === page)?.params,
      page === selections.settings ? selections.settingsKey : undefined,
    );
    const [home, list, current] = settings.routes;
    const routes = [
      ...[home!, list!].map(keyed),
      ...(current ? [keyedPage(current)] : []),
      ...overlays,
    ];
    return { ...settings, index: routes.length - 1, routes };
  }
  const home = state.routes.find((route) => route.name === "Home") ?? { name: "Home" };
  const page =
    tab === "home"
      ? homeThreadRoute(state, options.homeThread)
      : (options.columns && (tab === "pullRequests" || tab === "issues")) ||
          (tab === "threads" &&
            (options.columns ||
              (options.returnsToChat &&
                threadsReturnsToChat(state, selections, options.homeThread))))
        ? detailRoute(
            state,
            tab,
            selections,
            options.check,
            options.seedPullRequest,
            options.homeThread,
          )
        : undefined;
  const kept = page === firstWorkspacePage(state.routes) || !page || !state.routes.includes(page);
  const detail = kept ? page : { ...page, key: undefined };
  const routes = [keyed(home), ...(detail ? [keyedPage(detail)] : []), ...overlays];
  return { ...state, index: routes.length - 1, routes };
}

/** The page opening `tab` would show beside its list, which the hidden tab renders ahead. */
export function workspaceTabPage(
  state: { readonly routes: readonly RouteLike[] },
  tab: WorkspaceTab | "settings",
  selections: WorkspaceSelections,
  options: {
    readonly columns: boolean;
    readonly check: WorkspaceSelectionCheck;
    readonly seedPullRequest?: (identity: Omit<PullRequestSelection, "key">) => object;
    readonly homeThread?: HomeThread;
    readonly returnsToChat?: boolean;
  },
) {
  const page = workspaceTabNavigationState(state, tab, selections, options).routes.find(
    (route) => route.name !== "Home" && route.name !== "Settings",
  );
  return page?.key === undefined ? undefined : { ...page, key: page.key };
}
