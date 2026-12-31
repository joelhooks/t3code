import { RegistryContext } from "@effect/atom-react";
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
  type ThreadFeedEntry,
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
import { useThreadDeepLinkJump, useThreadJumpLanding } from "./useThreadDeepLinkJump";

const threadKey = `env:${v2ThreadId}`;
const messageId = MessageId.make("chart");
const live: EnvironmentThreadState = {
  ...EMPTY_ENVIRONMENT_THREAD_STATE,
  status: "live",
  data: Option.some(v2Projection),
};
const cached: EnvironmentThreadState = { ...live, status: "cached" };
const syncError = { ...cached, error: Option.some(new ThreadSyncError()) };
const tooFar = "This is too far back to jump to. Scroll up to find it.";
const missing = "This is no longer in the chat.";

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

function setup(initial: EnvironmentThreadState, page?: EnvironmentThreadState) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const registry = AtomRegistry.make();
  const root = createRoot(document.createElement("div"));
  const state = Atom.make(initial).pipe(Atom.keepAlive);
  let loads = 0;
  const history = createThreadJumpHistoryAtom(() => state, {
    label: "page",
    run: () =>
      Effect.sync(() => {
        if (++loads === 1 || !page) {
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
  function Probe({ feed, waiting }: { feed?: ReadonlyArray<ThreadFeedEntry>; waiting: boolean }) {
    const current = useThreadDeepLinkJump(
      { environmentId: EnvironmentId.make("env"), threadId: v2ThreadId },
      history,
    );
    const { jump, notice } = current;
    useLayoutEffect(() => {
      link = current;
    });
    useLayoutEffect(() => {
      if (notice) notices.push(notice.message);
    }, [notice]);
    useThreadJumpLanding({
      key: jump?.key,
      messageId: !feed || !jump ? null : jump.deepLink ? current.jumpToMessageId : messageId,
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
    render: (key = "thread", feed?: ReadonlyArray<ThreadFeedEntry>, waiting = false) =>
      act(async () => {
        root.render(
          <RegistryContext value={registry}>
            <Probe key={key} feed={feed} waiting={waiting} />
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

it("lands a second tap after the first history load failed", async () => {
  using screen = setup(
    {
      ...live,
      history: { ...live.history, hasMoreHistory: true, historyCursor: "older" },
    },
    withTarget("message"),
  );
  await screen.render("thread", buildThreadFeed([v2MessageRow("chart", 0)]));
  await screen.tap();
  expect(screen.link.notice?.message).toBe(tooFar);
  expect(screen.link.jump).toBeNull();
  expect(screen.loads).toBe(1);
  await screen.tap();
  expect(screen.loads).toBe(2);
  expect(screen.scroll).toHaveBeenCalledExactlyOnceWith(0);
  expect(screen.link.notice).toBeNull();
  expect(screen.notices).toEqual([tooFar]);
});

it("lands once when sync retries 250 ms after a stream error", async () => {
  using screen = setup(syncError);
  await screen.render("thread", buildThreadFeed([v2MessageRow("chart", 0)]));
  await screen.tap();
  await screen.tap();
  await screen.advance(250);
  await screen.update(withTarget("message"));
  await screen.advance(5_000);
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
  await screen.render("thread", buildThreadFeed([v2MessageRow("chart", 0)]));
  await screen.tap();
  await screen.advance(4_999);
  expect(screen.notices).toEqual([]);
  await screen.advance(1);
  expect(screen.link.notice?.message).toBe(tooFar);
  expect(pendingThreadJump(threadKey)).toBeNull();
  await screen.advance(4_000);
  expect(screen.link.notice).toBeNull();
  await screen.advance(20 * 60_000);
  await screen.update(withTarget("message"));
  expect(screen.scroll).not.toHaveBeenCalled();
  expect(screen.notices).toEqual([tooFar]);
});

it("keeps the same deadline while a failed sync retries", async () => {
  using screen = setup(cached);
  await screen.render();
  await screen.tap();
  await screen.advance(2_000);
  await screen.update(syncError);
  await screen.advance(250);
  await screen.update({ ...live, status: "synchronizing" });
  await screen.advance(2_750);
  expect(screen.notices).toEqual([tooFar]);
  expect(screen.link.jump).toBeNull();
});

it("releases a vanished preview and a non-rendered palette result after paging", async () => {
  using screen = setup(withTarget("preview"));
  await screen.render("thread", [], true);
  await screen.tap("preview");
  expect(screen.link.jumpToMessageId).toBe("chart");
  await screen.update(live);
  expect(screen.notices).toEqual([]);
  await screen.render("thread", []);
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
