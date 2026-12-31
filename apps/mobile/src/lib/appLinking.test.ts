import * as NodeModule from "node:module";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  finishThreadMessageJump,
  pendingThreadJump,
} from "@t3tools/client-runtime/thread-message-jump";
import type { NavigationState } from "@react-navigation/native";
import {
  buildAppLinkingPrefixes,
  consumeInitialAppURL,
  FILE_PATH_LINK_PARAM,
  findLinkedRoute,
  findStackRoute,
  isShortUniversalLink,
  resolveShortUniversalLink,
  resolveUniversalLinkPrefix,
  restoreDraftLinkState,
  shouldHandleAppLink,
  takeCachedAndroidNotificationPath,
  takeThreadJumpLink,
  updateLinkedRoute,
} from "./appLinking";

describe("shouldHandleAppLink", () => {
  it.each(["t3code://", "customapp://"])("ignores scheme-only URL %s", (url) => {
    expect(shouldHandleAppLink(url, true)).toBe(false);
  });

  it.each([
    "t3code://threads/env-1/thread-1",
    "t3code://threads/env-1/thread-1?message=msg-1",
    "t3code://threads/env-1/thread-1?preview=att-1",
    "t3code://inbox/env-1/dec-42",
    "customapp://inbox/env-1/dec-42",
    "https://app.example.com/inbox/env-1/dec-42",
    "t3code://pair?pairingUrl=x",
  ])("handles path-bearing URL %s", (url) => {
    expect(shouldHandleAppLink(url, true)).toBe(true);
  });

  it.each(["t3code://expo-sharing/anything"])("ignores lifecycle URL %s", (url) => {
    expect(shouldHandleAppLink(url, true)).toBe(false);
  });
});

describe("universal link prefix configuration", () => {
  it("normalizes optional universal link hosts and leaves prefixes unchanged when unset", () => {
    expect(resolveUniversalLinkPrefix(undefined)).toBeNull();
    expect(resolveUniversalLinkPrefix("   ")).toBeNull();
    expect(resolveUniversalLinkPrefix("https://app.example.com")).toBeNull();
    expect(resolveUniversalLinkPrefix("APP.Example.COM")).toBe("https://app.example.com");

    const base = buildAppLinkingPrefixes({
      expoPrefix: "exp://127.0.0.1:8081/--/",
      hostedAppUrl: "https://app.t3.codes",
    });
    expect(base).toEqual([
      "exp://127.0.0.1:8081/--/",
      "t3code://",
      "t3code-dev://",
      "t3code-preview://",
      "https://app.t3.codes",
    ]);

    expect(
      buildAppLinkingPrefixes({
        expoPrefix: "exp://127.0.0.1:8081/--/",
        hostedAppUrl: "https://app.t3.codes",
        universalLinkHost: "links.example.com",
      }),
    ).toEqual([...base, "https://links.example.com"]);

    expect(
      buildAppLinkingPrefixes({
        expoPrefix: "exp://127.0.0.1:8081/--/",
        hostedAppUrl: "https://app.t3.codes",
        universalLinkHost: "app.t3.codes",
      }),
    ).toEqual(base);
  });
});

describe("resolveShortUniversalLink", () => {
  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  it("resolves short universal links to inbox targets on the configured host", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({ target: "/inbox/env-1/item-2" }),
    );

    await expect(
      resolveShortUniversalLink("https://links.example.com/l/a8k2m9p4", {
        universalLinkHost: "LINKS.Example.com",
        fetchImpl,
      }),
    ).resolves.toBe("https://links.example.com/inbox/env-1/item-2");

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [requestUrl, requestInit] = fetchImpl.mock.calls[0]!;
    expect(requestUrl).toBe("https://links.example.com/l/a8k2m9p4?format=json");
    expect(requestInit?.headers).toEqual({ accept: "application/json" });
    expect(requestInit?.signal).toBeInstanceOf(AbortSignal);
  });

  it("resolves short universal links to thread message and preview targets", async () => {
    const messageFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ target: "/threads/env-1/thread-1?message=msg-42" }),
    );
    await expect(
      resolveShortUniversalLink("https://links.example.com/l/msg_1234", {
        universalLinkHost: "links.example.com",
        fetchImpl: messageFetch,
      }),
    ).resolves.toBe("https://links.example.com/threads/env-1/thread-1?message=msg-42");

    const previewFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ target: "/threads/env-1/thread-1?preview=att-99" }),
    );
    await expect(
      resolveShortUniversalLink("https://links.example.com/l/prv-5678", {
        universalLinkHost: "links.example.com",
        fetchImpl: previewFetch,
      }),
    ).resolves.toBe("https://links.example.com/threads/env-1/thread-1?preview=att-99");
  });

  it.each([
    ["non-matching host", "https://other.example.com/l/a8k2m9p4", "links.example.com"],
    ["http scheme", "http://links.example.com/l/a8k2m9p4", "links.example.com"],
    ["non-/l/ path", "https://links.example.com/inbox/env-1/item-2", "links.example.com"],
    ["uppercase /L/ path", "https://links.example.com/L/a8k2m9p4", "links.example.com"],
    ["path traversal", "https://links.example.com/l/../inbox/env-1/item-2", "links.example.com"],
    ["nested traversal", "https://links.example.com/l/a8k2/../m9p4", "links.example.com"],
    ["percent-encoded slash", "https://links.example.com/l/a8k2%2Fm9p4", "links.example.com"],
    ["spaces in code", "https://links.example.com/l/a8k2 m9p4", "links.example.com"],
    ["too short code", "https://links.example.com/l/abc", "links.example.com"],
    ["too long code", `https://links.example.com/l/${"a".repeat(33)}`, "links.example.com"],
    ["extra path segment", "https://links.example.com/l/a8k2m9p4/extra", "links.example.com"],
    ["unset universalLinkHost", "https://links.example.com/l/a8k2m9p4", undefined],
    [
      "invalid universalLinkHost",
      "https://links.example.com/l/a8k2m9p4",
      "https://links.example.com",
    ],
  ])("passes through %s unchanged without fetching", async (_label, url, universalLinkHost) => {
    const fetchImpl = vi.fn<typeof fetch>();

    expect(isShortUniversalLink(url, universalLinkHost)).toBe(false);
    await expect(resolveShortUniversalLink(url, { universalLinkHost, fetchImpl })).resolves.toBe(
      url,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    "https://evil.example",
    "https://evil.example/inbox/env-1/item-2",
    "//evil.example/inbox/env-1/item-2",
    "javascript:alert(1)",
    "javascript://inbox/env-1/item-2",
    "t3code://inbox/env-1/item-2",
    "/settings",
    "/threads/env-1/thread-1?unknown=1",
    "/threads/env-1/thread-1#frag",
    "",
  ])("rejects malicious or unrecognized target %s", async (target) => {
    const url = "https://links.example.com/l/a8k2m9p4";
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ target }));

    await expect(
      resolveShortUniversalLink(url, { universalLinkHost: "links.example.com", fetchImpl }),
    ).resolves.toBe(url);
  });

  it("handles fetch errors, non-2xx responses, invalid JSON, missing target, and timeouts gracefully", async () => {
    const url = "https://links.example.com/l/a8k2m9p4";

    await expect(
      resolveShortUniversalLink(url, {
        universalLinkHost: "links.example.com",
        fetchImpl: vi.fn<typeof fetch>(async () => {
          throw new Error("network down");
        }),
      }),
    ).resolves.toBe(url);

    await expect(
      resolveShortUniversalLink(url, {
        universalLinkHost: "links.example.com",
        fetchImpl: vi.fn<typeof fetch>(async () => jsonResponse({ error: "not found" }, 404)),
      }),
    ).resolves.toBe(url);

    await expect(
      resolveShortUniversalLink(url, {
        universalLinkHost: "links.example.com",
        fetchImpl: vi.fn<typeof fetch>(async () => new Response("not-json", { status: 200 })),
      }),
    ).resolves.toBe(url);

    await expect(
      resolveShortUniversalLink(url, {
        universalLinkHost: "links.example.com",
        fetchImpl: vi.fn<typeof fetch>(async () => jsonResponse({ ok: true })),
      }),
    ).resolves.toBe(url);

    let aborted = false;
    await expect(
      resolveShortUniversalLink(url, {
        universalLinkHost: "links.example.com",
        timeoutMs: 15,
        fetchImpl: vi.fn<typeof fetch>((_input, init) => {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }),
      }),
    ).resolves.toBe(url);
    expect(aborted).toBe(true);
  });
});

describe("consumeInitialAppURL", () => {
  it("clears a handled Android launch URL once consumed so a later reload does not reopen it", async () => {
    let activityUrl: string | null = "t3code://threads/env-1/settled-thread";
    const clearInitialURL = vi.fn();
    const consumeNativeLaunchIntent = vi.fn(async () => {
      if (activityUrl === null) return false;
      activityUrl = null;
      return true;
    });
    const read = () =>
      consumeInitialAppURL({
        getInitialURL: async () => activityUrl,
        clearInitialURL,
        consumeNativeLaunchIntent,
        cloudConfigured: true,
        isAndroid: true,
      });

    await expect(read()).resolves.toBe("t3code://threads/env-1/settled-thread");
    expect(clearInitialURL).toHaveBeenCalledTimes(1);
    expect(consumeNativeLaunchIntent).toHaveBeenCalledTimes(1);

    await expect(read()).resolves.toBeNull();
    expect(clearInitialURL).toHaveBeenCalledTimes(1);
    expect(consumeNativeLaunchIntent).toHaveBeenCalledTimes(1);
  });

  it("does not reopen a handled iOS launch URL after a JS reload", async () => {
    let launchUrl: string | null = "t3code://threads/env-1/launch-thread";
    const read = () =>
      consumeInitialAppURL({
        getInitialURL: async () => launchUrl,
        consumeNativeLaunchIntent: async () => {
          launchUrl = null;
          return true;
        },
        cloudConfigured: true,
        isAndroid: false,
      });

    await expect(read()).resolves.toBe("t3code://threads/env-1/launch-thread");
    await expect(read()).resolves.toBeNull();
  });

  it("drops an iOS launch URL that an earlier JS instance consumed", async () => {
    const url = "t3code://threads/env-1/launch-thread";
    let consumedUrl: string | null = null;
    const read = () =>
      consumeInitialAppURL({
        getInitialURL: async () => url,
        consumeNativeLaunchIntent: (launchUrl) => {
          if (consumedUrl === launchUrl) return false;
          consumedUrl = launchUrl;
          return true;
        },
        cloudConfigured: true,
        isAndroid: false,
      });

    await expect(read()).resolves.toBe(url);
    await expect(read()).resolves.toBeNull();
  });

  it("leaves dev-client and expo-sharing launch URLs untouched", async () => {
    const clearInitialURL = vi.fn();
    const consumeNativeLaunchIntent = vi.fn(async () => true);

    await expect(
      consumeInitialAppURL({
        getInitialURL: async () =>
          "t3code-dev://expo-development-client/?url=http%3A%2F%2F127.0.0.1",
        clearInitialURL,
        consumeNativeLaunchIntent,
        cloudConfigured: true,
        isAndroid: true,
      }),
    ).resolves.toBe("t3code-dev://expo-development-client/?url=http%3A%2F%2F127.0.0.1");

    await expect(
      consumeInitialAppURL({
        getInitialURL: async () => "t3code://expo-sharing/anything",
        clearInitialURL,
        consumeNativeLaunchIntent,
        cloudConfigured: true,
        isAndroid: true,
      }),
    ).resolves.toBe("t3code://expo-sharing/anything");

    expect(clearInitialURL).not.toHaveBeenCalled();
    expect(consumeNativeLaunchIntent).not.toHaveBeenCalled();
  });

  it("still returns a valid cold-start link when cleanup hooks throw", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const clearInitialURL = vi.fn(() => {
      throw new Error("clear failed");
    });
    const consumeNativeLaunchIntent = vi.fn(async () => {
      throw new Error("native consume failed");
    });

    try {
      await expect(
        consumeInitialAppURL({
          getInitialURL: async () => "t3code://threads/env-1/thread-1",
          clearInitialURL,
          consumeNativeLaunchIntent,
          cloudConfigured: true,
          isAndroid: true,
        }),
      ).resolves.toBe("t3code://threads/env-1/thread-1");

      expect(clearInitialURL).toHaveBeenCalledTimes(1);
      expect(consumeNativeLaunchIntent).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    [
      "short universal link",
      "https://links.example.com/l/a8k2m9p4",
      "/inbox/env-1/dec-42",
      "https://links.example.com/inbox/env-1/dec-42",
      1,
    ],
    [
      "direct inbox universal link",
      "https://links.example.com/inbox/env-1/dec-42",
      null,
      "https://links.example.com/inbox/env-1/dec-42",
      0,
    ],
    [
      "direct thread message universal link",
      "https://links.example.com/threads/env-1/thread-1?message=msg-1",
      null,
      "https://links.example.com/threads/env-1/thread-1?message=msg-1",
      0,
    ],
    [
      "direct thread preview universal link",
      "https://links.example.com/threads/env-1/thread-1?preview=att-9",
      null,
      "https://links.example.com/threads/env-1/thread-1?preview=att-9",
      0,
    ],
  ] as const)(
    "consumes an initial iOS %s and resolves it cleanly without Android cleanup",
    async (_label, initialUrl, shortTarget, expectedUrl, expectedFetches) => {
      const clearInitialURL = vi.fn();
      const consumeNativeLaunchIntent = vi.fn(async () => true);
      const fetchImpl = vi.fn<typeof fetch>(
        async () =>
          new Response(JSON.stringify({ target: shortTarget }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      );

      const consumed = await consumeInitialAppURL({
        getInitialURL: async () => initialUrl,
        clearInitialURL,
        consumeNativeLaunchIntent,
        cloudConfigured: false,
        isAndroid: false,
      });
      expect(consumed).toBe(initialUrl);

      const resolved = await resolveShortUniversalLink(consumed!, {
        universalLinkHost: "links.example.com",
        fetchImpl,
      });
      expect(resolved).toBe(expectedUrl);
      expect(shouldHandleAppLink(resolved, false)).toBe(true);
      expect(fetchImpl).toHaveBeenCalledTimes(expectedFetches);
      expect(clearInitialURL).not.toHaveBeenCalled();
      expect(consumeNativeLaunchIntent).toHaveBeenCalledExactlyOnceWith(initialUrl);
    },
  );
});

describe("takeCachedAndroidNotificationPath", () => {
  function cachedLinking(url: string | null) {
    const linking = {
      url,
      getLinkingURL: () => linking.url,
      clearInitialURL: vi.fn(() => {
        linking.url = null;
      }),
    };
    return linking;
  }

  it("opens a notification tap that arrived before navigation was ready, once", () => {
    const linking = cachedLinking("t3code-preview://threads/env-1/thread-1");

    expect(takeCachedAndroidNotificationPath(linking)).toBe("/threads/env-1/thread-1");
    expect(takeCachedAndroidNotificationPath(linking)).toBeUndefined();
    expect(linking.clearInitialURL).toHaveBeenCalledTimes(1);
  });

  it("opens inbox, message, and preview cached Android notification links once", () => {
    const inboxLink = cachedLinking("t3code://inbox/env-1/dec-42");
    expect(takeCachedAndroidNotificationPath(inboxLink)).toBe("/inbox/env-1/dec-42");
    expect(takeCachedAndroidNotificationPath(inboxLink)).toBeUndefined();

    const messageLink = cachedLinking("t3code://threads/env-1/thread-1?message=msg-9");
    expect(takeCachedAndroidNotificationPath(messageLink)).toBe(
      "/threads/env-1/thread-1?message=msg-9",
    );

    const previewLink = cachedLinking("customapp://threads/env-1/thread-1?preview=att-7");
    expect(takeCachedAndroidNotificationPath(previewLink)).toBe(
      "/threads/env-1/thread-1?preview=att-7",
    );
  });

  it("leaves other cached links and a newer cached tap alone", () => {
    const other = cachedLinking("t3code://pair?pairingUrl=x");
    expect(takeCachedAndroidNotificationPath(other)).toBeUndefined();

    const newer = cachedLinking("t3code://threads/env-1/thread-2");
    expect(
      takeCachedAndroidNotificationPath(newer, "t3code://threads/env-1/thread-1"),
    ).toBeUndefined();
    expect(other.clearInitialURL).not.toHaveBeenCalled();
    expect(newer.clearInitialURL).not.toHaveBeenCalled();
  });
});

describe("thread and file deep links", () => {
  const { getStateFromPath } = NodeModule.createRequire(
    NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
  )("@react-navigation/core") as {
    readonly getStateFromPath: typeof import("@react-navigation/native").getStateFromPath;
  };
  it.each(["message", "preview"])(
    "consumes ?%s on each tap without replaying a restored route",
    (kind) => {
      const key = "env-1:thread-1";
      const tap = () =>
        takeThreadJumpLink(
          getStateFromPath(`threads/env-1/thread-1?${kind}=target`, {
            screens: { Thread: "threads/:environmentId/:threadId" },
          }),
        );
      const saved = tap();
      const first = pendingThreadJump(key)!;
      expect(first.target).toEqual(
        kind === "message" ? { kind, messageId: "target" } : { kind, attachmentId: "target" },
      );
      expect(pendingThreadJump(key)).toBe(first);
      expect(finishThreadMessageJump(key, first.key)).toBe(true);
      takeThreadJumpLink(saved);
      expect(pendingThreadJump(key)).toBeNull();

      // A second tap while the thread syncs supersedes the first outstanding scroll.
      tap();
      const waiting = pendingThreadJump(key)!;
      tap();
      const latest = pendingThreadJump(key)!;
      expect(new Set([first.key, waiting.key, latest.key]).size).toBe(3);
      expect(finishThreadMessageJump(key, waiting.key)).toBe(false);
      expect(finishThreadMessageJump(key, latest.key)).toBe(true);
      expect(finishThreadMessageJump(key, latest.key)).toBe(false);
      expect(pendingThreadJump(key)).toBeNull();
    },
  );

  const screens = {
    ThreadFiles: "threads/:environmentId/:threadId/files",
    ThreadFile: `threads/:environmentId/:threadId/files/${FILE_PATH_LINK_PARAM}`,
    NotFound: "*",
  };

  it.each(["packages/expo-development-client.ts"])("opens the file %s", (path) => {
    expect(getStateFromPath(`threads/env-1/thread-1/files/${path}`, { screens })?.routes).toEqual([
      expect.objectContaining({
        name: "ThreadFile",
        params: {
          environmentId: "env-1",
          threadId: "thread-1",
          path: decodeURIComponent(path),
        },
      }),
    ]);
  });

  it("maps /inbox/:environmentId and /inbox/:environmentId/:itemId onto Home aliases", () => {
    const inboxScreens = {
      Home: { path: "", alias: ["inbox/:environmentId/:itemId", "inbox/:environmentId"] },
      Thread: { path: "threads/:environmentId?/:threadId?", alias: ["new/draft"] },
      NotFound: "*",
    };
    expect(getStateFromPath("inbox/env-1/dec-42", { screens: inboxScreens })?.routes).toEqual([
      expect.objectContaining({
        name: "Home",
        params: { environmentId: "env-1", itemId: "dec-42" },
      }),
    ]);
    expect(getStateFromPath("inbox/env-1", { screens: inboxScreens })?.routes).toEqual([
      expect.objectContaining({
        name: "Home",
        params: { environmentId: "env-1" },
      }),
    ]);
    expect(
      getStateFromPath("threads/env-1/thread-1?message=msg-1", { screens: inboxScreens })?.routes,
    ).toEqual([
      expect.objectContaining({
        name: "Thread",
        params: { environmentId: "env-1", threadId: "thread-1", message: "msg-1" },
      }),
    ]);
    expect(
      getStateFromPath("threads/env-1/thread-1?preview=att-9", { screens: inboxScreens })?.routes,
    ).toEqual([
      expect.objectContaining({
        name: "Thread",
        params: { environmentId: "env-1", threadId: "thread-1", preview: "att-9" },
      }),
    ]);
  });
});

describe("cloud-only deep links", () => {
  it.each(["t3code://connect-onboarding"])("ignores %s without cloud config", (url) => {
    expect(shouldHandleAppLink(url, false)).toBe(false);
    expect(shouldHandleAppLink(url, true)).toBe(true);
  });

  it.each(["t3code://settings"])("still handles %s without cloud config", (url) => {
    expect(shouldHandleAppLink(url, false)).toBe(true);
  });
});

describe("draft deep links", () => {
  it("opens the old draft URL on the thread screen with its draft identity", () => {
    const draft = { projectId: "project-1", environmentId: "env-1", draftId: "draft-1" };
    expect(
      restoreDraftLinkState(
        { routes: [{ name: "Home" }, { name: "Thread", params: draft }] },
        "/new/draft?draftId=draft-1",
      ),
    ).toEqual({
      index: 1,
      routes: [{ name: "Home" }, { name: "Thread", params: { draft } }],
    });
  });

  it.each([["environment", "NewTaskEnvironment"]])(
    "restores a draft beneath its %s screen",
    (path, name) => {
      const params = { environmentId: "env-1", projectId: "project-1" };
      const target = { name, params };
      expect(
        restoreDraftLinkState({ routes: [{ name: "Home" }, target] }, `/new/draft/${path}`),
      ).toEqual({
        index: 2,
        routes: [{ name: "Home" }, { name: "Thread", params: { draft: params } }, target],
      });
    },
  );

  it.each(["/new/draft"])("drops the checkout a %s link names", (path) => {
    const project = { environmentId: "env-1", projectId: "project-1" };
    const linked = { ...project, branch: "other", worktreePath: "/elsewhere" };
    const name = path === "/new/draft" ? "Thread" : "NewTaskBranch";
    expect(restoreDraftLinkState({ routes: [{ name, params: linked }] }, path)?.routes[0]).toEqual({
      name: "Thread",
      params: { draft: project },
    });
  });

  it("leaves live-thread and project-selection links unchanged", () => {
    const state = { routes: [{ name: "Thread", params: { threadId: "thread-1" } }] };
    expect(restoreDraftLinkState(state, "/threads/env-1/thread-1")).toBe(state);
    expect(restoreDraftLinkState(state, "/new")).toBe(state);
    expect(restoreDraftLinkState(undefined, "/new/draft")).toBeUndefined();
  });
});

describe("nested link routes", () => {
  const settingsLink = {
    routes: [
      { name: "Home" },
      {
        name: "SettingsSheet",
        state: {
          routes: [
            { name: "Settings" },
            { name: "SettingsEnvironmentNew", params: { pairingUrl: "x", autoConnect: "1" } },
          ],
        },
      },
    ],
  };

  it("rewrites a nested route without touching the rest of the state", () => {
    const next = updateLinkedRoute(settingsLink, ["SettingsEnvironmentNew"], (route) => ({
      ...route,
      params: { pairingUrl: "x" },
    }));
    expect(findLinkedRoute(next, ["SettingsEnvironmentNew"])?.params).toEqual({ pairingUrl: "x" });
    expect(next?.routes[0]).toBe(settingsLink.routes[0]);
    expect(updateLinkedRoute(settingsLink, ["ConnectionsNew"], (route) => route)).toBe(
      settingsLink,
    );
  });
});

describe("findStackRoute", () => {
  const stack = (key: string, routes: NavigationState["routes"]) =>
    ({
      key,
      index: routes.length - 1,
      routeNames: routes.map((route) => route.name),
      routes,
      stale: false,
      type: "stack",
    }) as NavigationState;

  it("finds a nested screen with the navigator that holds it", () => {
    const root = stack("root", [
      { key: "home", name: "Home" },
      {
        key: "settings",
        name: "Settings",
        state: stack("settings-stack", [{ key: "new-task", name: "NewTaskProject" }]),
      },
    ]);
    expect(findStackRoute(root, "NewTaskProject")).toEqual({
      navigatorKey: "settings-stack",
      routeKey: "new-task",
      focused: true,
    });
  });
});
