import * as NodeModule from "node:module";
import type {
  NavigationAction,
  ParamListBase,
  StackNavigationState,
} from "@react-navigation/native";
import { describe, expect, it } from "vite-plus/test";
import {
  workspaceSelectionsIn,
  workspaceTabNavigationState,
  workspaceTabPage,
} from "./workspace-tab-navigation";
import type { WorkspaceSelections } from "../../../persistence/mobile-preferences";
import { settingsNavigationState, settingsOpenIn } from "../../settings/settings-navigation";
import { NAVIGATION_TAB_ORDER } from "./navigation-tab-order";
import {
  selectWorkspaceDetail,
  workspaceDetailRouter,
  type WorkspaceDetail,
} from "./workspace-detail-selection";
import {
  workspaceRootThread,
  workspaceTabForRoutes,
  workspaceTabOf,
  workspaceUsesColumns,
  type WorkspaceTab,
} from "./workspace-tabs-state";

const SETTINGS_PAGES = ["SettingsAppearance", "SettingsEnvironments", "SettingsVoice"] as const;

const home = { key: "home", name: "Home" };
const thread = {
  key: "thread",
  name: "Thread",
  params: { environmentId: "env", threadId: "thread-a" },
};
const pullRequest = {
  key: "pr",
  name: "PullRequest",
  params: { environmentId: "env", projectId: "project", repository: "o/r", number: 7 },
};
const issue = {
  key: "issue",
  name: "Issue",
  params: {
    environmentId: "env",
    projectId: "project",
    tracker: "github",
    scope: "o/r",
    issueKey: "12",
  },
};
const settings = { key: "settings", name: "Settings" };
const available = { thread: () => true, pullRequest: () => true, issue: () => true };
const names = (state: { routes: readonly { name: string }[] }) =>
  state.routes.map((route) => route.name);

describe("workspace tab selections", () => {
  it("remembers the chat, pull request and Settings page each tab showed", () => {
    const afterThread = workspaceSelectionsIn([home, thread], {});
    const afterPullRequest = workspaceSelectionsIn([home, pullRequest], afterThread);
    expect(afterPullRequest).toMatchObject({
      threads: thread.params,
      pullRequests: pullRequest.params,
    });
    const afterSettings = workspaceSelectionsIn(
      [home, settings, { key: "appearance", name: "SettingsAppearance" }],
      afterPullRequest,
    );
    expect(afterSettings.settings).toBe("SettingsAppearance");
    expect(workspaceSelectionsIn([home, thread], afterSettings)).toBe(afterSettings);
  });
});

describe("opening a workspace tab", () => {
  const columns = { columns: true, check: available };

  it("opens the remembered page beside the list with columns, and the list without", () => {
    const state = { routes: [home, thread] };
    const selections = workspaceSelectionsIn([home, issue], {
      threads: thread.params,
      pullRequests: pullRequest.params,
    });
    expect(names(workspaceTabNavigationState(state, "pullRequests", selections, columns))).toEqual([
      "Home",
      "PullRequest",
    ]);
    expect(
      names(
        workspaceTabNavigationState(state, "pullRequests", selections, {
          columns: false,
          check: available,
        }),
      ),
    ).toEqual(["Home"]);
    expect(workspaceTabNavigationState(state, "issues", selections, columns).routes).toEqual([
      home,
      issue,
    ]);
    expect(names(workspaceTabNavigationState(state, "settings", {}, columns))).toEqual([
      "Home",
      "Settings",
      "SettingsEnvironments",
    ]);
    expect(
      names(
        workspaceTabNavigationState(state, "settings", { settings: "SettingsMicrophone" }, columns),
      ),
    ).toEqual(["Home", "Settings", "SettingsVoice"]);
    // A hidden tab renders its page under the key that opening the tab later uses.
    for (const tab of ["pullRequests", "issues", "settings"] as const) {
      expect(workspaceTabNavigationState(state, tab, selections, columns).routes.at(-1)?.key).toBe(
        workspaceTabPage(state, tab, selections, columns)?.key,
      );
    }
  });

  it("reopens a tab's page under the key it had, so its kept screen is reused", () => {
    const columnsAvailable = { columns: true, check: available };
    let selections = workspaceSelectionsIn([home, thread], {});
    const away = workspaceTabNavigationState(
      { routes: [home, thread] },
      "pullRequests",
      selections,
      {
        columns: false,
        check: available,
      },
    );
    selections = workspaceSelectionsIn(away.routes, selections);
    const back = workspaceTabNavigationState(away, "threads", selections, columnsAvailable);
    expect(back.routes.at(-1)).toMatchObject({ key: "thread", params: thread.params });
  });

  it("reopens a draft the tab showed after its last chat, until another chat opens", () => {
    const columns = { columns: true, check: available };
    const draft = { key: "draft", name: "Thread", params: { draft: { requestId: "r" } } };
    const withDraft = workspaceSelectionsIn(
      [home, draft],
      workspaceSelectionsIn([home, thread], {}),
    );
    const back = workspaceTabNavigationState(
      { routes: [home, settings] },
      "threads",
      withDraft,
      columns,
    );
    expect(back.routes.at(-1)).toEqual(draft);
    const afterChat = workspaceSelectionsIn([home, thread], withDraft);
    const again = workspaceTabNavigationState(
      { routes: [home, settings] },
      "threads",
      afterChat,
      columns,
    );
    expect(again.routes.at(-1)).toMatchObject({ key: "thread", params: thread.params });
  });

  it("falls back to the list for a chat that no longer exists, or an unknown Settings page", () => {
    const missing = { thread: () => false, pullRequest: () => true, issue: () => false };
    expect(
      names(
        workspaceTabNavigationState(
          { routes: [home] },
          "threads",
          { threads: thread.params },
          {
            columns: true,
            check: missing,
          },
        ),
      ),
    ).toEqual(["Home"]);
    expect(
      names(
        workspaceTabNavigationState(
          { routes: [home] },
          "issues",
          { issues: issue.params },
          {
            columns: true,
            check: missing,
          },
        ),
      ),
    ).toEqual(["Home"]);
    expect(
      names(
        workspaceTabNavigationState(
          { routes: [home] },
          "settings",
          { settings: "SettingsGone" },
          columns,
        ),
      ),
    ).toEqual(["Home", "Settings", "SettingsEnvironments"]);
  });

  it("jumps straight to the configured Home thread even without columns, and falls back to Home when unloaded", () => {
    const homeThread = { environmentId: "env", threadId: "thread-home" };
    const opened = workspaceTabNavigationState(
      { routes: [home, pullRequest] },
      "home",
      {},
      { columns: false, check: available, homeThread },
    );
    expect(names(opened)).toEqual(["Home", "Thread"]);
    expect(opened.routes.at(-1)).toMatchObject({ name: "Thread", params: homeThread });
    expect(
      workspaceTabPage(
        { routes: [home, pullRequest] },
        "home",
        {},
        { columns: false, check: available, homeThread },
      ),
    ).toEqual(opened.routes.at(-1));

    const unloaded = workspaceTabNavigationState(
      { routes: [home, pullRequest] },
      "home",
      {},
      { columns: false, check: available },
    );
    expect(names(unloaded)).toEqual(["Home"]);

    const withHomeVisited = workspaceSelectionsIn(
      [home, { key: "home-thread", name: "Thread", params: homeThread }],
      { threads: thread.params },
      { isHomeThread: (candidate) => candidate.threadId === homeThread.threadId },
    );
    expect(withHomeVisited.threads).toEqual(thread.params);
  });
});

describe("opening a tab over stacked chats", () => {
  const homeThread = { environmentId: "env", threadId: "mcp:home" };
  const homeChat = { key: "home-chat", name: "Thread", params: homeThread };
  const open = (routes: (typeof thread)[]) =>
    workspaceTabNavigationState(
      { routes: [home, ...routes] },
      "home",
      {},
      {
        columns: false,
        check: available,
        homeThread,
      },
    ).routes.at(-1);

  // regression: UIKit popped the kept page and left the dropped one on screen
  it("keeps the Home chat's page only when no dropped page is under it", () => {
    expect(open([homeChat, thread])).toEqual(homeChat);
    const reopened = open([thread, homeChat]);
    expect(reopened).toMatchObject({ name: "Thread", params: homeThread });
    expect([thread.key, homeChat.key]).not.toContain(reopened?.key);
  });
});

const { StackActions, StackRouter } = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
)("@react-navigation/routers") as typeof import("@react-navigation/native");

/**
 * The app's tabs as iOS holds them: each keeps the pages it showed when the user left it, and
 * UIKit can only pop pages from the top. `open`, `push`, `back` and `tab` return the pages the
 * tab on screen had and has, so a kept page over a dropped one shows.
 */
function nativeTabs(columns: boolean) {
  type State = StackNavigationState<ParamListBase>;
  const homeThread = { environmentId: "env", threadId: "mcp:home" };
  const isHomeThread = (candidate: { readonly threadId: string }) =>
    candidate.threadId === homeThread.threadId;
  const base = StackRouter({});
  const router = { ...base, ...workspaceDetailRouter(base) };
  const options = {
    routeNames: ["Home", "Thread", "PullRequest", "Issue", "Settings", ...SETTINGS_PAGES],
    routeParamList: {},
    routeGetIdList: {},
  };
  let state: State = base.getInitialState(options);
  let selections: WorkspaceSelections = {};
  let tapped: WorkspaceTab = "threads";
  const stacks = new Map<string, readonly string[]>();
  const gone = new Set<string>();
  const act = (action: object) => {
    const next = router.getStateForAction(state, action as never, options);
    if (!next) return undefined;
    state = base.getRehydratedState(next as State, options);
    selections = workspaceSelectionsIn(state.routes, selections, { isHomeThread });
    const root = workspaceRootThread(state.routes);
    const slot = settingsOpenIn(state.routes)
      ? "settings"
      : workspaceTabForRoutes(tapped, root !== null && isHomeThread(root), NAVIGATION_TAB_ORDER);
    const had = stacks.get(slot) ?? [];
    const has = state.routes
      .filter((route) => route.name !== "Home" && route.name !== "Settings")
      .map((route) => route.key);
    stacks.set(slot, has);
    // What the tabs provider records when the Threads tab shows its list.
    if (slot === "threads" && state.index === 0) selections = { ...selections, threadsList: true };
    return { slot, had, has };
  };
  const reset = (payload: object) => act({ type: "RESET", payload: { ...payload, stale: false } });
  return {
    shown: () => state.routes.at(-1)!,
    depth: () => state.index,
    open(detail: WorkspaceDetail) {
      tapped = workspaceTabOf(detail.name);
      return act(selectWorkspaceDetail(detail));
    },
    link: (detail: WorkspaceDetail) => act(selectWorkspaceDetail(detail)),
    push: (name: string, params?: object) => act(StackActions.push(name, params)),
    back: () => act(StackActions.pop()),
    settings: (page: (typeof SETTINGS_PAGES)[number]) =>
      reset(settingsNavigationState(state, page)),
    tab(tab: WorkspaceTab | "settings") {
      if (tab !== "settings") tapped = tab;
      return reset(
        workspaceTabNavigationState(state, tab, selections, {
          columns: columns && workspaceUsesColumns(tab === "settings" ? "threads" : tab),
          check: { ...available, thread: ({ threadId }) => !gone.has(threadId) },
          homeThread,
          returnsToChat: true,
        }),
      );
    },
    remove: (threadId: string) => void gone.add(threadId),
  };
}
type NativeStep = ReturnType<ReturnType<typeof nativeTabs>["back"]>;

/** Whether UIKit can get from the pages a tab had to those it has: pop some, then push some. */
function popsFromTheTop(step: NativeStep) {
  if (!step) return true;
  const kept = step.has.filter((key) => step.had.includes(key));
  return kept.every((key, index) => step.had[index] === key && step.has[index] === key);
}

describe("Threads on a folded Duo or phone", () => {
  const chatA = { environmentId: "env", threadId: "thread-a" };
  const chatB = { environmentId: "env", threadId: "thread-b" };
  const list = { name: "Home" };

  it("hops between the Home chat and the chat Threads was left on, on the same screen", () => {
    const app = nativeTabs(false);
    app.open({ name: "Thread", params: chatA });
    const { key } = app.shown();
    for (const away of ["home", "home", "inbox", "pullRequests", "settings"] as const) {
      app.tab(away);
      app.tab("threads");
      expect(app.shown()).toMatchObject({ key, name: "Thread", params: chatA });
    }
  });

  it("opens the list when pressed in a chat, and stays on it until another chat opens", () => {
    const app = nativeTabs(false);
    app.open({ name: "Thread", params: chatA });
    app.tab("home");
    app.tab("threads");
    app.tab("threads");
    expect(app.shown()).toMatchObject(list);
    app.tab("home");
    app.tab("threads");
    expect(app.shown()).toMatchObject(list);
    app.open({ name: "Thread", params: chatB });
    app.tab("home");
    app.tab("threads");
    expect(app.shown()).toMatchObject({ params: chatB });
  });

  // regression: upstream's first version threw people who had gone Back to the list into the chat
  it("returns to the list after Back, from the chat or from the Home chat", () => {
    const app = nativeTabs(false);
    app.open({ name: "Thread", params: chatA });
    app.back();
    app.tab("inbox");
    app.tab("threads");
    expect(app.shown()).toMatchObject(list);
    app.open({ name: "Thread", params: chatA });
    app.tab("home");
    app.back();
    expect(app.shown()).toMatchObject(list);
    app.tab("home");
    app.tab("threads");
    expect(app.shown()).toMatchObject(list);
  });

  it("opens the list without a chat to return to", () => {
    const app = nativeTabs(false);
    app.tab("home");
    app.tab("threads");
    expect(app.shown()).toMatchObject(list);
    app.open({ name: "Thread", params: chatA });
    app.tab("home");
    app.remove(chatA.threadId);
    app.tab("threads");
    expect(app.shown()).toMatchObject(list);
  });

  it("does not return to a chat that has since become the Home chat", () => {
    const opened = workspaceTabNavigationState(
      { routes: [home, thread] },
      "threads",
      workspaceSelectionsIn([home, thread], {}),
      { columns: false, check: available, homeThread: thread.params, returnsToChat: true },
    );
    expect(names(opened)).toEqual(["Home"]);
  });
});

describe("native stacks across tabs", () => {
  const chatA = { environmentId: "env", threadId: "thread-a" };
  const chatB = { environmentId: "env", threadId: "thread-b" };

  // regression: crashed unfolded, or left the dropped page on screen in release builds
  it.each([
    ["chat", "Thread", chatB, "pullRequests", "threads"],
    ["pull request", "PullRequest", pullRequest.params, "threads", "pullRequests"],
    ["issue", "Issue", issue.params, "threads", "issues"],
  ] as const)(
    "reopens a %s that was over a chat on a page of its own",
    (_, name, params, away, tab) => {
      const app = nativeTabs(true);
      app.open({ name: "Thread", params: chatA });
      // The tab that shows the page again is the one that still holds it over the chat.
      app.tab(tab);
      app.link({ name: "Thread", params: chatA });
      app.push(name, params);
      const over = app.shown();
      app.tab(away);
      const reopened = app.tab(tab);
      expect(app.shown()).toMatchObject({ name, params });
      expect(app.shown().key).not.toBe(over.key);
      expect(popsFromTheTop(reopened)).toBe(true);
    },
  );

  it.each([
    ["with columns", true],
    ["folded", false],
  ])("only ever pops pages from the top of a tab, %s", (_, columns) => {
    const details: readonly WorkspaceDetail[] = [
      { name: "Thread", params: chatA },
      { name: "Thread", params: chatB },
      { name: "Thread", params: { environmentId: "env", threadId: "mcp:home" } },
      { name: "Thread", params: { draft: { requestId: "draft" } } },
      { name: "PullRequest", params: { ...pullRequest.params, host: "github.com" } },
      { name: "Issue", params: { ...issue.params, host: "github.com" } } as WorkspaceDetail,
    ];
    const broken: string[] = [];
    for (let seed = 1; seed <= 400; seed++) {
      let random = seed;
      const pick = <T>(items: readonly T[]) => {
        random = (random * 1103515245 + 12345) % 2147483648;
        return items[Math.floor((random / 2147483648) * items.length)]!;
      };
      const app = nativeTabs(columns);
      const steps: string[] = [];
      for (let count = 0; count < 25; count++) {
        const step = pick(["open", "link", "push", "push", "back", "tab", "tab", "settings"]);
        const detail = pick(details);
        const tab = pick([...NAVIGATION_TAB_ORDER, "settings"] as const);
        const page = pick(SETTINGS_PAGES);
        if (step === "back" && app.depth() === 0) continue;
        const inSettings = app.shown().name.startsWith("Settings");
        steps.push(`${step} ${{ tab, settings: page }[step] ?? JSON.stringify(detail.params)}`);
        const result =
          step === "tab"
            ? app.tab(tab)
            : step === "settings"
              ? app.settings(page)
              : step === "back"
                ? app.back()
                : step === "push"
                  ? inSettings
                    ? app.push(page)
                    : app.push(detail.name, detail.params)
                  : app[step as "open" | "link"](detail);
        if (popsFromTheTop(result)) continue;
        broken.push(`${steps.slice(-6).join(" > ")}: ${JSON.stringify(result)}`);
        break;
      }
    }
    expect(broken).toEqual([]);
  });
});

describe("Home or Chats by the routes", () => {
  const homeChat = { environmentId: "env", threadId: "mcp:home" };
  const openHomeChat = StackActions.push("Thread", homeChat);
  const openOtherChat = StackActions.push("Thread", thread.params);
  const back = StackActions.pop();

  /** The tab and page after each step, starting on the list with `selected` tapped last. */
  function walk(selected: WorkspaceTab, actions: readonly NavigationAction[]) {
    let state: StackNavigationState<ParamListBase> = {
      key: "root",
      type: "stack",
      stale: false,
      index: 0,
      routeNames: ["Home", "Thread"],
      routes: [home],
      preloadedRoutes: [],
    };
    return actions.map((action) => {
      const next = StackRouter({}).getStateForAction(state, action as typeof back, {
        routeNames: state.routeNames,
        routeParamList: {},
        routeGetIdList: {},
      });
      if (next?.stale !== false) throw new Error("Expected a rehydrated router state");
      state = next;
      const page = state.routes[state.index]!.params as typeof homeChat | undefined;
      const homeOpen = workspaceRootThread(state.routes)?.threadId === homeChat.threadId;
      const tab = workspaceTabForRoutes(selected, homeOpen, ["home", "inbox", "threads"]);
      return `${tab}: ${page?.threadId ?? "list"}`;
    });
  }

  // regression: Back from the Home chat kept Home lit and showed the chat again
  it("goes from the Home chat to the list and its tab in one step", () => {
    expect(walk("home", [openHomeChat, back])).toEqual(["home: mcp:home", "threads: list"]);
    expect(walk("threads", [openHomeChat, back])).toEqual(["home: mcp:home", "threads: list"]);
  });

  it("stays in the tab a chat was opened from while other chats open over it", () => {
    expect(walk("home", [openHomeChat, openOtherChat, openHomeChat, back, back, back])).toEqual([
      "home: mcp:home",
      "home: thread-a",
      "home: mcp:home",
      "home: thread-a",
      "home: mcp:home",
      "threads: list",
    ]);
    expect(walk("threads", [openOtherChat, openHomeChat, back])).toEqual([
      "threads: thread-a",
      "threads: mcp:home",
      "threads: thread-a",
    ]);
  });
});
