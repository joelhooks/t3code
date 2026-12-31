import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  createThreadJumpHistoryAtom,
  EMPTY_ENVIRONMENT_THREAD_STATE,
  ThreadSyncError,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import {
  finishThreadMessageJump,
  pendingThreadJump,
  requestThreadDeepLinkJump,
  requestThreadMessageJump,
} from "@t3tools/client-runtime/thread-message-jump";
import {
  buildThreadFeed,
  threadFeedEntryMatchesSource,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
  v2MessageRow,
  v2Projection,
  v2ThreadId,
} from "../../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";
import {
  useThreadDeepLinkJump,
  useThreadJumpLanding,
  useThreadJumpTarget,
} from "./useThreadDeepLinkJump";

const threadKey = `env:${v2ThreadId}`;
const messageId = MessageId.make("chart");
const live: EnvironmentThreadState = {
  ...EMPTY_ENVIRONMENT_THREAD_STATE,
  status: "live",
  data: Option.some(v2Projection),
};
const cached: EnvironmentThreadState = { ...live, status: "cached" };
const syncError = { ...cached, error: Option.some(new ThreadSyncError()) };
const loadFailed = "Couldn't load this part of the chat. Tap the link again.";
const missing = "This is no longer in the chat.";
const partial = {
  ...live,
  history: { ...live.history, hasMoreHistory: true, historyCursor: "older" },
};

function withTarget(kind: "message" | "preview") {
  const row = v2MessageRow("chart", 0);
  if (row.item.type !== "user_message") throw new Error("Expected a user message");
  const item =
    kind === "message"
      ? row.item
      : {
          ...row.item,
          type: "dynamic_tool" as const,
          toolName: "html_render",
          input: {},
          output: { htmlRender: { attachmentId: "chart", title: "Chart", height: 240 } },
        };
  const data = Option.some({ ...v2Projection, visibleTurnItems: [{ ...row, item }] });
  return { ...live, data };
}

function setup(
  initial: EnvironmentThreadState,
  pages: ReadonlyArray<EnvironmentThreadState | Promise<EnvironmentThreadState> | null> = [],
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const registry = AtomRegistry.make();
  const root = createRoot(document.createElement("div"));
  const state = Atom.make(initial).pipe(Atom.keepAlive);
  let loads = 0;
  const history = createThreadJumpHistoryAtom(() => state, {
    label: "page",
    run: () =>
      Effect.promise(async () => {
        const page = await pages[loads++];
        if (!page) {
          registry.set(state, { ...initial, history: { ...initial.history, error: "503" } });
          return { _tag: "error", message: "503" } as const;
        }
        registry.set(state, page);
        return { _tag: "loaded" } as const;
      }),
  });
  const notices: string[] = [];
  const scroll = vi.fn();
  let link!: ReturnType<typeof useThreadDeepLinkJump>;
  type Feed = "projection" | "empty" | undefined;
  function Probe({ source, waiting }: { source: Feed; waiting: boolean }) {
    const snapshot = useAtomValue(state);
    const feed =
      source === "projection"
        ? buildThreadFeed(Option.getOrNull(snapshot.data)?.visibleTurnItems ?? [])
        : source === "empty"
          ? []
          : undefined;
    const current = useThreadDeepLinkJump(
      { environmentId: EnvironmentId.make("env"), threadId: v2ThreadId },
      history,
    );
    const { jump, notice, paletteMessageId } = current;
    const target = useThreadJumpTarget({
      link: current,
      loaded:
        paletteMessageId !== null &&
        !!feed?.some((entry) => threadFeedEntryMatchesSource(entry, paletteMessageId)),
      catchingUp: waiting,
      ready: feed !== undefined,
      history: undefined,
    });
    useLayoutEffect(() => {
      link = current;
    });
    useLayoutEffect(() => {
      if (notice) notices.push(notice.message);
    }, [notice]);
    useThreadJumpLanding({
      key: jump?.key,
      messageId: feed ? target : null,
      presented: feed ?? [],
      waiting,
      onMissing: () => current.onJumped("missing"),
      land: (index) => {
        scroll(index);
        current.onJumped("landed");
        return undefined;
      },
    });
    return null;
  }
  return {
    notices,
    scroll,
    get link() {
      return link;
    },
    get loads() {
      return loads;
    },
    render: (key = "thread", source?: Feed, waiting = false) =>
      act(async () => {
        root.render(
          <RegistryContext value={registry}>
            <Probe key={key} source={source} waiting={waiting} />
          </RegistryContext>,
        );
      }),
    tap: (kind: "message" | "preview" = "message") =>
      act(async () =>
        requestThreadDeepLinkJump(
          threadKey,
          kind === "preview" ? { kind, attachmentId: "chart" } : { kind, messageId },
        ),
      ),
    update: (next: EnvironmentThreadState) => act(async () => registry.set(state, next)),
    advance: (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      }),
    [Symbol.dispose]() {
      act(() => root.unmount());
      finishThreadMessageJump(threadKey);
      registry.dispose();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    },
  };
}

it.each(["message", "preview"] as const)(
  "lands only the latest ?%s tap after sync and allows another after returning",
  async (kind) => {
    using screen = setup({ ...live, status: "synchronizing" });
    await screen.render();
    await screen.tap(kind);
    await screen.tap(kind);
    expect(screen.link.notice).toBeNull();
    expect(screen.link.jumpToMessageId).toBeNull();
    await screen.update(withTarget(kind));
    for (let count = 1; count <= 3; count++) {
      if (count > 1) await screen.tap(kind);
      expect(screen.link.jumpToMessageId).toBe("chart");
      const landed = screen.link.onJumped;
      act(() => {
        expect(landed("landed")?.attachmentId).toBe(kind === "preview" ? "chart" : undefined);
        expect(landed("landed")).toBeUndefined();
      });
      await screen.render(`return-${count}`);
      expect(screen.link.jumpToMessageId).toBeNull();
    }
    await screen.update(live);
    await screen.tap(kind);
    expect(screen.link.notice?.message).toBe(missing);
  },
);

it("lands a loaded palette result immediately while the thread is syncing", async () => {
  using screen = setup({ ...withTarget("message"), status: "synchronizing" });
  await screen.render("thread", "projection", true);
  await act(async () => requestThreadMessageJump(threadKey, messageId));
  expect(screen.scroll).toHaveBeenCalledExactlyOnceWith(0);
  expect(screen.link.jump).toBeNull();
  expect(screen.notices).toEqual([]);
});

it.each(["message", "preview"] as const)(
  "lands ?%s from the saved copy at 5 s offline",
  async (kind) => {
    const saved = { ...withTarget(kind), status: "cached" as const };
    using screen = setup(saved);
    await screen.render("thread", "projection", true);
    await screen.tap(kind);
    await screen.advance(4_999);
    expect(screen.scroll).not.toHaveBeenCalled();
    await screen.advance(1);
    expect(screen.scroll).toHaveBeenCalledExactlyOnceWith(0);
    expect(screen.link.jump).toBeNull();
    expect(screen.notices).toEqual([]);
  },
);

it("lands a second tap after the first history load failed", async () => {
  using screen = setup(partial, [null, withTarget("message")]);
  await screen.render("thread", "projection");
  await screen.tap();
  expect(screen.link.notice?.message).toBe(loadFailed);
  expect(screen.link.jump).toBeNull();
  expect(screen.loads).toBe(1);
  await screen.tap();
  expect(screen.loads).toBe(2);
  expect(screen.scroll).toHaveBeenCalledExactlyOnceWith(0);
  expect(screen.link.notice).toBeNull();
  expect(screen.notices).toEqual([loadFailed]);
});

it("lands once when the missing message arrives on reconnect after 8 s", async () => {
  using screen = setup(syncError);
  await screen.render("thread", "projection");
  await screen.tap();
  await screen.tap();
  await screen.advance(8_000);
  expect(screen.scroll).not.toHaveBeenCalled();
  expect(screen.link.jump).not.toBeNull();
  await screen.update(withTarget("message"));
  expect(screen.scroll).toHaveBeenCalledExactlyOnceWith(0);
  expect(screen.notices).toEqual([]);
  expect(screen.link.jump).toBeNull();
});

it.each([
  cached,
  syncError,
  { ...live, status: "synchronizing" as const },
  { ...live, history: { ...live.history, loading: true } },
])("drops a stalled jump after one notice ($status, case $#)", async (initial) => {
  using screen = setup(initial);
  await screen.render("thread", "projection");
  await screen.tap();
  await screen.advance(19_999);
  expect(screen.notices).toEqual([]);
  expect(screen.link.jump).not.toBeNull();
  await screen.advance(1);
  expect(screen.link.notice?.message).toBe(loadFailed);
  expect(pendingThreadJump(threadKey)).toBeNull();
  await screen.advance(4_000);
  expect(screen.link.notice).toBeNull();
  await screen.advance(20 * 60_000);
  await screen.update(withTarget("message"));
  expect(screen.scroll).not.toHaveBeenCalled();
  expect(screen.notices).toEqual([loadFailed]);
});

it("keeps the same deadline while a failed sync retries", async () => {
  using screen = setup(cached);
  await screen.render();
  await screen.tap();
  await screen.advance(2_000);
  await screen.update(syncError);
  await screen.advance(250);
  await screen.update({ ...live, status: "synchronizing" });
  await screen.advance(17_750);
  expect(screen.notices).toEqual([loadFailed]);
  expect(screen.link.jump).toBeNull();
});

it("restarts the saved-copy wait when the stream applies data", async () => {
  using screen = setup(cached);
  await screen.render("thread", "projection", true);
  await screen.tap();
  await screen.advance(4_000);
  await screen.update({ ...withTarget("message"), status: "synchronizing", sequence: 2 });
  await screen.advance(4_999);
  expect(screen.scroll).not.toHaveBeenCalled();
  await screen.advance(1);
  expect(screen.scroll).toHaveBeenCalledExactlyOnceWith(0);
  expect(screen.notices).toEqual([]);
});

it.each([cached, { ...partial, history: { ...partial.history, loading: true } }])(
  "gives a pending sync or page and each following page a fresh deadline ($status)",
  async (initial) => {
    const pages = Array.from({ length: 10 }, () => Promise.withResolvers<EnvironmentThreadState>());
    using screen = setup(
      initial,
      pages.map((page) => page.promise),
    );
    await screen.render("thread", "projection");
    await screen.tap();
    await screen.advance(19_000);
    await screen.update(partial);
    for (const [index, page] of pages.entries()) {
      await screen.advance(19_000);
      expect(screen.loads).toBe(index + 1);
      expect(pendingThreadJump(threadKey)).not.toBeNull();
      await act(async () => page.resolve(index === 9 ? withTarget("message") : partial));
    }
    expect(screen.scroll).toHaveBeenCalledExactlyOnceWith(0);
    expect(screen.link.jump).toBeNull();
    expect(screen.notices).toEqual([]);
  },
);

it.each(["message", "preview"] as const)(
  "reports a ?%s link when the feed never mounts",
  async (kind) => {
    using screen = setup(withTarget(kind));
    await screen.render();
    await screen.tap(kind);
    await screen.advance(30_000);
    expect(screen.link.jump).toBeNull();
    expect(screen.notices).toEqual([loadFailed]);
  },
);

it("releases a vanished preview and a non-rendered palette result after paging", async () => {
  using screen = setup(withTarget("preview"));
  await screen.render("thread", "empty", true);
  await screen.tap("preview");
  expect(screen.link.jumpToMessageId).toBe("chart");
  await screen.update(live);
  expect(screen.notices).toEqual([]);
  await screen.render("thread", "empty");
  expect(screen.link.jump).toBeNull();
  expect(screen.notices).toEqual([missing]);
  await act(async () => requestThreadMessageJump(threadKey, messageId));
  expect(screen.link.jump).toBeNull();
  expect(screen.notices).toEqual([missing]);
  expect(screen.scroll).not.toHaveBeenCalled();
});

it("expires a watched palette jump even if the feed never loads", async () => {
  using screen = setup(cached);
  await screen.render();
  await act(async () => requestThreadMessageJump(threadKey, messageId));
  expect(screen.link.jump).not.toBeNull();
  await screen.advance(30_000);
  expect(screen.link.jump).toBeNull();
});
