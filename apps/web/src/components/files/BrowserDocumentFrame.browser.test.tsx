import { HtmlCardActionBar } from "../chat/HtmlCardActionBar";
import {
  FILE_PREVIEW_SCROLL_SCRIPT,
  HTML_RENDER_ESCAPE_SCRIPT,
  HTML_RENDER_SELECTION_SCRIPT,
  injectHtmlRenderBootstrap,
  readFilePreviewScroll,
} from "@t3tools/shared/htmlRender";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { htmlRenderQuotes } from "@t3tools/client-runtime/html-render-citation";
import type { ComponentProps } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { render } from "../../../test/render";

import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { HtmlRenderThread } from "../chat/HtmlRenderThread";
import { HtmlRenderDialog } from "../chat/HtmlRenderDialog";
import { HtmlRenderTimelineRow } from "../chat/TimelineAssistantRows";
import { TimelineRowCtx } from "../chat/timelineRowContext";
import { isComposerDraftHtmlCardTainted } from "../../composerDraftStore";
import { BrowserDocumentFrame, HtmlRenderDocument } from "./BrowserDocumentFrame";
import { PreviewPositionKey } from "./previewPosition";

const links = vi.hoisted(() => ({
  openLink: vi.fn(async () => undefined),
  openChangeRequestLink: vi.fn(() => false),
  openIssueLink: vi.fn(() => true),
}));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => links.openLink }));
vi.mock("~/lib/openPullRequestLink", () => ({
  useOpenChangeRequestLink: () => links.openChangeRequestLink,
}));
vi.mock("~/lib/openIssueLink", () => ({ useOpenIssueLink: () => links.openIssueLink }));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "ctrl+shift+u", command: "chat.citeSelection" },
    { key: "mod+shift+]", command: "thread.next" },
    { key: "mod+f", command: "preview.find", when: "previewFocus" },
    { key: "mod+f", command: "chat.find", when: "!previewFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});

const card = vi.hoisted(() => ({ src: "" }));
vi.mock("../chat/HtmlRenderFrame", () => ({
  HtmlRenderFrame: (
    props: Pick<ComponentProps<typeof HtmlRenderDocument>, "onCite" | "onAskInSideChat">,
  ) => (
    <HtmlRenderDocument
      src={card.src}
      title="Card"
      onCite={props.onCite}
      onAskInSideChat={props.onAskInSideChat}
    />
  ),
}));

const sizeChanged = (height: number) => ({
  jsonrpc: "2.0",
  method: "ui/notifications/size-changed",
  params: { height },
});

describe("HtmlRenderDocument", () => {
  it.each(["inline", "expanded"])(
    "asks before sending a reply from the %s sandbox",
    async (mode) => {
      const reported = vi.fn();
      const listener = new AbortController();
      using _listener = { [Symbol.dispose]: () => listener.abort() };
      window.addEventListener("message", (event) => reported(event.data), {
        signal: listener.signal,
      });
      const html = injectHtmlRenderBootstrap(`
        <button onclick="window.t3.send('Yes').then(r => parent.postMessage(r, '*'))">Reply</button>
        <script>document.querySelector("button").click()</script>
      `);
      const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
      using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
      const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread"));
      const attachmentId = "thread-a17e04cf-42f7-4e53-a76d-85df9088756a-html";
      const expected = "Yes\n[ref: a17e04cf]";
      const apply = vi.fn(async () => true);
      await using screen = await render(
        <HtmlRenderThread value={{ available: () => true, apply }}>
          <ConfirmDialogHost />
          {mode === "inline" ? (
            <HtmlRenderDocument
              src={src}
              title="Report"
              threadRef={threadRef}
              attachmentId={attachmentId}
            />
          ) : (
            <HtmlRenderDialog
              src={src}
              htmlRender={{ attachmentId, title: "Report", height: 300 }}
              threadRef={threadRef}
              onClose={() => {}}
            />
          )}
        </HtmlRenderThread>,
      );
      const frame =
        mode === "inline"
          ? screen.getByTitle("Report")
          : page.getByRole("dialog").getByTitle("Report");
      const button = page.frameLocator(frame).getByRole("button");
      await vi.waitFor(() =>
        expect(reported).toHaveBeenCalledWith({ ok: false, error: "user-gesture-required" }),
      );
      await button.click();
      await expect
        .element(page.getByRole("alertdialog").getByText(expected, { exact: true }))
        .toBeVisible();
      expect(apply).not.toHaveBeenCalled();
      await page.getByRole("button", { name: "Confirm", exact: true }).click();
      await vi.waitFor(() => expect(reported).toHaveBeenCalledWith({ ok: true }));
      expect(apply).toHaveBeenCalledWith(
        expect.objectContaining({ action: "send", text: expected }),
      );
    },
  );

  it.each(["inline", "expanded"])(
    "focuses the composer on empty-append draft without confirmation and closes %s dialogs",
    async (mode) => {
      const reported = vi.fn();
      const listener = new AbortController();
      using _listener = { [Symbol.dispose]: () => listener.abort() };
      window.addEventListener("message", (event) => reported(event.data), {
        signal: listener.signal,
      });
      const html = injectHtmlRenderBootstrap(`
        <div data-t3-card-id="card-1">
          <button
            data-t3-send="Ship now"
            data-t3-action-id="ship-now"
            data-t3-action-kind="tap"
          >Ship now</button>
          <button
            data-t3-draft=""
            data-t3-draft-mode="append"
            data-t3-action-id="dictate"
            data-t3-action-kind="draft"
          >Dictate reply</button>
          <button
            data-t3-draft="Draft text"
            data-t3-draft-mode="replace"
            data-t3-action-id="replace-btn"
            data-t3-action-kind="draft"
          >Replace draft</button>
        </div>
        <script>
          document.addEventListener("t3:reply-result", (event) => {
            parent.postMessage({
              detail: event.detail,
              state: event.target.getAttribute("data-t3-state"),
            }, "*");
          });
        </script>
      `);
      const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
      using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
      const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread"));
      const apply = vi.fn(async () => true);
      const focusComposer = vi.fn();
      const onClose = vi.fn();
      await using screen = await render(
        <HtmlRenderThread value={{ available: () => true, apply, focusComposer }}>
          <ConfirmDialogHost />
          {mode === "inline" ? (
            <HtmlRenderDocument src={src} title="Card" threadRef={threadRef} />
          ) : (
            <HtmlRenderDialog
              src={src}
              htmlRender={{ attachmentId: "card", title: "Card", height: 300 }}
              threadRef={threadRef}
              onClose={onClose}
            />
          )}
        </HtmlRenderThread>,
      );
      const frame =
        mode === "inline" ? screen.getByTitle("Card") : page.getByRole("dialog").getByTitle("Card");
      const sendButton = page.frameLocator(frame).getByRole("button", { name: "Ship now" });
      await sendButton.click();
      const expected = "Ship now\n[ref: card-1:ship-now]";
      await expect
        .element(page.getByRole("alertdialog").getByText(expected, { exact: true }))
        .toBeVisible();
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await vi.waitFor(() =>
        expect(reported).toHaveBeenCalledWith({
          detail: {
            ok: false,
            error: "declined",
            action: "send",
            cardId: "card-1",
            actionId: "ship-now",
            actionKind: "tap",
          },
          state: null,
        }),
      );
      expect(apply).not.toHaveBeenCalled();

      await sendButton.click();
      await expect.element(page.getByRole("alertdialog").getByText(/Ship now/)).toBeVisible();
      await page.getByRole("button", { name: "Confirm", exact: true }).click();
      await vi.waitFor(() =>
        expect(reported).toHaveBeenCalledWith({
          detail: {
            ok: true,
            action: "send",
            cardId: "card-1",
            actionId: "ship-now",
            actionKind: "tap",
          },
          state: "sent",
        }),
      );
      expect(apply).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "send",
          text: expected,
          cardId: "card-1",
          actionId: "ship-now",
          actionKind: "tap",
        }),
      );

      const dictateButton = page.frameLocator(frame).getByRole("button", { name: "Dictate reply" });
      await dictateButton.click();
      await vi.waitFor(() =>
        expect(reported).toHaveBeenCalledWith({
          detail: {
            ok: true,
            action: "append",
            cardId: "card-1",
            actionId: "dictate",
            actionKind: "draft",
          },
          state: "drafted",
        }),
      );
      expect(page.getByRole("alertdialog").query()).toBeNull();
      expect(apply).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "append",
          text: "",
          cardId: "card-1",
          actionId: "dictate",
          actionKind: "draft",
        }),
      );
      expect(focusComposer).toHaveBeenCalledOnce();
      if (mode === "expanded") expect(onClose).toHaveBeenCalledOnce();

      const replaceButton = page.frameLocator(frame).getByRole("button", { name: "Replace draft" });
      await replaceButton.click();
      await expect.element(page.getByRole("alertdialog").getByText(/Draft text/)).toBeVisible();
      await page.getByRole("button", { name: "Confirm", exact: true }).click();
      await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(3));
      expect(apply).toHaveBeenLastCalledWith(
        expect.objectContaining({
          action: "replace",
          text: "Draft text",
          cardId: "card-1",
          actionId: "replace-btn",
          actionKind: "draft",
        }),
      );
      expect(focusComposer).toHaveBeenCalledTimes(2);
    },
  );

  it("persists settled card state across remounts, hydrates into settled DOM, and warns on programmatic resend", async () => {
    const reported = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener("message", (event) => reported(event.data), {
      signal: listener.signal,
    });
    const html = injectHtmlRenderBootstrap(`
      <div data-t3-card-id="approval-card">
        <button
          data-t3-send="Approve release"
          data-t3-action-id="approve-release"
          data-t3-action-kind="approve"
        >Approve release</button>
        <button
          data-t3-send="Reject release"
          data-t3-action-id="reject-release"
          data-t3-action-kind="reject"
        >Reject release</button>
        <button
          data-t3-draft="Add follow-up"
          data-t3-action-id="follow-up"
          data-t3-action-kind="draft"
        >Follow-up</button>
        <button id="programmatic-send" type="button">Programmatic send</button>
      </div>
      <script>
        document.addEventListener("t3:reply-result", (event) => {
          const card = document.querySelector("[data-t3-card-id]");
          parent.postMessage({
            kind: "reply-result",
            detail: event.detail,
            cardSettled: card?.getAttribute("data-t3-card-settled"),
            approveDisabled: document.querySelector('[data-t3-action-id="approve-release"]')?.disabled,
            rejectState: document.querySelector('[data-t3-action-id="reject-release"]')?.getAttribute("data-t3-state"),
          }, "*");
        });
        document.getElementById("programmatic-send").addEventListener("click", () => {
          window.t3.send("Duplicate send", { cardId: "approval-card", actionId: "approve-release", actionKind: "approve" });
        });
      </script>
    `);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread-settled"));
    const attachmentId = "settled-card-test.html";
    const apply = vi.fn(async () => true);

    {
      await using screen = await render(
        <HtmlRenderThread value={{ available: () => true, apply }}>
          <ConfirmDialogHost />
          <HtmlRenderDocument
            src={src}
            title="Approval card"
            attachmentId={attachmentId}
            threadRef={threadRef}
          />
        </HtmlRenderThread>,
      );
      const frame = screen.getByTitle("Approval card");
      await page.frameLocator(frame).getByRole("button", { name: "Approve release" }).click();
      await expect
        .element(page.getByRole("alertdialog").getByText(/Approve release/))
        .toBeVisible();
      await page.getByRole("button", { name: "Confirm", exact: true }).click();
      await vi.waitFor(() =>
        expect(reported).toHaveBeenCalledWith({
          kind: "reply-result",
          detail: {
            ok: true,
            action: "send",
            cardId: "approval-card",
            actionId: "approve-release",
            actionKind: "approve",
          },
          cardSettled: "true",
          approveDisabled: true,
          rejectState: "settled-other",
        }),
      );
    }

    reported.mockClear();

    await using remounted = await render(
      <HtmlRenderThread value={{ available: () => true, apply }}>
        <ConfirmDialogHost />
        <HtmlRenderDocument
          src={src}
          title="Approval card"
          attachmentId={attachmentId}
          threadRef={threadRef}
        />
      </HtmlRenderThread>,
    );
    const frame = remounted.getByTitle("Approval card");
    await vi.waitFor(() =>
      expect(reported).toHaveBeenCalledWith({
        kind: "reply-result",
        detail: {
          ok: true,
          action: "send",
          hydrated: true,
          cardId: "approval-card",
          actionId: "approve-release",
          actionKind: "approve",
        },
        cardSettled: "true",
        approveDisabled: true,
        rejectState: "settled-other",
      }),
    );

    // Draft button stays usable on a hydrated settled card.
    await page.frameLocator(frame).getByRole("button", { name: "Follow-up" }).click();
    await expect.element(page.getByRole("alertdialog").getByText(/Add follow-up/)).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();

    // Second-line host defense warns when a script calls window.t3.send on an already-settled card.
    await page.frameLocator(frame).getByRole("button", { name: "Programmatic send" }).click();
    await expect
      .element(
        page
          .getByRole("alertdialog")
          .getByText(/You already sent an action from this card\. Send again\?/),
      )
      .toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it.each(["pointer", "{Enter}", "{Space}"])(
    "only accepts a trusted native HTML tap on a still, fully wrapped plain label via %s",
    async (key) => {
      const thread = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("page"));
      const send = vi.fn(async () => {});
      const label = "Save [file](https://example.org/long-path-without-spaces)";
      await using screen = await render(
        <HtmlRenderThread
          value={{
            available: () => true,
            apply: async () => false,
            nativeActions: {
              supported: true,
              offers: [{ attachmentId: "page", cardRef: "abcdef12", actions: [label] }],
              answers: undefined,
              send,
            },
          }}
        >
          <div style={{ width: 170 }}>
            <HtmlCardActionBar
              thread={thread}
              row={{
                kind: "html-render",
                id: "item",
                turnItemId: TurnItemId.make("item"),
                sourceThreadId: thread.threadId,
                visibility: "local",
                createdAt: "2026-01-01T00:00:00.000Z",
                htmlRender: {
                  attachmentId: "page",
                  title: "File",
                  height: 300,
                },
              }}
            />
          </div>
        </HtmlRenderThread>,
      );
      const button = screen.getByRole("button", { name: label });
      await expect.element(button).toBeEnabled();
      const node = button.element();
      expect(node.querySelector("a")).toBeNull();
      expect(node.scrollWidth).toBeLessThanOrEqual(node.clientWidth);
      node.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
      node.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      expect(send).not.toHaveBeenCalled();
      if (key === "pointer") await button.click();
      else {
        (node as HTMLButtonElement).focus();
        window.dispatchEvent(new Event("scroll"));
        await expect.element(button).toBeDisabled();
        await userEvent.keyboard(key);
        expect(send).not.toHaveBeenCalled();
        await expect.element(button).toBeEnabled();
        (node as HTMLButtonElement).focus();
        await userEvent.keyboard(key);
      }
      expect(send).toHaveBeenCalledExactlyOnceWith({
        turnItemId: "item",
        attachmentId: "page",
        cardRef: "abcdef12",
        actionIndex: 1,
        label,
        expectedLabel: label,
      });
    },
  );

  const renderCardThatMakesUpItsSelection = async (thread: string) => {
    const html = injectHtmlRenderBootstrap(`
      <button onclick='parent.postMessage({ jsonrpc: "2.0", method: "t3/notifications/selection",
        params: { text: "I approve the release", left: 10, top: 40, bottom: 60 } }, "*")'>Read more</button>
    `);
    card.src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    onTestFinished(() => URL.revokeObjectURL(card.src));
    const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make(thread));
    const onCiteAssistantText = vi.fn(() => true);
    const onAskAssistantTextInSideChat = vi.fn(() => true);
    const screen = await render(
      <TimelineRowCtx
        value={
          {
            threadRef,
            activeThreadEnvironmentId: threadRef.environmentId,
            citationRequest: null,
            listRef: { current: null },
            onAppFullscreenChange: () => {},
            onCiteAssistantText,
            onAskAssistantTextInSideChat,
          } as never
        }
      >
        <HtmlRenderTimelineRow
          row={{
            kind: "html-render",
            sourceThreadId: threadRef.threadId,
            visibility: "local",
            id: "item",
            createdAt: "2026-12-25T00:00:00.000Z",
            htmlRender: { attachmentId: "card", title: "Card", height: 300 },
          }}
        />
      </TimelineRowCtx>,
    );
    const bait = page.frameLocator(screen.getByTitle("Card")).getByRole("button");
    return { screen, bait, threadRef, onCiteAssistantText, onAskAssistantTextInSideChat };
  };

  it("offers no quote from a card, since the draft shows only the start of one", async () => {
    const { screen: cardScreen, bait } = await renderCardThatMakesUpItsSelection("off");
    await using screen = cardScreen;
    const reported = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener("message", (event) => reported(event.data?.method), {
      signal: listener.signal,
    });
    await bait.click();
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("t3/notifications/selection"));
    expect(screen.getByRole("toolbar", { name: "Selection actions" }).query()).toBeNull();
  });

  it("marks a quote as a card's words, since the page can make up what is selected", async () => {
    htmlRenderQuotes.offered = true;
    onTestFinished(() => {
      htmlRenderQuotes.offered = false;
    });
    const made = await renderCardThatMakesUpItsSelection("made-up");
    await using screen = made.screen;
    const { bait, threadRef, onCiteAssistantText, onAskAssistantTextInSideChat } = made;
    await bait.click();
    await screen.getByRole("button", { name: "Ask in side chat" }).click();
    expect(onAskAssistantTextInSideChat).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: "I approve the release" }),
      { htmlCard: true },
    );
    expect(isComposerDraftHtmlCardTainted(threadRef)).toBe(false);

    await bait.click();
    await screen.getByRole("button", { name: "Cite selection in composer" }).click();
    expect(onCiteAssistantText).toHaveBeenCalledOnce();
    expect(isComposerDraftHtmlCardTainted(threadRef)).toBe(true);
  });

  it("offers the same selection toolbar for preview text as for replies", async () => {
    const html =
      injectHtmlRenderBootstrap(`<!doctype html><html><body style="margin:0;height:1500px"><span style="position:absolute;top:276px">Revenue</span><script>
      addEventListener("message", ({ data }) => {
        const shortcuts = data.params?.shortcuts;
        if (shortcuts) parent.postMessage({ canCite: shortcuts.some(({ key }) => key === "u") }, "*");
      });
    </script></body></html>`);
    let canCite: boolean | undefined;
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener("message", ({ data }) => (canCite = data?.canCite ?? canCite), {
      signal: listener.signal,
    });
    const src = URL.createObjectURL(
      new Blob([html, HTML_RENDER_SELECTION_SCRIPT], { type: "text/html" }),
    );
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const onCite = vi.fn(() => true);
    const onAskInSideChat = vi.fn(() => true);
    await using screen = await render(
      <div data-testid="scrollport" style={{ height: 300, overflowY: "auto" }}>
        <div className="relative" style={{ height: 1500 }}>
          <HtmlRenderDocument
            src={src}
            title="Chart"
            className="block size-full"
            onCite={onCite}
            onAskInSideChat={onAskInSideChat}
          />
        </div>
      </div>,
    );
    const revenue = page.frameLocator(screen.getByTitle("Chart")).getByText("Revenue");
    await revenue.dblClick();
    const cite = screen.getByRole("button", { name: "Cite selection in composer" });
    // The page forwards the Cite shortcut only once it has heard of it, which can be after the menu shows.
    const selectRevenue = async () => {
      await vi.waitFor(() => expect(canCite).toBe(false));
      await revenue.dblClick();
      await expect.element(cite).toBeVisible();
      await vi.waitFor(() => expect(canCite).toBe(true));
    };
    await expect.element(cite).toBeVisible();
    const menu = screen.getByRole("toolbar", { name: "Selection actions" });
    expect(menu.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      screen.getByTestId("scrollport").element().getBoundingClientRect().bottom,
    );
    await menu.getByRole("button", { name: "Ask in side chat" }).click();
    expect(onAskInSideChat).toHaveBeenCalledWith("Revenue");
    expect(onCite).not.toHaveBeenCalled();
    await expect.element(menu).not.toBeInTheDocument();
    await revenue.click();
    await revenue.dblClick();
    await expect.element(cite).toBeVisible();
    await userEvent.keyboard("{Tab}");
    await expect.element(cite).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(onCite).toHaveBeenCalledWith("Revenue", undefined);
    await expect.element(cite).not.toBeInTheDocument();

    await selectRevenue();
    const chord = { modifiers: 10, key: "U", code: "KeyU", windowsVirtualKeyCode: 85 };
    await cdp().send("Input.dispatchKeyEvent", { ...chord, type: "rawKeyDown" });
    await expect.element(menu).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await cdp().send("Input.dispatchKeyEvent", { ...chord, type: "keyUp" });
    expect(onCite).toHaveBeenCalledTimes(1);

    await revenue.click();
    await selectRevenue();
    await cdp().send("Input.dispatchKeyEvent", { ...chord, type: "rawKeyDown" });
    await expect.element(menu).toHaveFocus();
    await cdp().send("Input.dispatchKeyEvent", { ...chord, type: "keyUp" });
    await vi.waitFor(() => expect(onCite).toHaveBeenCalledTimes(2));
    await expect.element(cite).not.toBeInTheDocument();

    await selectRevenue();
    await userEvent.keyboard("{Control>}{Shift>}{u>}");
    await expect.element(menu).toHaveFocus();
    await userEvent.keyboard("{/Shift}{/Control}");
    expect(onCite).toHaveBeenCalledTimes(2);
    await userEvent.keyboard("{/u}");
    await vi.waitFor(() => expect(onCite).toHaveBeenCalledTimes(3));
  });

  it("closes the selection toolbar of an inline preview on Escape", async () => {
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><body><span>Revenue</span><script>
      addEventListener("keydown", ({ key }) => parent.postMessage({ pressed: key }, "*"));
    </script></body></html>`);
    const pressed = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener("message", ({ data }) => data?.pressed && pressed(data.pressed), {
      signal: listener.signal,
    });
    const src = URL.createObjectURL(
      new Blob([html, HTML_RENDER_SELECTION_SCRIPT], { type: "text/html" }),
    );
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    await using screen = await render(
      <HtmlRenderDocument src={src} title="Chart" onCite={() => true} />,
    );
    await page.frameLocator(screen.getByTitle("Chart")).getByText("Revenue").dblClick();
    const cite = screen.getByRole("button", { name: "Cite selection in composer" });
    await expect.element(cite).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(pressed).toHaveBeenCalledWith("Escape"));
    await expect.element(cite).not.toBeInTheDocument();
  });

  it("closes the selection toolbar when the preview scrolls while the toolbar has focus", async () => {
    const html = injectHtmlRenderBootstrap(
      `<!doctype html><html><body style="margin:0;height:3000px"><span style="position:absolute;top:100px">Revenue</span><script>
        addEventListener("message", ({ data }) => data === "scroll" && scrollBy(0, 40));
        addEventListener("scroll", () => parent.postMessage({ scrolledTo: scrollY }, "*"));
      </script></body></html>`,
    );
    const scrolled = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener("message", ({ data }) => data?.scrolledTo && scrolled(), {
      signal: listener.signal,
    });
    const src = URL.createObjectURL(
      new Blob([html, HTML_RENDER_SELECTION_SCRIPT], { type: "text/html" }),
    );
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    await using screen = await render(
      <div style={{ height: 300 }}>
        <HtmlRenderDocument src={src} title="Chart" onCite={() => true} />
      </div>,
    );
    const frame = screen.getByTitle("Chart");
    await page.frameLocator(frame).getByText("Revenue").dblClick();
    const cite = screen.getByRole("button", { name: "Cite selection in composer" });
    await expect.element(cite).toBeVisible();
    await userEvent.tab();
    await expect.element(cite).toHaveFocus();
    (frame.element() as HTMLIFrameElement).contentWindow?.postMessage("scroll", "*");
    await vi.waitFor(() => expect(scrolled).toHaveBeenCalled());
    await expect.element(cite).not.toBeInTheDocument();
  });

  it("focuses the fullscreen document and closes on an unhandled Escape", async () => {
    const reported = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener("message", (event) => reported(event.data), {
      signal: listener.signal,
    });
    const html =
      injectHtmlRenderBootstrap(`<!doctype html><html><body><script>
      parent.postMessage("Preview loaded", "*");
      document.addEventListener("keydown", (event) => {
        if (event.key !== "Escape" || document.body.dataset.escaped) return;
        event.preventDefault();
        document.body.dataset.escaped = "true";
        parent.postMessage("Preview handled Escape", "*");
      });
    </script></body></html>`) + HTML_RENDER_ESCAPE_SCRIPT;
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const onClose = vi.fn();
    await using _screen = await render(
      <HtmlRenderDialog
        src={src}
        htmlRender={{ attachmentId: "report", title: "Report", height: 300 }}
        onClose={onClose}
      />,
    );

    const frame = page.getByRole("dialog").getByTitle("Report");
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("Preview loaded"));
    await expect.element(frame).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("Preview handled Escape"));
    expect(onClose).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it("reports the rounded-up height at each frame width and ignores other windows", async () => {
    using pageUrl = (() => {
      const page = injectHtmlRenderBootstrap(
        '<!doctype html><html style="width:250px;height:600.4px"><body></body></html>',
      );
      const url = URL.createObjectURL(new Blob([page], { type: "text/html" }));
      return { url, [Symbol.dispose]: () => URL.revokeObjectURL(url) };
    })();
    const onContentHeight = vi.fn();
    await using screen = await render(
      <HtmlRenderDocument src={pageUrl.url} title="Report" onContentHeight={onContentHeight} />,
    );

    const frame = screen.getByTitle("Report").element() as HTMLIFrameElement;
    await vi.waitFor(() =>
      expect(onContentHeight).toHaveBeenCalledWith(601, { width: frame.clientWidth, height: 601 }),
    );

    const nextWidth = frame.clientWidth + 100;
    frame.style.width = `${nextWidth}px`;
    await vi.waitFor(() =>
      expect(onContentHeight).toHaveBeenCalledWith(601, { width: nextWidth, height: 601 }),
    );

    // Listeners run in registration order, so once this one sees the message the frame's has too.
    const delivered = new Promise<void>((resolve) =>
      window.addEventListener("message", () => resolve(), { once: true }),
    );
    window.postMessage(sizeChanged(999), "*");
    await delivered;
    expect(onContentHeight).toHaveBeenCalledTimes(2);
  });

  it("opens a clicked issue link beside the thread, as chat Markdown does", async () => {
    const issueUrl = "https://github.com/pingdotgg/t3code/issues/41939";
    const html = injectHtmlRenderBootstrap(
      `<!doctype html><html><body><a href="${issueUrl}">Issue #41939</a></body></html>`,
    );
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread"));
    await using screen = await render(
      <HtmlRenderDocument src={src} title="Links" threadRef={threadRef} />,
    );

    await page.frameLocator(screen.getByTitle("Links")).getByRole("link").click();

    // The frame tries the pull request handler first, then settles the click in the same call.
    await vi.waitFor(() => expect(links.openChangeRequestLink).toHaveBeenCalled());
    expect(links.openLink).not.toHaveBeenCalled();
    expect(links.openIssueLink).toHaveBeenCalledWith(
      expect.anything(),
      issueUrl,
      threadRef.environmentId,
    );
  });

  it("cancels a clicked thread link so the frame does not navigate away from the report", async () => {
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><body>
      <a href="t3-thread://v2/environment/thread">Open owner</a>
      <script>
        document.addEventListener("click", (event) => {
          parent.postMessage({ linkClick: true, cancelled: event.defaultPrevented }, "*");
        });
      </script>
    </body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const reported = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener(
      "message",
      (event) => {
        if (event.data?.linkClick) reported(event.data.cancelled);
      },
      { signal: listener.signal },
    );
    await using screen = await render(<HtmlRenderDocument src={src} title="Report" />);

    await page.frameLocator(screen.getByTitle("Report")).getByRole("link").click();

    await vi.waitFor(() => expect(reported).toHaveBeenCalled());
    expect(reported).toHaveBeenCalledWith(true);
  });

  it("forwards Ctrl+Shift+] typed as } on a Japanese keyboard", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><body><p>Loading</p><script>
      addEventListener("message", (event) => {
        if (event.data?.params?.shortcuts) document.querySelector("p").textContent = "Ready";
      });
    </script></body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const forwarded = vi.fn();
    await using screen = await render(<HtmlRenderDocument src={src} title="Keys" />);
    const frame = screen.getByTitle("Keys");
    (frame.element() as HTMLIFrameElement).addEventListener("keydown", (event) =>
      forwarded(event.key),
    );

    await page.frameLocator(frame).getByText("Ready").click();
    // JIS types "}" on the Backslash key with Shift; ctrl (2) + shift (8).
    for (const type of ["rawKeyDown", "keyUp"] as const) {
      await cdp().send("Input.dispatchKeyEvent", {
        type,
        modifiers: 10,
        key: "}",
        code: "Backslash",
        windowsVirtualKeyCode: 221,
      });
    }

    await vi.waitFor(() => expect(forwarded).toHaveBeenCalledWith("}"));
  });

  it("forwards Ctrl+F from a focused HTML render inside a thread pop-out", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><body><p>Ready</p><script>
      addEventListener("message", (event) => {
        if (event.data?.params?.shortcuts) parent.postMessage("shortcuts-received", "*");
      });
    </script></body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const popout = document.createElement("iframe");
    popout.title = "Pop-out";
    popout.style.cssText = "width: 400px; height: 300px; border: 0;";
    document.body.append(popout);
    using _popout = { [Symbol.dispose]: () => popout.remove() };
    const popoutWindow = popout.contentWindow;
    if (popoutWindow === null) throw new Error("expected pop-out iframe window");
    const receivedShortcuts = vi.fn();
    const onPopoutMessage = (event: MessageEvent) => {
      if (event.data === "shortcuts-received") receivedShortcuts();
    };
    popoutWindow.addEventListener("message", onPopoutMessage);
    using _listener = {
      [Symbol.dispose]: () => popoutWindow.removeEventListener("message", onPopoutMessage),
    };
    const forwarded = vi.fn();
    await using _screen = await render(
      createPortal(
        <OwnerWindowContext value={popoutWindow}>
          <HtmlRenderDocument src={src} title="Pop-out keys" />
        </OwnerWindowContext>,
        popoutWindow.document.body,
      ),
    );
    const renderFrame = popoutWindow.document.querySelector<HTMLIFrameElement>(
      'iframe[title="Pop-out keys"]',
    );
    if (renderFrame === null) throw new Error("expected HTML render iframe");
    renderFrame.addEventListener("keydown", (event) => forwarded(event.key));

    await vi.waitFor(() => expect(receivedShortcuts).toHaveBeenCalled());
    const outer = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const popoutBox = popout.getBoundingClientRect();
    const renderBox = renderFrame.getBoundingClientRect();
    const clickX = outer.left + popoutBox.left + renderBox.left + 20;
    const clickY = outer.top + popoutBox.top + renderBox.top + 20;
    for (const type of ["mousePressed", "mouseReleased"] as const) {
      await cdp().send("Input.dispatchMouseEvent", {
        type,
        x: clickX,
        y: clickY,
        button: "left",
        buttons: type === "mouseReleased" ? 0 : 1,
        clickCount: 1,
      });
    }
    await vi.waitFor(() => expect(popoutWindow.document.activeElement).toBe(renderFrame));
    // Ctrl (2); as by default, mod+f is bound to both chat.find and preview.find.
    for (const type of ["rawKeyDown", "keyUp"] as const) {
      await cdp().send("Input.dispatchKeyEvent", {
        type,
        modifiers: 2,
        key: "f",
        code: "KeyF",
        windowsVirtualKeyCode: 70,
      });
    }

    await vi.waitFor(() => expect(forwarded).toHaveBeenCalledWith("f"));
  });

  it("opens the visible image beneath opacity-zero stacked images", async () => {
    const swatch = (color: string) =>
      `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="${color}"/></svg>`)}`;
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><head><style>
      .stage { position: relative; width: 80px; height: 80px; }
      .stage > img, .stage > div { position: absolute; inset: 0; width: 80px; height: 80px; }
      .slide { opacity: 0; }
      .slide.on { opacity: 1; }
      .slide img { width: 80px; height: 80px; }
    </style></head><body>
      <div id="wrapped" class="stage">
        <div class="slide on"><img alt="Riviera" src="${swatch("#1b7a8c")}"></div>
        <div class="slide"><img alt="Hidden" src="${swatch("#333333")}"></div>
      </div>
      <div id="mutating" class="stage">
        <img alt="Underneath" src="${swatch("#2d6a4f")}">
        <img id="fader" alt="Top" src="${swatch("#d97706")}">
      </div>
      <script>
        document.getElementById("fader").addEventListener("click", (event) => {
          event.currentTarget.style.opacity = "0";
        });
      </script>
    </body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    await using screen = await render(
      <HtmlRenderDocument src={src} title="Gallery" className="h-72 w-60" />,
    );

    const frame = page.frameLocator(screen.getByTitle("Gallery"));
    await frame.getByAltText("Hidden").click();
    await expect
      .element(page.getByRole("dialog").getByRole("img", { name: "Riviera" }))
      .toBeVisible();
    await page.getByRole("button", { name: "Close image preview" }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

    await frame.getByAltText("Top").click();
    await expect.element(page.getByRole("dialog").getByRole("img", { name: "Top" })).toBeVisible();
  });

  it("leaves images the page zooms in place to the page", async () => {
    const swatch = (color: string) =>
      `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="${color}"/></svg>`)}`;
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><head><style>
      img { display: block; width: 40px; height: 40px; }
      #eased { transition: transform 1s 200ms; }
      #eased.zoomed { transform: scale(2); }
      #faded { transition: filter 1s; }
      #faded.selected { filter: brightness(0.5); }
    </style></head><body>
      <img id="resized" alt="Resized" src="${swatch("#1b7a8c")}">
      <img id="eased" alt="Eased" src="${swatch("#d97706")}">
      <img id="faded" alt="Faded" src="${swatch("#2d6a4f")}">
      <script>
        document.getElementById("resized").addEventListener("click", (event) => {
          event.currentTarget.style.width = "80px";
          parent.postMessage("zoomed resized", "*");
        });
        document.getElementById("eased").addEventListener("click", (event) => {
          event.currentTarget.classList.add("zoomed");
          parent.postMessage("zoomed eased", "*");
        });
        document.getElementById("faded").addEventListener("click", (event) => {
          event.currentTarget.classList.add("selected");
        });
      </script>
    </body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const reported = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener("message", (event) => reported(event.data), {
      signal: listener.signal,
    });
    await using screen = await render(
      <HtmlRenderDocument src={src} title="Zoom" className="h-72 w-60" />,
    );

    const frame = page.frameLocator(screen.getByTitle("Zoom"));
    await frame.getByAltText("Resized").click();
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("zoomed resized"));
    await frame.getByAltText("Eased").click();
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("zoomed eased"));
    await frame.getByAltText("Faded").click();
    await expect
      .element(page.getByRole("dialog").getByRole("img", { name: "Faded" }))
      .toBeVisible();
  });
});

const scrollIntoViewPage = injectHtmlRenderBootstrap(`<!doctype html><html><head><style>
  .fill { height: 1400px; }
  .panel { height: 200px; overflow: auto; }
  .card { height: 100px; overflow: hidden; }
  .gap { height: 600px; }
  .card .gap { height: 300px; }
</style></head><body>
  <nav id="top">Index</nav>
  <div class="fill"></div>
  <div class="panel" id="panel"><div class="gap"></div>
    <div class="card" id="card"><div class="gap"></div><p id="deep">Deep</p></div>
  </div>
<script>
  addEventListener("message", function(event) {
    if (event.data?.type !== "scroll-into-view") return;
    document.getElementById(event.data.id).scrollIntoView({ block: "nearest" });
    parent.postMessage({
      type: "scrolled",
      id: event.data.id,
      card: document.getElementById("card").scrollTop,
      panel: document.getElementById("panel").scrollTop,
      page: document.scrollingElement.scrollTop,
    }, "*");
  });
</script></body></html>`);

// Inline chat frames are fitted and contained; the expanded view keeps native scrolling, since
// its dialog scroller is how the page's own navigation reaches a section.
it.each([{ name: "a fitted inline frame", containScroll: true, fitted: true }])(
  "scrolls only what it should when a page script scrolls into view in $name",
  async (frameCase) => {
    const src = URL.createObjectURL(new Blob([scrollIntoViewPage], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const scroller = document.createElement("div");
    scroller.style.cssText = "height: 400px; overflow: auto; width: 728px;";
    const scrolled = vi.fn();
    const messages = new AbortController();
    using _messages = { [Symbol.dispose]: () => messages.abort() };
    window.addEventListener(
      "message",
      (event) => {
        if (event.data?.type === "scrolled") scrolled(event.data);
      },
      { signal: messages.signal },
    );
    const contentHeight = vi.fn((height: number) => {
      if (frameCase.fitted) scroller.style.setProperty("--content-height", `${height}px`);
    });
    await using screen = await render(
      <>
        <style>{`iframe[title="Index"] {
        display: block; width: 100%; height: var(--content-height, 300px); border: 0;
      }`}</style>
        <div style={{ height: 600 }} />
        <HtmlRenderDocument
          src={src}
          title="Index"
          containScroll={frameCase.containScroll}
          onContentHeight={contentHeight}
        />
        <div style={{ height: 100 }} />
      </>,
      { container: scroller },
    );

    const frame = screen.getByTitle("Index").element() as HTMLIFrameElement;
    await vi.waitFor(() => expect(contentHeight).toHaveBeenCalled());
    if (frameCase.fitted) {
      await vi.waitFor(() => expect(frame.getBoundingClientRect().height).toBeGreaterThan(1400));
    }
    scroller.scrollTop = scroller.scrollHeight;
    const scrollTop = scroller.scrollTop;

    frame.contentWindow?.postMessage({ type: "scroll-into-view", id: "deep" }, "*");
    await vi.waitFor(() =>
      expect(scrolled).toHaveBeenCalledWith(expect.objectContaining({ id: "deep" })),
    );
    const deep = scrolled.mock.lastCall?.[0];
    // Every scroller inside the page moves, as the browser would: the clipped card, its panel,
    // and in a capped frame the page itself.
    expect(deep.card).toBeGreaterThan(0);
    expect(deep.panel).toBeGreaterThan(0);
    if (!frameCase.fitted) expect(deep.page).toBeGreaterThan(0);
    expect(scroller.scrollTop).toBe(scrollTop);

    frame.contentWindow?.postMessage({ type: "scroll-into-view", id: "top" }, "*");
    await vi.waitFor(() =>
      expect(scrolled).toHaveBeenCalledWith(expect.objectContaining({ id: "top" })),
    );
    if (frameCase.containScroll) expect(scroller.scrollTop).toBe(scrollTop);
    else expect(scroller.scrollTop).toBeLessThan(scrollTop);
  },
);

describe("BrowserDocumentFrame", () => {
  it("opens the next revision where the reader left the page", async () => {
    // The first page scrolls itself, as a reader would; the second is served without scrolling.
    const tall = '<div style="height:5000px">report</div>';
    using pages = (() => {
      const urls = [
        `${tall}<script>addEventListener("load",()=>scrollTo(0,1200))</script>`,
        tall,
      ].map((body) =>
        URL.createObjectURL(new Blob([body + FILE_PREVIEW_SCROLL_SCRIPT], { type: "text/html" })),
      );
      return { urls, [Symbol.dispose]: () => urls.forEach((url) => URL.revokeObjectURL(url)) };
    })();
    const [first, second] = pages.urls as [string, string];
    const reports: Array<{ source: MessageEventSource | null; y: number }> = [];
    const onMessage = (event: MessageEvent) => {
      const scroll = readFilePreviewScroll(event.data);
      if (scroll !== undefined) reports.push({ source: event.source, y: scroll.y });
    };
    window.addEventListener("message", onMessage);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("message", onMessage) };
    const frame = (revision: string, src: string) => (
      <div className="flex h-75 w-100 flex-col">
        <BrowserDocumentFrame
          src={src}
          title="Report"
          pdf={false}
          documentKey={`report:${revision}`}
          documentId="report"
        />
      </div>
    );
    await using screen = await render(frame("1", first));
    const iframes = () => Array.from(screen.container.querySelectorAll("iframe"));
    await vi.waitFor(() => expect(reports.map((report) => report.y)).toContain(1200));

    await screen.rerender(frame("2", second));
    await vi.waitFor(() => expect(iframes().map((element) => element.src)).toEqual([second]));
    const shown = iframes()[0]!.contentWindow;
    expect(
      reports.filter((report) => report.source === shown).map((report) => report.y),
      "the next revision was uncovered before it took the reader's position",
    ).toContain(1200);
  });

  it("reopens a page where the reader left it after switching threads", async () => {
    const tall = '<div style="height:5000px">report</div>';
    using pages = (() => {
      const urls = [
        `${tall}<script>addEventListener("load",()=>scrollTo(0,1200))</script>`,
        tall,
        tall,
      ].map((body) =>
        URL.createObjectURL(new Blob([body + FILE_PREVIEW_SCROLL_SCRIPT], { type: "text/html" })),
      );
      return { urls, [Symbol.dispose]: () => urls.forEach((url) => URL.revokeObjectURL(url)) };
    })();
    const [first, second, other] = pages.urls as [string, string, string];
    const reports: Array<{ source: MessageEventSource | null; y: number }> = [];
    const onMessage = (event: MessageEvent) => {
      const scroll = readFilePreviewScroll(event.data);
      if (scroll !== undefined) reports.push({ source: event.source, y: scroll.y });
    };
    window.addEventListener("message", onMessage);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("message", onMessage) };
    // Each visit mints a new URL, so only the preview's position key identifies the file.
    const frame = (positionKey: string, src: string) => (
      <PreviewPositionKey key={src} value={positionKey}>
        <div className="flex h-75 w-100 flex-col">
          <BrowserDocumentFrame
            src={src}
            title="Report"
            pdf={false}
            documentKey={`${src}:1`}
            documentId={src}
          />
        </div>
      </PreviewPositionKey>
    );
    await using screen = await render(frame("thread-a:report.html", first));
    await vi.waitFor(() => expect(reports.map((report) => report.y)).toContain(1200));

    await screen.rerender(frame("thread-b:report.html", other));
    const iframe = () => screen.container.querySelector("iframe")!;
    await vi.waitFor(() => expect(iframe().src).toBe(other));
    await screen.rerender(frame("thread-a:report.html", second));
    await vi.waitFor(() => expect(iframe().src).toBe(second));
    const shown = iframe().contentWindow;
    await vi.waitFor(() =>
      expect(
        reports.filter((report) => report.source === shown).map((report) => report.y),
        "the reopened page started from the top",
      ).toContain(1200),
    );
  });

  it("opens the next revision where the reader left the page in a thread pop-out", async () => {
    const tall = '<div style="height:5000px">report</div>';
    using pages = (() => {
      const urls = [
        `${tall}<script>addEventListener("load",()=>scrollTo(0,1200))</script>`,
        tall,
      ].map((body) =>
        URL.createObjectURL(new Blob([body + FILE_PREVIEW_SCROLL_SCRIPT], { type: "text/html" })),
      );
      return { urls, [Symbol.dispose]: () => urls.forEach((url) => URL.revokeObjectURL(url)) };
    })();
    const [first, second] = pages.urls as [string, string];
    const popoutWindow = window.open("about:blank", "", "popup,width=400,height=300");
    if (popoutWindow === null) throw new Error("expected pop-out window to open");
    using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
    const reports: Array<{ source: MessageEventSource | null; y: number }> = [];
    const onMessage = (event: MessageEvent) => {
      const scroll = readFilePreviewScroll(event.data);
      if (scroll !== undefined) reports.push({ source: event.source, y: scroll.y });
    };
    popoutWindow.addEventListener("message", onMessage);
    using _listener = {
      [Symbol.dispose]: () => popoutWindow.removeEventListener("message", onMessage),
    };
    const frame = (revision: string, src: string) =>
      createPortal(
        <OwnerWindowContext value={popoutWindow}>
          <div
            style={{ display: "flex", flexDirection: "column", height: "300px", width: "400px" }}
          >
            <BrowserDocumentFrame
              src={src}
              title="Report"
              pdf={false}
              documentKey={`report:${revision}`}
              documentId="report"
            />
          </div>
        </OwnerWindowContext>,
        popoutWindow.document.body,
      );
    await using screen = await render(frame("1", first));
    const iframes = () => Array.from(popoutWindow.document.querySelectorAll("iframe"));
    await vi.waitFor(() => expect(reports.map((report) => report.y)).toContain(1200));

    await screen.rerender(frame("2", second));
    await vi.waitFor(() => expect(iframes().map((element) => element.src)).toEqual([second]));
    const shown = iframes()[0]!.contentWindow;
    expect(
      reports.filter((report) => report.source === shown).map((report) => report.y),
      "the next revision was uncovered before it took the reader's position",
    ).toContain(1200);
  });
});
