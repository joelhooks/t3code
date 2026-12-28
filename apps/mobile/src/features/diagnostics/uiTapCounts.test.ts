import { createPowerSession, createTelemetryUploads } from "@t3tools/client-runtime/cartridges";
import { expect, it, vi } from "vite-plus/test";
import {
  inboxAnswered,
  openingInboxChat,
  inboxVisible,
  setUiScreen,
  setUiSession,
  tap,
  tapTab,
} from "./uiTapCounts";
import { recordNavigationTransition, trackBackButtonTap } from "./uxNavigationTelemetry";

it("ignores navigation to a different chat and matches a fallback draft by request", () => {
  const session = createPowerSession({
    device: "ios-phone",
    build: "1",
    saved: null,
    now: () => 0,
    save: () => {},
    send: () => {},
  });
  setUiSession(session);
  try {
    const open = (params: object) =>
      recordNavigationTransition({
        key: "root",
        type: "stack",
        stale: false,
        index: 0,
        routeNames: ["Thread"],
        routes: [{ key: "thread", name: "Thread", params }],
      });
    openingInboxChat("first", { environmentId: "a", threadId: "one" });
    open({ environmentId: "b", threadId: "one" });
    inboxVisible();
    inboxAnswered("first");
    expect(session.read().ui?.inbox).toEqual({ answered: 1, bounced: 0 });
    const draft = { requestId: "request" };
    openingInboxChat("second", { draft, prompt: "private" });
    open({ draft });
    inboxVisible();
    inboxAnswered("second");
    expect(session.read().ui?.inbox).toEqual({ answered: 2, bounced: 1 });
  } finally {
    setUiSession(undefined);
  }
});

it("sends the same single hourly request with repeated tab taps, a fold and an Inbox trip", async () => {
  vi.useFakeTimers();
  const run = async (withUi: boolean) => {
    const posts: string[] = [];
    const uploads = createTelemetryUploads({
      url: "https://example.invalid/telemetry",
      store: { load: async () => null, save: async () => {} },
      fetch: async (_url, init) => {
        posts.push(String(init?.body));
        return new Response(null, { status: 200 });
      },
    });
    vi.setSystemTime(0);
    if (withUi) setUiScreen("duo-folded");
    const session = createPowerSession({
      device: "ios-phone",
      build: "1",
      saved: null,
      now: Date.now,
      save: () => {},
      send: (summary) => uploads.add("power", summary),
    });
    if (withUi) setUiSession(session);
    try {
      session.returned();
      if (withUi) {
        tapTab("inbox", "user");
        tapTab("inbox", "user");
        tapTab("threads", "programmaticJs");
        tapTab("threads", "programmaticNative");
        tapTab("threads", "implicit");
        tap("card.ask");
        const params = { environmentId: "private environment", threadId: "private thread" };
        openingInboxChat("private", params);
        recordNavigationTransition({
          key: "root",
          type: "stack",
          stale: false,
          index: 0,
          routeNames: ["Thread"],
          routes: [{ key: "thread", name: "Thread", params }],
        });
        vi.setSystemTime(1200);
        setUiScreen("duo-unfolded");
        trackBackButtonTap("Thread", "gesture", () => {});
        trackBackButtonTap("Thread", "header", () => {});
        tap("top.search");
        inboxVisible();
        tap("card.confirm");
        inboxAnswered("private");
      }
      vi.setSystemTime(3_600_000);
      session.left();
      await uploads.leaving();
      expect(posts).toEqual([]);
      vi.setSystemTime(4_500_000);
      await uploads.leaving();
      expect(posts).toHaveLength(1);
      expect(posts[0]).not.toContain("private");
      return JSON.parse(posts[0]!);
    } finally {
      setUiSession(undefined);
      uploads.stop();
    }
  };
  try {
    const plain = await run(false);
    expect(plain.events[0]).not.toHaveProperty("ui");
    const counted = await run(true);
    expect(counted).toEqual({
      ...plain,
      kind: "power",
      events: [
        {
          ...plain.events[0],
          ui: {
            screens: {
              "duo-folded": { seconds: 1, taps: { "tabs.inbox": 2, "card.ask": 1 } },
              "duo-unfolded": { seconds: 3599, taps: { "top.search": 1, "card.confirm": 1 } },
            },
            inbox: { answered: 1, bounced: 1 },
          },
        },
      ],
    });
  } finally {
    vi.useRealTimers();
  }
});
