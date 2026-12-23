import { describe, expect, it, vi } from "vite-plus/test";

import { buildAppLinkingPrefixes, consumeInitialAppURL } from "./appLinking";
import { createInAppLinkHandler, withShortLinks } from "./shortLinksLinking";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createUrlEmitter() {
  const listeners = new Set<(event: { readonly url: string }) => void>();
  const removeSpies: Array<ReturnType<typeof vi.fn>> = [];
  const addUrlEventListener = vi.fn((listener: (event: { readonly url: string }) => void) => {
    listeners.add(listener);
    const remove = vi.fn(() => {
      listeners.delete(listener);
    });
    removeSpies.push(remove);
    return { remove };
  });
  const emit = (url: string) => {
    for (const listener of listeners) {
      listener({ url });
    }
  };
  return { addUrlEventListener, emit, removeSpies, listenerCount: () => listeners.size };
}

describe("withShortLinks", () => {
  describe("getInitialURL (cold launch)", () => {
    it("resolves /l/<code> to /inbox/... after base getInitialURL consumes the raw Android launch URL", async () => {
      const steps: Array<string> = [];
      let rawLaunchUrl: string | null = "https://links.example.com/l/a8k2m9p4";
      const fetchImpl = vi.fn<typeof fetch>(async (input) => {
        steps.push(`fetch:${String(input)}`);
        return jsonResponse({ target: "/inbox/env-1/dec-42" });
      });

      const emitter = createUrlEmitter();
      const linking = withShortLinks(
        {
          getInitialURL: async () =>
            consumeInitialAppURL({
              getInitialURL: async () => rawLaunchUrl,
              clearInitialURL: () => {
                steps.push("clearInitialURL");
                rawLaunchUrl = null;
              },
              consumeNativeLaunchIntent: async () => {
                steps.push("consumeNativeLaunchIntent");
                return true;
              },
              cloudConfigured: true,
              isAndroid: true,
            }),
        },
        {
          universalLinkHost: "links.example.com",
          addUrlEventListener: emitter.addUrlEventListener,
          fetchImpl,
        },
      );

      await expect(linking.getInitialURL()).resolves.toBe(
        "https://links.example.com/inbox/env-1/dec-42",
      );
      expect(steps).toEqual([
        "clearInitialURL",
        "consumeNativeLaunchIntent",
        "fetch:https://links.example.com/l/a8k2m9p4?format=json",
      ]);
      await expect(linking.getInitialURL()).resolves.toBeNull();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("passes non-short /inbox/... links and null through without fetching", async () => {
      const fetchImpl = vi.fn<typeof fetch>();
      const emitter = createUrlEmitter();

      const inboxLinking = withShortLinks(
        { getInitialURL: async () => "https://links.example.com/inbox/env-1/dec-42" },
        {
          universalLinkHost: "links.example.com",
          addUrlEventListener: emitter.addUrlEventListener,
          fetchImpl,
        },
      );
      await expect(inboxLinking.getInitialURL()).resolves.toBe(
        "https://links.example.com/inbox/env-1/dec-42",
      );

      const emptyLinking = withShortLinks(
        { getInitialURL: async () => null },
        {
          universalLinkHost: "links.example.com",
          addUrlEventListener: emitter.addUrlEventListener,
          fetchImpl,
        },
      );
      await expect(emptyLinking.getInitialURL()).resolves.toBeNull();
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });

  describe("subscribe on iOS (no base subscribe)", () => {
    it("supplies a default URL listener, resolves /l/<code> links, passes /inbox/... synchronously, and cleans up", async () => {
      const emitter = createUrlEmitter();
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        jsonResponse({ target: "/inbox/env-1/item-9" }),
      );
      const linking = withShortLinks(
        { config: { initialRouteName: "Home" } },
        {
          universalLinkHost: "links.example.com",
          addUrlEventListener: emitter.addUrlEventListener,
          fetchImpl,
        },
      );

      const received: Array<string> = [];
      const unsubscribe = linking.subscribe((url) => {
        received.push(url);
      });

      expect(emitter.addUrlEventListener).toHaveBeenCalledTimes(1);
      emitter.emit("https://links.example.com/inbox/env-1/item-1");
      expect(received).toEqual(["https://links.example.com/inbox/env-1/item-1"]);
      expect(fetchImpl).not.toHaveBeenCalled();

      emitter.emit("https://links.example.com/l/ab12cd34");
      await vi.waitFor(() => {
        expect(received).toEqual([
          "https://links.example.com/inbox/env-1/item-1",
          "https://links.example.com/inbox/env-1/item-9",
        ]);
      });

      unsubscribe();
      expect(emitter.removeSpies[0]).toHaveBeenCalledTimes(1);
      expect(emitter.listenerCount()).toBe(0);
    });

    it("drops stale short-link resolutions after unsubscribe", async () => {
      const emitter = createUrlEmitter();
      let resolveFetch!: (response: Response) => void;
      const fetchImpl = vi.fn<typeof fetch>(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      );
      const linking = withShortLinks(
        {},
        {
          universalLinkHost: "links.example.com",
          addUrlEventListener: emitter.addUrlEventListener,
          fetchImpl,
        },
      );

      const listener = vi.fn();
      const unsubscribe = linking.subscribe(listener);

      emitter.emit("https://links.example.com/l/stale123");
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      unsubscribe();
      resolveFetch(jsonResponse({ target: "/inbox/env-1/dec-99" }));
      await Promise.resolve();
      await Promise.resolve();

      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe("subscribe on Android (base subscribe provided)", () => {
    it("preserves the base Android subscribe hook and resolves short links delivered through it", async () => {
      const defaultEmitter = createUrlEmitter();
      const androidHooks: Array<string> = [];
      let androidDeliver: ((url: string) => void) | null = null;
      const androidCleanup = vi.fn(() => {
        androidDeliver = null;
      });
      const fetchImpl = vi.fn<typeof fetch>(async () =>
        jsonResponse({ target: "/threads/env-1/thread-7?preview=att-1" }),
      );

      const linking = withShortLinks(
        {
          subscribe(listener: (url: string) => void) {
            androidDeliver = (url: string) => {
              androidHooks.push(url);
              listener(url);
            };
            return androidCleanup;
          },
        },
        {
          universalLinkHost: "links.example.com",
          addUrlEventListener: defaultEmitter.addUrlEventListener,
          fetchImpl,
        },
      );

      const received: Array<string> = [];
      const unsubscribe = linking.subscribe((url) => {
        received.push(url);
      });

      expect(defaultEmitter.addUrlEventListener).not.toHaveBeenCalled();
      expect(androidDeliver).not.toBeNull();

      androidDeliver!("t3code://inbox/env-1/dec-3");
      expect(androidHooks).toEqual(["t3code://inbox/env-1/dec-3"]);
      expect(received).toEqual(["t3code://inbox/env-1/dec-3"]);

      androidDeliver!("https://links.example.com/l/andr1234");
      await vi.waitFor(() => {
        expect(received).toEqual([
          "t3code://inbox/env-1/dec-3",
          "https://links.example.com/threads/env-1/thread-7?preview=att-1",
        ]);
      });

      unsubscribe();
      expect(androidCleanup).toHaveBeenCalledTimes(1);
    });
  });

  describe("timeout and error fallback", () => {
    it("falls back to the original short URL on timeout and network failure", async () => {
      const emitter = createUrlEmitter();
      const shortUrl = "https://links.example.com/l/slow1234";

      vi.useFakeTimers();
      try {
        let aborted = false;
        const hangingFetch = vi.fn<typeof fetch>(
          (_input, init) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => {
                aborted = true;
                reject(new DOMException("Aborted", "AbortError"));
              });
            }),
        );

        const timeoutLinking = withShortLinks(
          { getInitialURL: async () => shortUrl },
          {
            universalLinkHost: "links.example.com",
            addUrlEventListener: emitter.addUrlEventListener,
            fetchImpl: hangingFetch,
            timeoutMs: 50,
          },
        );

        const initialPromise = timeoutLinking.getInitialURL();
        await vi.advanceTimersByTimeAsync(50);
        await expect(initialPromise).resolves.toBe(shortUrl);
        expect(aborted).toBe(true);
      } finally {
        vi.useRealTimers();
      }

      const failingFetch = vi.fn<typeof fetch>(async () => {
        throw new Error("offline");
      });
      const liveLinking = withShortLinks(
        {},
        {
          universalLinkHost: "links.example.com",
          addUrlEventListener: emitter.addUrlEventListener,
          fetchImpl: failingFetch,
        },
      );
      const received: Array<string> = [];
      const unsubscribe = liveLinking.subscribe((url) => {
        received.push(url);
      });
      emitter.emit(shortUrl);
      await vi.waitFor(() => {
        expect(received).toEqual([shortUrl]);
      });
      unsubscribe();
    });
  });
});

describe("createInAppLinkHandler", () => {
  const defaultPrefixes = buildAppLinkingPrefixes({
    expoPrefix: "exp://127.0.0.1:8081/--/",
    hostedAppUrl: "https://app.t3.codes",
    universalLinkHost: "links.example.com",
  });

  it("handles configured Universal Links, hosted app links, custom schemes, and resolved short links", async () => {
    const dispatched: Array<unknown> = [];
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      jsonResponse({ target: "/threads/env-1/th-9?preview=att-2" }),
    );
    const handler = createInAppLinkHandler({
      prefixes: defaultPrefixes,
      universalLinkHost: "links.example.com",
      isReady: () => true,
      getStateFromPath: (path) => ({ routes: [{ name: "Routed", params: { path } }] }),
      getActionFromState: (state) => ({ type: "NAVIGATE", payload: state.routes[0]?.params }),
      dispatch: (action) => dispatched.push(action),
      fetchImpl,
    });

    await expect(handler("https://links.example.com/inbox/env-1/item-1")).resolves.toBe(true);
    await expect(handler("https://links.example.com/inbox/env-1")).resolves.toBe(true);
    await expect(handler("https://links.example.com/threads/env-1/th-1?message=m-1")).resolves.toBe(
      true,
    );
    await expect(
      handler("https://links.example.com/threads/env-1/th-1?preview=att-1"),
    ).resolves.toBe(true);
    await expect(handler("https://links.example.com/threads/env-1/th-1?view=inbox")).resolves.toBe(
      true,
    );
    await expect(handler("https://app.t3.codes/inbox/env-1/item-2")).resolves.toBe(true);
    await expect(handler("t3code://inbox/env-1/item-3")).resolves.toBe(true);
    await expect(handler("https://links.example.com/l/abc12345")).resolves.toBe(true);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(dispatched).toEqual([
      { type: "NAVIGATE", payload: { path: "/inbox/env-1/item-1" } },
      { type: "NAVIGATE", payload: { path: "/inbox/env-1" } },
      { type: "NAVIGATE", payload: { path: "/threads/env-1/th-1?message=m-1" } },
      { type: "NAVIGATE", payload: { path: "/threads/env-1/th-1?preview=att-1" } },
      { type: "NAVIGATE", payload: { path: "/threads/env-1/th-1?view=inbox" } },
      { type: "NAVIGATE", payload: { path: "/inbox/env-1/item-2" } },
      { type: "NAVIGATE", payload: { path: "/inbox/env-1/item-3" } },
      { type: "NAVIGATE", payload: { path: "/threads/env-1/th-9?preview=att-2" } },
    ]);
  });

  it("rejects unrelated hosts, prefix-spoofed hosts, non-route paths, NotFound states, unresolved short links, and unready navigation", async () => {
    const dispatch = vi.fn();
    const getStateFromPath = vi.fn((path: string) =>
      path.includes("missing")
        ? { routes: [{ name: "NotFound" }] }
        : { routes: [{ name: "Home", params: { path } }] },
    );
    const fetchImpl = vi.fn<typeof fetch>(async () => jsonResponse({ error: "missing" }, 404));

    let ready = true;
    const handler = createInAppLinkHandler({
      prefixes: defaultPrefixes,
      universalLinkHost: "links.example.com",
      isReady: () => ready,
      getStateFromPath,
      getActionFromState: (state) => ({ type: "NAVIGATE", payload: state.routes[0]?.params }),
      dispatch,
      fetchImpl,
    });

    await expect(handler("https://example.com/inbox/env-1/item-1")).resolves.toBe(false);
    await expect(handler("https://links.example.com.evil.com/inbox/env-1/item-1")).resolves.toBe(
      false,
    );
    await expect(handler("http://links.example.com/inbox/env-1/item-1")).resolves.toBe(false);
    await expect(handler("https://links.example.com/about")).resolves.toBe(false);
    await expect(handler("https://links.example.com/terms")).resolves.toBe(false);
    await expect(handler("https://links.example.com/l/badcode1")).resolves.toBe(false);
    await expect(handler("otherapp://inbox/env-1/item-1")).resolves.toBe(false);
    await expect(handler("https://links.example.com/inbox/env-1/missing")).resolves.toBe(false);

    ready = false;
    await expect(handler("https://links.example.com/inbox/env-1/item-1")).resolves.toBe(false);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(dispatch).not.toHaveBeenCalled();
  });
});
