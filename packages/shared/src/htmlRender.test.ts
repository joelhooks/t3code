import * as NodeVM from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  validateHtmlRenderActions,
  createHtmlRenderReplyHandler,
  htmlRenderSettledMessage,
  readHtmlRenderReplyRequest,
  htmlRenderFitsPhone,
  htmlRenderFrameHeight,
  htmlRenderFitHeight,
  injectHtmlRenderBootstrap,
  readHtmlRenderImageRequest,
  readHtmlRenderLinkRequest,
} from "./htmlRender.ts";
import { compactDynamicToolOutput, htmlRenderFromToolItem } from "./toolOutput.ts";

const reference = { attachmentId: "thread-abc-123.html", title: "Chart", height: 420 };

describe("HTML card reply references", () => {
  const attachmentId =
    "mcp-138653a9-4c1b-4ad8-b212-312b0aeca222-a17e04cf-42f7-4e53-a76d-85df9088756a-html";
  const card = { cardId: "release", actionId: "ship" };
  const line = "[ref: release:ship]";
  const atLimit = "x".repeat(16_000 - line.length - 1);

  it.each([
    ["both IDs", card, attachmentId, "Yes", `Yes\n${line}`],
    ["card alone", { cardId: "release" }, attachmentId, "Yes", "Yes\n[ref: release]"],
    ["attachment alone", {}, attachmentId, "Yes", "Yes\n[ref: a17e04cf]"],
    [
      "invalid card ID",
      { ...card, cardId: "bad id" },
      attachmentId,
      "Yes",
      "Yes\n[ref: a17e04cf:ship]",
    ],
    ["action alone", { actionId: "ship" }, "legacy", "Yes", "Yes\n[ref: ship]"],
    ["no usable IDs", { actionId: "bad id" }, undefined, "Yes", "Yes"],
    ["existing line", card, undefined, `Yes\n${line}  \n`, `Yes\n${line}  \n`],
    ["existing line before a note", card, undefined, `Yes\n${line}\nNote`, `Yes\n${line}\nNote`],
    ["inline mention", card, undefined, `Yes ${line}`, `Yes ${line}\n${line}`],
    ["exact limit", card, undefined, atLimit, `${atLimit}\n${line}`],
    ["over limit", card, undefined, atLimit + "x", atLimit + "x"],
  ] as const)(
    "confirms and delivers the same text with %s",
    async (_, ids, attachment, text, expected) => {
      const confirm = vi.fn(async () => true);
      const apply = vi.fn(async () => true);
      const reply = await createHtmlRenderReplyHandler()(
        { id: 1, action: "send", text, ...ids },
        { attachmentId: attachment, available: () => true, confirm, apply },
      );
      expect(reply.result.ok).toBe(true);
      expect(confirm).toHaveBeenCalledWith(expected);
      expect(apply).toHaveBeenCalledWith(expected);
    },
  );

  it.each(["replace", "append"] as const)("leaves %s draft text intact", async (action) => {
    const text = "  Draft text\n";
    const confirm = vi.fn(async () => true);
    const apply = vi.fn(async () => true);
    await createHtmlRenderReplyHandler()(
      { id: 1, action, text, ...card },
      { attachmentId, available: () => true, confirm, apply },
    );
    expect(confirm).toHaveBeenCalledWith(text);
    expect(apply).toHaveBeenCalledWith(text);
  });
});

describe("htmlRenderFitsPhone", () => {
  it("requires at least one phone measurement", () => {
    expect(htmlRenderFitsPhone(reference)).toBe(false);
    expect(htmlRenderFitsPhone({ ...reference, heights: [] })).toBe(false);
    expect(htmlRenderFitsPhone({ ...reference, heights: [[521, 100]] })).toBe(false);
  });

  it("checks every phone width through 520 px and ignores wider overflow", () => {
    const fits = (width: number) =>
      htmlRenderFitsPhone({
        ...reference,
        heights: [
          [320, 500],
          [width, 900],
          [728, 800],
        ],
      });
    expect(fits(520)).toBe(false);
    expect(fits(521)).toBe(true);
  });

  it("compares whole pixels and rejects even one pixel beyond the frame", () => {
    const fits = (height: number) =>
      htmlRenderFitsPhone({
        ...reference,
        height: 800,
        heights: [
          [375, height],
          [728, 900],
        ],
      });
    expect(fits(800.49)).toBe(true);
    expect(fits(800.5)).toBe(false);
    expect(fits(801)).toBe(false);
  });

  it("allows phone expansion up to the frame cap when the desktop page fits", () => {
    const fits = (height: number) =>
      htmlRenderFitsPhone({
        ...reference,
        heights: [
          [430, height],
          [728, 400],
        ],
      });
    expect(fits(2000)).toBe(true);
    expect(fits(2001)).toBe(false);
  });
});

describe("htmlRenderFrameHeight", () => {
  const responsive = {
    attachmentId: "a",
    title: "Report",
    height: 600,
    heights: [
      [728, 350],
      [1000, 700],
      [1144, 250],
    ],
  } as const;

  it("preserves tall measurements through tool output while keeping scrolling frames capped", () => {
    const render = htmlRenderFromToolItem({
      toolName: "html_render",
      output: {
        htmlRender: {
          ...reference,
          height: 2000,
          heights: [
            [430, 7212],
            [520, 6156],
            [640, 5100],
            [728, 4572],
          ],
        },
      },
    })!;
    expect(htmlRenderFitHeight(render, 488)).toBe(6156);
    expect(htmlRenderFitHeight(render, 644)).toBe(5100);
    expect(htmlRenderFitHeight(render, 644, 5320)).toBe(5320);
    expect(htmlRenderFrameHeight(render, 488)).toBe(2000);
  });

  it("shows a card whole on a phone when the agent's height misses its last lines", () => {
    const card = {
      ...reference,
      height: 222,
      heights: [
        [320, 249],
        [375, 249],
        [728, 226],
      ],
    } as const;
    expect(htmlRenderFrameHeight(card, 342)).toBe(249);
  });

  it("uses the last measured height at and above the widest sampled width", () => {
    expect(
      [1143, 1144, 1145, 1300].map((width) => htmlRenderFrameHeight(responsive, width)),
    ).toEqual([700, 250, 250, 250]);
  });
});

describe("injectHtmlRenderBootstrap", () => {
  it("puts the theme ahead of the page's own head content", () => {
    const html =
      "<!doctype html><html><head><style>:root{--background:red}</style></head><body>x</body></html>";
    const injected = injectHtmlRenderBootstrap(html);
    const themeAt = injected.indexOf('<style id="t3-theme">');
    expect(themeAt).toBeGreaterThan(injected.indexOf("<head>"));
    expect(themeAt).toBeLessThan(injected.indexOf(":root{--background:red}"));
    expect(injected).toContain('<meta charset="utf-8">');
    expect(injected).toContain('name="viewport"');
  });

  it("wraps fragments without a head and keeps existing meta tags", () => {
    const fragment =
      '<meta charset="utf-8"><meta data-if="a<b" name="viewport" content="width=device-width"><p>hi</p>';
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.match(/charset/g)).toHaveLength(1);
    expect(injected.match(/name="viewport"/g)).toHaveLength(1);
    expect(injected.endsWith("<p>hi</p>")).toBe(true);
  });

  it.each(["<!-->", "<!--->", "<!-- x --!>"])(
    "finds the head and viewport after the comment %s",
    (comment) => {
      const html = `${comment}<html><head><meta name="viewport" content="width=1"></head><body><!-- --></body></html>`;
      const injected = injectHtmlRenderBootstrap(html);
      expect(injected.indexOf('<meta charset="utf-8">')).toBe(
        html.indexOf("<head>") + "<head>".length,
      );
      expect(injected.match(/name="viewport"/g)).toHaveLength(1);
    },
  );

  it("preserves large embedded data-URI images and card provenance attributes", () => {
    const dataUri = `data:image/png;base64,${"iVBORw0KGgo=".repeat(10_000)}`;
    const html = `<!doctype html><html><head><title>Preview</title></head><body><div data-t3-card-id="card-1"><img alt="Chart" src="${dataUri}"><button data-t3-send="Approve" data-t3-action-id="act-1">Approve</button></div></body></html>`;
    const injected = injectHtmlRenderBootstrap(html);
    const themeAt = injected.indexOf('<style id="t3-theme">');
    expect(themeAt).toBeGreaterThan(injected.indexOf("<head>"));
    expect(themeAt).toBeLessThan(injected.indexOf("</head>"));
    expect(injected).toContain("<script>");
    expect(injected).toContain(`src="${dataUri}"`);
    expect(injected).toContain('data-t3-card-id="card-1"');
    expect(injected).toContain('data-t3-send="Approve"');
  });
});

describe("HTML render replies", () => {
  it("decodes only bounded, nonblank thread requests with an id and a known mode", () => {
    const send = {
      jsonrpc: "2.0",
      id: 7,
      method: "t3/html-render/send-message",
      params: { text: " yes " },
    };
    const draft = { ...send, method: "t3/html-render/set-draft" };
    expect(readHtmlRenderReplyRequest(send)).toEqual({ id: 7, action: "send", text: "yes" });
    expect(readHtmlRenderReplyRequest(draft)).toEqual({ id: 7, action: "replace", text: " yes " });
    expect(
      readHtmlRenderReplyRequest({
        ...draft,
        params: {
          text: "",
          mode: "append",
          cardId: "card_1:a.b-2",
          actionId: "act-1",
          actionKind: "draft",
        },
      }),
    ).toEqual({
      id: 7,
      action: "append",
      text: "",
      cardId: "card_1:a.b-2",
      actionId: "act-1",
      actionKind: "draft",
    });
    expect(
      readHtmlRenderReplyRequest({
        ...send,
        params: {
          text: "Ship it",
          cardId: "free text prose not allowed",
          actionId: "a".repeat(65),
          actionKind: "approve everything",
        },
      }),
    ).toEqual({ id: 7, action: "send", text: "Ship it" });
    for (const invalid of [
      { ...send, jsonrpc: "1.0" },
      { ...send, id: null },
      { ...send, method: "ui/message" },
      { ...draft, params: { text: "x", mode: "send" } },
      { ...draft, params: { text: "", mode: "replace" } },
      { ...draft, params: { text: "   ", mode: "append" } },
      ...[null, 42, "", "  ", "a".repeat(16001)].map((text) => ({ ...send, params: { text } })),
    ])
      expect(readHtmlRenderReplyRequest(invalid)).toBeUndefined();
  });

  it("rechecks the host after confirmation and rejects overlapping or declined requests", async () => {
    const handle = createHtmlRenderReplyHandler();
    const request = { id: 1, action: "send", text: "answer" } as const;
    const approval = Promise.withResolvers<boolean>();
    let available = true;
    let sent = 0;
    const host = {
      available: () => available,
      confirm: () => approval.promise,
      apply: async () => {
        sent++;
        return true;
      },
    };
    const first = handle(request, host);
    expect((await handle(request, host)).result).toEqual({ ok: false, error: "busy" });
    available = false;
    approval.resolve(true);
    expect((await first).result).toEqual({ ok: false, error: "unavailable" });
    available = true;
    expect((await handle(request, { ...host, confirm: async () => false })).result).toEqual({
      ok: false,
      error: "declined",
    });
    expect(sent).toBe(0);
  });

  it("requires confirmation for all non-empty sends and draft writes (even with cardId), skipping only empty-append focus", async () => {
    const handle = createHtmlRenderReplyHandler();
    let confirms = 0;
    let applied = 0;
    const host = {
      available: () => true,
      confirm: async () => {
        confirms++;
        return true;
      },
      apply: async () => {
        applied++;
        return true;
      },
    };
    expect((await handle({ id: 1, action: "append", text: "" }, host)).result).toEqual({
      ok: true,
    });
    expect(confirms).toBe(0);
    expect(applied).toBe(1);

    expect(
      (
        await handle(
          { id: 2, action: "append", text: "Note: ", cardId: "dec-1", actionId: "note" },
          {
            ...host,
            confirm: async () => {
              confirms++;
              return false;
            },
          },
        )
      ).result,
    ).toEqual({ ok: false, error: "declined" });
    expect(confirms).toBe(1);
    expect(applied).toBe(1);

    expect(
      (
        await handle(
          { id: 21, action: "append", text: "Note: ", cardId: "dec-1", actionId: "note" },
          host,
        )
      ).result,
    ).toEqual({ ok: true });
    expect(confirms).toBe(2);
    expect(applied).toBe(2);

    expect(
      (
        await handle(
          { id: 3, action: "send", text: "Ship now", cardId: "dec-1", actionId: "ship" },
          {
            ...host,
            confirm: async () => {
              confirms++;
              return false;
            },
          },
        )
      ).result,
    ).toEqual({ ok: false, error: "declined" });
    expect(confirms).toBe(3);
    expect(applied).toBe(2);

    expect(
      (
        await handle(
          { id: 4, action: "send", text: "Ship now", cardId: "dec-1", actionId: "ship" },
          host,
        )
      ).result,
    ).toEqual({ ok: true });
    expect(
      (
        await handle(
          { id: 5, action: "replace", text: "overwrite", cardId: "dec-1", actionId: "replace" },
          host,
        )
      ).result,
    ).toEqual({ ok: true });
    expect((await handle({ id: 6, action: "append", text: "more" }, host)).result).toEqual({
      ok: true,
    });
    expect((await handle({ id: 7, action: "replace", text: "new" }, host)).result).toEqual({
      ok: true,
    });
    expect((await handle({ id: 8, action: "send", text: "go" }, host)).result).toEqual({
      ok: true,
    });
    expect(confirms).toBe(8);
    expect(applied).toBe(7);
  });

  function loadPage(native: boolean, options?: { readonly deferResponses?: boolean }) {
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const emit = (type: string, event: unknown) => {
      for (const listener of listeners.get(type) ?? []) listener(event);
    };
    const requests: Array<{ id: string; method: string; params: Record<string, unknown> }> = [];
    const activation = { isActive: true };
    const respond = (id: string, result: { ok: boolean; error?: string }) => {
      emit("message", {
        source: {},
        data: { jsonrpc: "2.0", id, result: { ok: false } },
      });
      emit("message", {
        source: page.parent,
        data: { jsonrpc: "2.0", id, result },
      });
    };
    const postMessage = (message: {
      id: string;
      method: string;
      params: Record<string, unknown>;
    }) => {
      requests.push(message);
      if (!options?.deferResponses) respond(message.id, { ok: true });
    };
    const page = {
      parent: {} as unknown,
      ReactNativeWebView: { postMessage: (data: string) => postMessage(JSON.parse(data)) },
      CustomEvent,
      addEventListener(type: string, listener: (event: unknown) => void) {
        listeners.set(type, [...(listeners.get(type) ?? []), listener]);
      },
    };
    page.parent = native ? page : { postMessage };
    const mockDocument: {
      body?: unknown;
      getElementById: () => Record<string, unknown>;
      addEventListener: () => void;
      querySelectorAll: (selector: string) => unknown[];
    } = {
      getElementById: () => ({}),
      addEventListener: () => {},
      querySelectorAll: () => [],
    };
    const script = injectHtmlRenderBootstrap("").match(/<script>(.*?)<\/script>/s)![1]!;
    NodeVM.runInNewContext(script, {
      window: page,
      document: mockDocument,
      location: { hash: "" },
      navigator: native ? {} : { userActivation: activation },
      CustomEvent,
      performance,
      setTimeout,
      clearTimeout,
    });
    const api = (
      page as typeof page & {
        t3: {
          send: (text: string, options?: Record<string, unknown>) => Promise<unknown>;
          draft: (text: string, options?: Record<string, unknown>) => Promise<unknown>;
        };
      }
    ).t3;
    interface MockElement {
      readonly tagName: string;
      disabled: boolean;
      readonly attrs: Record<string, string>;
      readonly children: MockElement[];
      readonly events: CustomEvent[];
      readonly matches: (selector: string) => boolean;
      readonly closest: (selector: string) => MockElement | null;
      readonly querySelectorAll: (selector: string) => MockElement[];
      readonly textContent: string;
      readonly getAttribute: (key: string) => string | null;
      readonly setAttribute: (key: string, value: string) => void;
      readonly removeAttribute: (key: string) => void;
      readonly dispatchEvent: (event: CustomEvent) => boolean;
    }
    const allElements: MockElement[] = [];
    const matchSelector = (attrs: Record<string, string>, selector: string) => {
      if (selector === "[data-t3-card-id]") return "data-t3-card-id" in attrs;
      if (selector === "[data-t3-send]") return "data-t3-send" in attrs;
      if (selector === "[data-t3-draft]") return "data-t3-draft" in attrs;
      return "data-t3-send" in attrs || "data-t3-draft" in attrs;
    };
    const collectDescendants = (root: MockElement, selector: string): MockElement[] => {
      const results: MockElement[] = [];
      for (const child of root.children) {
        if (child.matches(selector)) results.push(child);
        results.push(...collectDescendants(child, selector));
      }
      return results;
    };
    function makeElement(
      attributes: Record<string, string>,
      parent?: MockElement,
      tagName = "BUTTON",
    ): MockElement {
      const attrs = { ...attributes };
      const events: CustomEvent[] = [];
      const children: MockElement[] = [];
      const element: MockElement = {
        tagName,
        disabled: false,
        attrs,
        children,
        events,
        matches: (selector: string) => matchSelector(attrs, selector),
        closest: (selector: string) => {
          if (element.matches(selector)) return element;
          return parent?.closest(selector) ?? null;
        },
        querySelectorAll: (selector: string) => collectDescendants(element, selector),
        textContent: "  yes  ",
        getAttribute: (key: string) => (key in attrs ? attrs[key]! : null),
        setAttribute: (key: string, value: string) => {
          attrs[key] = value;
        },
        removeAttribute: (key: string) => {
          delete attrs[key];
        },
        dispatchEvent: (event: CustomEvent) => {
          events.push(event);
          return true;
        },
      };
      if (parent) parent.children.push(element);
      allElements.push(element);
      return element;
    }
    const body = makeElement({}, undefined, "BODY");
    mockDocument.body = body;
    mockDocument.querySelectorAll = (selector: string) =>
      allElements.filter((element) => element.matches(selector));
    function click(
      isTrusted: boolean,
      attributes: Record<string, string> = {},
      parentAttributes?: Record<string, string>,
    ) {
      const card = parentAttributes ? makeElement(parentAttributes) : undefined;
      const control = makeElement(attributes, card);
      const event = {
        isTrusted,
        eventPhase: 1,
        composedPath: () => (card ? [control, card] : [control]),
        preventDefault: () => {},
      };
      emit("click", event);
      return Object.assign(event, { control, card });
    }
    function clickControl(
      isTrusted: boolean,
      control: ReturnType<typeof makeElement>,
      card?: ReturnType<typeof makeElement>,
    ) {
      const event = {
        isTrusted,
        eventPhase: 1,
        composedPath: () => (card ? [control, card] : [control]),
        preventDefault: () => {},
      };
      emit("click", event);
      return event;
    }
    function hydrate(
      settled: Parameters<typeof htmlRenderSettledMessage>[0],
      sourceOverride?: unknown,
    ) {
      const source = sourceOverride === undefined ? page.parent : sourceOverride;
      emit("message", { source, data: htmlRenderSettledMessage(settled) });
    }
    return {
      api,
      body,
      requests,
      activation,
      click,
      clickControl,
      makeElement,
      respond,
      hydrate,
      emit,
    };
  }

  it.each([false, true])(
    "guards script calls and settles only the parent's reply (native=%s)",
    async (native) => {
      const { api, requests, activation, click } = loadPage(native);
      const denied = { ok: false, error: "user-gesture-required" };
      expect(Object.isFrozen(api)).toBe(true);
      await expect(api.send("on load")).resolves.toEqual(denied);
      click(false, { "data-t3-send": "synthetic" });
      await expect(api.draft("synthetic")).resolves.toEqual(denied);
      const event = click(true);
      await expect(api.send(" ")).resolves.toEqual({ ok: false, error: "invalid-text" });
      await expect(api.send("x".repeat(16001))).resolves.toEqual({
        ok: false,
        error: "invalid-text",
      });
      await expect(
        api.draft(" more", {
          mode: "append",
          cardId: "card-1",
          actionId: "opt:a",
          actionKind: "draft",
        }),
      ).resolves.toEqual({ ok: true });
      await expect(
        api.send("go", {
          cardId: "free prose should be dropped",
          actionId: "bad id",
          actionKind: "unknown",
        }),
      ).resolves.toEqual({ ok: true });
      activation.isActive = false;
      if (!native) await expect(api.send("inactive")).resolves.toEqual(denied);
      event.eventPhase = 0;
      activation.isActive = true;
      await expect(api.send("timer")).resolves.toEqual(denied);
      expect(requests.map(readHtmlRenderReplyRequest)).toEqual([
        {
          id: "t3-reply-1",
          action: "append",
          text: " more",
          cardId: "card-1",
          actionId: "opt:a",
          actionKind: "draft",
        },
        { id: "t3-reply-2", action: "send", text: "go" },
      ]);
    },
  );

  it("routes declarative clicks with ancestor card metadata, draft mode, and empty-append focus", () => {
    const { requests, click } = loadPage(true);
    click(true, { "data-t3-send": "" });
    click(
      true,
      {
        "data-t3-send": "choose",
        "data-t3-action-id": "opt.1",
        "data-t3-action-kind": "approve",
      },
      { "data-t3-card-id": "card_42" },
    );
    click(true, { "data-t3-draft": "review" });
    click(true, { "data-t3-draft": "" });
    click(
      true,
      {
        "data-t3-draft": "",
        "data-t3-draft-mode": "append",
        "data-t3-action-id": "focus-composer",
        "data-t3-action-kind": "draft",
      },
      { "data-t3-card-id": "card_42" },
    );
    expect(requests.map(readHtmlRenderReplyRequest)).toEqual([
      { id: "t3-reply-1", action: "send", text: "yes" },
      {
        id: "t3-reply-2",
        action: "send",
        text: "choose",
        cardId: "card_42",
        actionId: "opt.1",
        actionKind: "approve",
      },
      { id: "t3-reply-3", action: "replace", text: "review" },
      {
        id: "t3-reply-4",
        action: "append",
        text: "",
        cardId: "card_42",
        actionId: "focus-composer",
        actionKind: "draft",
      },
    ]);
  });

  it("tracks pending, sent/drafted, and card responded states, guards duplicate clicks, and cleans up on failure", async () => {
    const { requests, clickControl, makeElement, respond } = loadPage(false, {
      deferResponses: true,
    });
    const card = makeElement({ "data-t3-card-id": "triage:1" });
    const sendButton = makeElement(
      {
        "data-t3-send": "Approve",
        "data-t3-action-id": "approve-btn",
        "data-t3-action-kind": "approve",
      },
      card,
    );
    clickControl(true, sendButton, card);
    expect(sendButton.getAttribute("data-t3-state")).toBe("pending");
    expect(sendButton.getAttribute("aria-busy")).toBe("true");
    expect(sendButton.getAttribute("data-t3-mark")).toBe("pending");
    // Duplicate click while pending must be ignored.
    clickControl(true, sendButton, card);
    expect(requests).toHaveLength(1);

    const flushMicrotasks = async () => {
      for (let tick = 0; tick < 4; tick += 1) await Promise.resolve();
    };

    // Decline clears pending state so user can retry.
    respond(requests[0]!.id, { ok: false, error: "declined" });
    await flushMicrotasks();
    expect(sendButton.getAttribute("data-t3-state")).toBeNull();
    expect(sendButton.getAttribute("data-t3-mark")).toBeNull();
    expect(sendButton.getAttribute("aria-busy")).toBeNull();
    expect(card.getAttribute("data-t3-card-state")).toBeNull();
    expect(sendButton.events.at(-1)?.type).toBe("t3:reply-result");
    expect(sendButton.events.at(-1)?.detail).toEqual({
      ok: false,
      action: "send",
      cardId: "triage:1",
      actionId: "approve-btn",
      actionKind: "approve",
      error: "declined",
    });

    // Retry succeeds -> sent + card responded.
    clickControl(true, sendButton, card);
    expect(requests).toHaveLength(2);
    respond(requests[1]!.id, { ok: true });
    await flushMicrotasks();
    expect(sendButton.getAttribute("data-t3-state")).toBe("sent");
    expect(sendButton.getAttribute("data-t3-mark")).toBe("sent");
    expect(sendButton.getAttribute("aria-busy")).toBeNull();
    expect(card.getAttribute("data-t3-card-state")).toBe("responded");
    expect(sendButton.events.at(-1)?.detail).toEqual({
      ok: true,
      action: "send",
      cardId: "triage:1",
      actionId: "approve-btn",
      actionKind: "approve",
    });

    // Draft button marks drafted and does not mark the card responded.
    const draftCard = makeElement({ "data-t3-card-id": "triage:2" });
    const draftButton = makeElement(
      {
        "data-t3-draft": "",
        "data-t3-draft-mode": "append",
        "data-t3-action-id": "dictate",
        "data-t3-action-kind": "draft",
      },
      draftCard,
    );
    clickControl(true, draftButton, draftCard);
    expect(draftButton.getAttribute("data-t3-state")).toBe("pending");
    respond(requests[2]!.id, { ok: true });
    await flushMicrotasks();
    expect(draftButton.getAttribute("data-t3-state")).toBe("drafted");
    expect(draftButton.getAttribute("aria-busy")).toBeNull();
    expect(draftCard.getAttribute("data-t3-card-state")).toBeNull();
    expect(draftButton.events.at(-1)?.detail).toEqual({
      ok: true,
      action: "append",
      cardId: "triage:2",
      actionId: "dictate",
      actionKind: "draft",
    });
  });

  it("keeps a tapped control busy until the host answers, however late", async () => {
    vi.useFakeTimers();
    try {
      const { requests, clickControl, makeElement, respond } = loadPage(true, {
        deferResponses: true,
      });
      const control = makeElement({ "data-t3-send": "Approve" });
      clickControl(true, control);
      await vi.advanceTimersByTimeAsync(3_600_000);
      clickControl(true, control);
      expect(control.getAttribute("data-t3-state")).toBe("pending");
      expect(requests).toHaveLength(1);
      respond(requests[0]!.id, { ok: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(control.getAttribute("data-t3-state")).toBe("sent");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    "hydrates settled cards via t3/hydrateSettled, locks sends, preserves drafts, and dispatches hydrated t3:reply-result (native=%s)",
    (native) => {
      const { requests, clickControl, makeElement, hydrate } = loadPage(native);
      const cardA = makeElement({ "data-t3-card-id": "card-a" }, undefined, "DIV");
      const approveBtn = makeElement(
        {
          "data-t3-send": "Approve",
          "data-t3-action-id": "approve-1",
          "data-t3-action-kind": "approve",
        },
        cardA,
        "BUTTON",
      );
      const rejectBtn = makeElement(
        {
          "data-t3-send": "Reject",
          "data-t3-action-id": "reject-1",
          "data-t3-action-kind": "reject",
        },
        cardA,
        "BUTTON",
      );
      const draftBtn = makeElement(
        {
          "data-t3-draft": "Follow-up note",
          "data-t3-action-id": "note-1",
          "data-t3-action-kind": "draft",
        },
        cardA,
        "BUTTON",
      );
      const cardB = makeElement({ "data-t3-card-id": "card-b" }, undefined, "DIV");
      const otherBtn = makeElement(
        {
          "data-t3-send": "Other card",
          "data-t3-action-id": "other-1",
        },
        cardB,
        "BUTTON",
      );

      // Untrusted source must be ignored.
      hydrate({ cardId: "card-a", actionId: "approve-1", actionKind: "approve" }, {});
      expect(cardA.getAttribute("data-t3-card-settled")).toBeNull();

      // Host hydration settles cardA only (also verify null source works on native MessageEvent).
      hydrate(
        {
          cardId: "card-a",
          actionId: "approve-1",
          actionKind: "approve",
          sentAt: "2026-12-23T18:00:00.000Z",
        },
        native ? null : undefined,
      );

      expect(cardA.getAttribute("data-t3-card-state")).toBe("responded");
      expect(cardA.getAttribute("data-t3-card-settled")).toBe("true");
      expect(approveBtn.getAttribute("data-t3-state")).toBe("sent");
      expect(approveBtn.getAttribute("aria-disabled")).toBe("true");
      expect(approveBtn.disabled).toBe(true);
      expect(rejectBtn.getAttribute("data-t3-state")).toBe("settled-other");
      expect(rejectBtn.getAttribute("aria-disabled")).toBe("true");
      expect(rejectBtn.disabled).toBe(true);
      expect(approveBtn.events).toHaveLength(1);
      expect(approveBtn.events[0]?.type).toBe("t3:reply-result");
      expect(approveBtn.events[0]?.detail).toEqual({
        ok: true,
        action: "send",
        hydrated: true,
        cardId: "card-a",
        actionId: "approve-1",
        actionKind: "approve",
      });

      // Duplicate hydration is idempotent.
      hydrate({ cardId: "card-a", actionId: "approve-1", actionKind: "approve" });
      expect(approveBtn.events).toHaveLength(1);

      // Re-clicking either send control on the settled card is blocked.
      clickControl(true, approveBtn, cardA);
      clickControl(true, rejectBtn, cardA);
      expect(requests).toHaveLength(0);

      // Draft controls stay active on the settled card.
      expect(draftBtn.disabled).toBe(false);
      expect(draftBtn.getAttribute("aria-disabled")).toBeNull();
      clickControl(true, draftBtn, cardA);
      expect(requests).toHaveLength(1);
      expect(readHtmlRenderReplyRequest(requests[0])).toEqual({
        id: "t3-reply-1",
        action: "replace",
        text: "Follow-up note",
        cardId: "card-a",
        actionId: "note-1",
        actionKind: "draft",
      });

      // Unrelated cardB remains live and clickable.
      expect(cardB.getAttribute("data-t3-card-settled")).toBeNull();
      expect(otherBtn.disabled).toBe(false);
      clickControl(true, otherBtn, cardB);
      expect(requests).toHaveLength(2);
    },
  );

  it("falls back to document.body and actionKind when hydrating cards without explicit cardId", () => {
    const { body, requests, clickControl, makeElement, hydrate } = loadPage(false);
    const approveBtn = makeElement(
      { "data-t3-send": "Approve", "data-t3-action-kind": "approve" },
      body,
      "BUTTON",
    );
    const skipBtn = makeElement(
      { "data-t3-send": "Skip", "data-t3-action-kind": "skip" },
      body,
      "BUTTON",
    );

    hydrate({ actionKind: "approve", sentAt: "2026-12-23T18:00:00.000Z" });

    expect(body.getAttribute("data-t3-card-state")).toBe("responded");
    expect(body.getAttribute("data-t3-card-settled")).toBe("true");
    expect(approveBtn.getAttribute("data-t3-state")).toBe("sent");
    expect(skipBtn.getAttribute("data-t3-state")).toBe("settled-other");
    expect(approveBtn.events[0]?.detail).toEqual({
      ok: true,
      action: "send",
      hydrated: true,
      actionKind: "approve",
    });

    clickControl(true, approveBtn);
    clickControl(true, skipBtn);
    expect(requests).toHaveLength(0);
  });
});

describe("readHtmlRenderLinkRequest", () => {
  it("accepts only http(s) URLs in an MCP Apps ui/open-link request", () => {
    const link = (url: unknown, modifiers = {}) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/open-link",
      params: { url, ...modifiers },
    });
    expect(readHtmlRenderLinkRequest(link("https://example.com/a"))).toEqual({
      id: 1,
      url: "https://example.com/a",
      metaKey: false,
      ctrlKey: false,
    });
    expect(
      readHtmlRenderLinkRequest(link("https://example.com/a", { metaKey: true, ctrlKey: "yes" })),
    ).toEqual({ id: 1, url: "https://example.com/a", metaKey: true, ctrlKey: false });
    expect(readHtmlRenderLinkRequest(link("javascript:alert(1)"))).toBeUndefined();
    expect(readHtmlRenderLinkRequest(link("file:///etc/passwd"))).toBeUndefined();
    expect(
      readHtmlRenderLinkRequest({
        jsonrpc: "2.0",
        method: "ui/open-link",
        params: { url: "https://example.com" },
      }),
    ).toBeUndefined();
    expect(
      readHtmlRenderLinkRequest({ type: "t3-html-render-link", url: "https://example.com" }),
    ).toBeUndefined();
  });
});

describe("readHtmlRenderImageRequest", () => {
  it("accepts http(s) and inline image URLs in an open-image notification", () => {
    const image = (params: unknown) => ({
      jsonrpc: "2.0",
      method: "t3/notifications/open-image",
      params,
    });
    expect(
      readHtmlRenderImageRequest(image({ src: "data:image/png;base64,AA", name: " Chart " })),
    ).toEqual({ images: [{ src: "data:image/png;base64,AA", name: "Chart" }], index: 0 });
    expect(readHtmlRenderImageRequest(image({ src: "https://example.com/a.png" }))).toEqual({
      images: [{ src: "https://example.com/a.png", name: "Image" }],
      index: 0,
    });
    const boundaryImage = readHtmlRenderImageRequest(
      image({ src: "https://example.com/a.png", name: "a".repeat(199) + "😀" }),
    );
    expect(boundaryImage?.images[0]?.name.isWellFormed()).toBe(true);
    expect(boundaryImage?.images[0]?.name).toBe("a".repeat(199));
    const modifiedEmoji = readHtmlRenderImageRequest(
      image({ src: "https://example.com/a.png", name: "a".repeat(197) + "👍🏽" }),
    );
    expect(modifiedEmoji?.images[0]?.name).toBe("a".repeat(197));
    expect(readHtmlRenderImageRequest(image({ src: "javascript:alert(1)" }))).toBeUndefined();
    expect(readHtmlRenderImageRequest(image({ src: "data:text/html,<p>" }))).toBeUndefined();
    expect(readHtmlRenderImageRequest(image({ src: "blob:null/1" }))).toBeUndefined();
  });

  it("opens an image the page rendered from an octet-stream data URL", () => {
    const src = "data:application/octet-stream;base64,/9j/4AAQSkZJRg==";
    expect(
      readHtmlRenderImageRequest({
        jsonrpc: "2.0",
        method: "t3/notifications/open-image",
        params: { src, name: "Photo", images: [{ src, name: "Photo" }], index: 0 },
      }),
    ).toEqual({ images: [{ src, name: "Photo" }], index: 0 });
    for (const generic of ["data:binary/octet-stream;base64,AA", "data:;base64,AA"]) {
      expect(
        readHtmlRenderImageRequest({
          jsonrpc: "2.0",
          method: "t3/notifications/open-image",
          params: { src: generic },
        }),
      ).toEqual({ images: [{ src: generic, name: "Image" }], index: 0 });
    }
  });
});

describe("htmlRenderFromToolItem", () => {
  const result = { htmlRender: reference, message: "Rendered above your reply." };

  it("reads the reference from each provider's result envelope", () => {
    for (const [toolName, output] of [
      ["mcp__t3-code__html_render", [{ type: "text", text: JSON.stringify(result) }]],
      ["t3-code.html_render", { structuredContent: result, content: [] }],
      ["t3-code-thread_1_html_render", JSON.stringify(result)],
      ["html_render", result],
      // OpenCode 2 Code Mode reports a script's nested html_render call as one `execute` item.
      ["execute", JSON.stringify(result)],
      // Antigravity runs the `acp-mcp-call` terminal fallback and wraps its stdout.
      [
        "t3-code.html_render",
        {
          output: `Created At: 2026-11-19T02:54:02Z\nCompleted At: 2026-11-19T02:54:02Z\nCommand exited with code 0.\n\nCommand output:\n${JSON.stringify({ content: [], structuredContent: result, isError: false })}\r\n`,
          exit_code: 0,
        },
      ],
    ] as const) {
      expect(htmlRenderFromToolItem({ toolName, output })).toEqual(reference);
    }
  });
});

describe("native HTML actions", () => {
  it("accepts only distinct verbatim ASCII labels", () => {
    for (const labels of [
      [],
      ["A", "B", "C", "D", "E"],
      ["A", "a"],
      ...[
        "",
        " ",
        " a",
        "a ",
        "a  b",
        "a".repeat(61),
        "a\n",
        "a\t",
        "a\x7f",
        "a\u0000",
        "aא",
        "aش",
        "a\u202e",
        "a\u200b",
        "aа",
        "a\u00a0b",
        "a💡",
        "/go",
        "$go",
        "@go",
        "!go",
        "#go",
      ].map((label) => [label]),
    ]) {
      expect(validateHtmlRenderActions(labels), JSON.stringify(labels)).toBeDefined();
    }
    expect(
      validateHtmlRenderActions([
        "A".repeat(60),
        "1 more",
        "Read [details](url)",
        "Open https://example.org",
      ]),
    ).toBeUndefined();
  });
  it("keeps large HTML pages and discards tool-supplied buttons across repeated compaction", () => {
    const page = {
      ...reference,
      cardRef: "12de34ab",
      actions: ["Save all changes", "Skip changes"],
    };
    const compact = compactDynamicToolOutput({ htmlRender: page, sentMessage: "界".repeat(4000) });
    expect(compactDynamicToolOutput(compact)?.htmlRender).toEqual(reference);
    expect(compact?.sentMessage).toBe("界".repeat(4000));
    expect(new TextEncoder().encode(JSON.stringify(compact)).length).toBeGreaterThan(8192);
  });
});
