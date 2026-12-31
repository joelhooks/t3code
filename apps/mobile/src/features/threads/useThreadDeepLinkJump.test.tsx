import { RegistryContext } from "@effect/atom-react";
import {
  createThreadJumpHistoryAtom,
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@t3tools/client-runtime/state/threads";
import { requestThreadDeepLinkJump } from "@t3tools/client-runtime/thread-message-jump";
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
import { useThreadDeepLinkJump } from "./useThreadDeepLinkJump";

it.each(["message", "preview"] as const)(
  "lands only the latest ?%s tap after sync and allows another after returning",
  async (kind) => {
    const state = Atom.make<EnvironmentThreadState>({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      status: "synchronizing",
      data: Option.some(v2Projection),
    }).pipe(Atom.keepAlive);
    const history = createThreadJumpHistoryAtom(() => state, {
      label: "page",
      run: () => Effect.succeed({ _tag: "loaded" } as const),
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    using _globals = { [Symbol.dispose]: () => vi.unstubAllGlobals() };
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const root = createRoot(document.createElement("div"));
    using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
    const threadKey = `env:${v2ThreadId}`;
    let link!: ReturnType<typeof useThreadDeepLinkJump>;
    function Probe() {
      const current = useThreadDeepLinkJump(
        { environmentId: EnvironmentId.make("env"), threadId: v2ThreadId },
        history,
      );
      useLayoutEffect(() => {
        link = current;
      });
      return null;
    }
    const render = (key: string) =>
      act(async () => {
        root.render(
          <RegistryContext value={registry}>
            <Probe key={key} />
          </RegistryContext>,
        );
      });
    const tap = () =>
      act(async () =>
        requestThreadDeepLinkJump(
          threadKey,
          kind === "preview"
            ? { kind, attachmentId: "chart" }
            : { kind, messageId: MessageId.make("chart") },
        ),
      );
    const live = {
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      status: "live",
      data: Option.some(v2Projection),
    } as const;
    await render("thread");
    await tap();
    await tap();
    expect(link.notice).toBeNull();
    expect(link.jumpToMessageId).toBeNull();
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
    await act(async () => registry.set(state, { ...live, data }));
    for (let count = 1; count <= 3; count++) {
      if (count > 1) await tap();
      expect(link.jumpToMessageId).toBe("chart");
      const landed = link.onJumped;
      act(() => {
        expect(landed()?.attachmentId).toBe(kind === "preview" ? "chart" : undefined);
        expect(landed()).toBeUndefined();
      });
      await render(`return-${count}`);
      expect(link.jumpToMessageId).toBeNull();
    }
    await act(async () => registry.set(state, live));
    await tap();
    expect(link.notice?.message).toBe("This is no longer in the chat.");
    await act(async () =>
      registry.set(state, { ...live, history: { ...live.history, error: "offline" } }),
    );
    await tap();
    expect(link.notice?.message).toBe("This is too far back to jump to. Scroll up to find it.");
    const notice = link.notice;
    await render("return-3");
    expect(link.notice).toEqual(notice);
    await act(async () =>
      registry.set(state, {
        ...live,
        history: { ...live.history, hasMoreHistory: true, historyCursor: "older" },
      }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    await tap();
    expect(link.notice?.message).toBe("This is too far back to jump to. Scroll up to find it.");
    act(() => {
      vi.advanceTimersByTime(4_000);
    });
    expect(link.notice).toBeNull();
    expect(link.jump).toBeNull();
  },
);
