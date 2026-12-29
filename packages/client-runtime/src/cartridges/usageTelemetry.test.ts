import { recordNativeHtmlCardTap } from "../htmlCardActions.ts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  classifyScrollOffsetBucket,
  createUsageTelemetryBuffer,
  isUsageTelemetryActive,
  recordBackButtonTap,
  recordHtmlCardAction,
  recordPostTransitionInteraction,
  recordQuestionAnswer,
  recordRenderError,
  recordSplashBackstop,
  recordTransitionLand,
  startUsageTelemetry,
} from "./usageTelemetry.ts";

const options = {
  url: "https://example.invalid/usage",
  surface: "web",
  deviceClass: "desktop",
  homeThreadId: () => "local:home",
} as const;
const ref = { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("home") };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("private usage telemetry", () => {
  it("never subscribes, reads preferences or sends without a collector", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const config = { ...options, url: null, homeThreadId: vi.fn() };
    const subscribe = vi.fn();
    startUsageTelemetry(config, subscribe)();
    const buffer = createUsageTelemetryBuffer(config);
    buffer.record("thread_open", ref);
    await buffer.flush();
    expect(subscribe).not.toHaveBeenCalled();
    expect(config.homeThreadId).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends only structural fields and labels Home opens, jumps and card actions", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response());
    vi.stubGlobal("fetch", fetch);
    const buffer = createUsageTelemetryBuffer(options);
    const withContent = { ...ref, text: "never transmitted" };
    buffer.record("thread_open", withContent);
    buffer.record("html_card_action", withContent, "append");
    buffer.record("thread_open", { ...ref, threadId: ThreadId.make("next") });
    await buffer.flush();
    const body = String(fetch.mock.calls[0]![1]!.body);
    expect(body).not.toContain(withContent.text);
    expect(JSON.parse(body)).toMatchObject({
      kind: "usage",
      events: [
        {
          id: 1,
          event: "home_thread_open",
          threadId: "home",
          isHomeThread: true,
          at: expect.any(String),
          localHour: expect.any(Number),
          timeZone: expect.any(String),
        },
        { id: 2, event: "html_card_action", actionDetail: "append" },
        { id: 3, event: "thread_jump", isHomeThread: false },
        { id: 4, event: "thread_open", threadId: "next" },
      ],
    });
    buffer.stop();
  });

  it("aborts a stalled mobile post and retries with build metadata and header-only authorization", async () => {
    vi.useFakeTimers();
    const send = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementationOnce(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("timeout")));
          }),
      )
      .mockResolvedValue(new Response());
    const buffer = createUsageTelemetryBuffer({
      ...options,
      fetch: send,
      token: "test-only",
      surface: "ios",
      deviceClass: "tablet",
      appVersion: "1",
      build: "2",
    });
    buffer.record("turn_send", ref);
    await vi.advanceTimersByTimeAsync(3500);
    expect(send.mock.calls[0]![1]!.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    const post = send.mock.calls[1]![1]!;
    expect(post.headers).toMatchObject({ authorization: "Bearer test-only" });
    expect(String(post.body)).not.toContain("test-only");
    expect(JSON.parse(String(post.body))).toMatchObject({
      kind: "usage",
      appVersion: "1",
      build: "2",
      events: [{ id: 1, event: "turn_send", surface: "ios", deviceClass: "tablet" }],
    });
    buffer.stop();
  });

  it("bounds offline retries and preserves new events when the queue overflows during a send", async () => {
    vi.useFakeTimers();
    const pending = Promise.withResolvers<Response>();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(new Response());
    vi.stubGlobal("fetch", fetch);
    const buffer = createUsageTelemetryBuffer(options);
    for (let i = 0; i < 101; i++) buffer.record("app_foreground");
    await vi.advanceTimersByTimeAsync(500);
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetch).toHaveBeenCalledTimes(2);
    const batch = JSON.parse(String(fetch.mock.calls[1]![1]!.body));
    // The receiver keeps only fifty events of an upload.
    expect(batch.events).toHaveLength(50);
    expect(batch.events[0].id).toBe(2);
    buffer.record("approval_respond", ref);
    pending.resolve(new Response());
    await vi.advanceTimersByTimeAsync(500);
    const rest = fetch.mock.calls.slice(2).map(([, init]) => JSON.parse(String(init!.body)).events);
    expect(rest.map((events) => events.length)).toEqual([50, 1]);
    expect(rest[0][0].id).toBe(52);
    expect(rest[1]).toMatchObject([{ id: 102, event: "approval_respond" }]);
    buffer.stop();
  });

  it("sends only the five structural question fields and the usage envelope", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response());
    const stop = startUsageTelemetry(
      { ...options, surface: "ios", deviceClass: "phone", fetch },
      () => () => {},
    );
    try {
      const detail = {
        sentBy: "option",
        optionTaps: 2,
        choiceSet: true,
        elapsedMs: 870,
        optionCount: 3,
        question: "Private question",
        label: "Private option",
        answer: "Private text",
        threadId: "private",
      } as const;
      recordQuestionAnswer(detail);
      // @ts-expect-error Unexpected runtime data must not escape through the enum.
      recordQuestionAnswer({ ...detail, sentBy: "Private text" });
      recordQuestionAnswer({ ...detail, elapsedMs: Number.NaN });
      await vi.advanceTimersByTimeAsync(500);
      const body = JSON.parse(String(fetch.mock.calls[0]![1]!.body));
      expect(body.events).toEqual([
        expect.objectContaining({ event: "app_foreground" }),
        {
          id: 2,
          at: expect.any(String),
          surface: "ios",
          deviceClass: "phone",
          localHour: expect.any(Number),
          timeZone: expect.any(String),
          event: "question_answer",
          sentBy: "option",
          optionTaps: 2,
          choiceSet: true,
          elapsedMs: 870,
          optionCount: 3,
        },
      ]);
    } finally {
      stop();
    }
  });

  it("counts a native tap by card ref and button number without its label", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response());
    const stop = startUsageTelemetry({ ...options, fetch }, () => () => {});
    try {
      recordNativeHtmlCardTap(ref, {
        attachmentId: "file-html",
        cardRef: "abcdef12",
        actionIndex: 2,
        label: "Save the file",
      });
      await vi.advanceTimersByTimeAsync(500);
      const body = String(fetch.mock.calls[0]![1]!.body);
      expect(body).not.toContain("Save the file");
      expect(body).not.toContain("file-html");
      expect(JSON.parse(body).events).toMatchObject([
        { event: "app_foreground" },
        {
          event: "html_card_action",
          actionDetail: "send",
          cardId: "abcdef12",
          actionId: "2",
          actionKind: "tap",
        },
      ]);
    } finally {
      stop();
    }
  });

  it("emits opaque card metadata on html_card_action and drops invalid or prose identifiers", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response());
    vi.stubGlobal("fetch", fetch);
    const stop = startUsageTelemetry(options, () => () => {});
    recordHtmlCardAction(ref, "send", {
      cardId: "card_1:v2.a-b",
      actionId: "opt-approve",
      actionKind: "approve",
    });
    recordHtmlCardAction(ref, "append", {
      cardId: "free text prose that must never leak",
      actionId: "x".repeat(65),
      actionKind: "not-a-kind",
    });
    const buffer = createUsageTelemetryBuffer(options);
    buffer.record("html_card_action", ref, "replace", {
      cardId: "card_2",
      actionId: "edit:1",
      actionKind: "draft",
    });
    buffer.record("html_card_action", ref, "send", {
      cardId: "has spaces",
      actionId: "bad/slash",
      actionKind: "send prose",
    });
    await buffer.flush();
    const raw = String(fetch.mock.calls[0]![1]!.body);
    expect(raw).not.toContain("has spaces");
    expect(raw).not.toContain("bad/slash");
    expect(raw).not.toContain("send prose");
    const parsed = JSON.parse(raw) as { events: Array<Record<string, unknown>> };
    expect(parsed.events[0]).toMatchObject({
      event: "html_card_action",
      actionDetail: "replace",
      cardId: "card_2",
      actionId: "edit:1",
      actionKind: "draft",
    });
    expect(parsed.events[1]).toMatchObject({
      event: "html_card_action",
      actionDetail: "send",
    });
    expect(parsed.events[1]).not.toHaveProperty("cardId");
    expect(parsed.events[1]).not.toHaveProperty("actionId");
    expect(parsed.events[1]).not.toHaveProperty("actionKind");
    buffer.stop();
    stop();
  });

  it("sanitizes render_error codes and never transmits message prose, stacks, or paths", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response());
    vi.stubGlobal("fetch", fetch);
    const buffer = createUsageTelemetryBuffer(options);

    const typeErr = new TypeError("Cannot read secret token at /workspace/private/app.tsx:42");
    const codedErr = Object.assign(new Error("user@example.com failed in /var/secret"), {
      code: "ERR_BUNDLE_LOAD",
    });
    const tamperedNameErr = Object.assign(new Error("sensitive prose"), {
      name: "TypeError: /workspace/private/secret.ts\n  at render (file.ts:10)",
    });
    const hostileErr = {
      get name() {
        throw new Error("getter exploded with secret");
      },
    };

    buffer.recordRenderError("root_nav", typeErr);
    buffer.recordRenderError("startup", codedErr);
    buffer.recordRenderError("screen", tamperedNameErr);
    buffer.recordRenderError("pane", "StartupLoadError");
    buffer.recordRenderError("screen", "TypeError: /workspace/private/secret.ts:10");
    buffer.recordRenderError("startup", "A".repeat(80));
    buffer.recordRenderError("screen", hostileErr);
    buffer.recordRenderError("screen", { name: "prose with spaces" });
    buffer.recordRenderError("invalid_boundary" as never, typeErr);

    await buffer.flush();
    const raw = String(fetch.mock.calls[0]![1]!.body);
    expect(raw).not.toContain("/workspace/private");
    expect(raw).not.toContain("user@example.com");
    expect(raw).not.toContain("sensitive prose");
    expect(raw).not.toContain("secret token");
    expect(raw).not.toContain("getter exploded");
    expect(raw).not.toContain("prose with spaces");

    const parsed = JSON.parse(raw) as { events: Array<Record<string, unknown>> };
    expect(
      parsed.events.map(({ event, boundary, errorCode }) => ({ event, boundary, errorCode })),
    ).toEqual([
      { event: "render_error", boundary: "root_nav", errorCode: "TypeError" },
      { event: "render_error", boundary: "startup", errorCode: "ERR_BUNDLE_LOAD" },
      { event: "render_error", boundary: "screen", errorCode: "Error" },
      { event: "render_error", boundary: "pane", errorCode: "StartupLoadError" },
      { event: "render_error", boundary: "screen", errorCode: "UnknownError" },
      { event: "render_error", boundary: "startup", errorCode: "A".repeat(64) },
      { event: "render_error", boundary: "screen", errorCode: "UnknownError" },
      { event: "render_error", boundary: "screen", errorCode: "UnknownError" },
    ]);
    buffer.stop();
  });

  it("emits structural splash_backstop, transition_land, back_button_tap, and post_transition_interaction events with clamping", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response());
    vi.stubGlobal("fetch", fetch);

    expect(isUsageTelemetryActive()).toBe(false);
    recordSplashBackstop("top_level_timeout");
    expect(fetch).not.toHaveBeenCalled();

    const stop = startUsageTelemetry(options, () => () => {});
    expect(isUsageTelemetryActive()).toBe(true);

    recordSplashBackstop("top_level_timeout");
    recordSplashBackstop("i18n_fallback");
    recordSplashBackstop("i18n_timeout");
    recordSplashBackstop("not_a_trigger" as never);

    recordRenderError("startup", new RangeError("stack overflow detail"));

    recordTransitionLand({
      fromRoute: "Home",
      toRoute: "Thread",
      tab: "threads",
      atBottom: true,
      scrollOffsetBucket: "bottom",
      hasModal: false,
    });
    recordTransitionLand({
      fromRoute: "/secret/path",
      toRoute: "PullRequest",
      tab: "bad tab prose",
      scrollOffsetBucket: "invalid" as never,
      hasModal: true,
    });
    recordTransitionLand({
      toRoute: "/bad/route/path",
    });

    recordBackButtonTap({ routeName: "Thread", outcome: "noop", source: "header" });
    recordBackButtonTap({ routeName: "PullRequest", outcome: "navigated", source: "gesture" });
    recordBackButtonTap({
      routeName: "Settings",
      outcome: "navigated",
      source: "invalid" as never,
    });
    recordBackButtonTap({ routeName: "bad/route", outcome: "noop" });

    recordPostTransitionInteraction({
      routeName: "Thread",
      firstInteractionMs: 245.6,
      interactionKind: "scroll",
    });
    recordPostTransitionInteraction({
      routeName: "Thread",
      firstInteractionMs: -42,
      interactionKind: "composer_focus",
    });
    recordPostTransitionInteraction({
      routeName: "Home",
      firstInteractionMs: 999_999,
      interactionKind: "tab_switch",
    });
    recordPostTransitionInteraction({
      routeName: "Home",
      firstInteractionMs: Number.NaN,
      interactionKind: "press",
    });

    await vi.advanceTimersByTimeAsync(500);
    const raw = String(fetch.mock.calls[0]![1]!.body);
    expect(raw).not.toContain("/secret/path");
    expect(raw).not.toContain("bad tab prose");
    expect(raw).not.toContain("/bad/route/path");
    expect(raw).not.toContain("stack overflow detail");

    const parsed = JSON.parse(raw) as { events: Array<Record<string, unknown>> };
    expect(parsed.events.slice(1)).toMatchObject([
      { event: "splash_backstop", trigger: "top_level_timeout" },
      { event: "splash_backstop", trigger: "i18n_fallback" },
      { event: "splash_backstop", trigger: "i18n_timeout" },
      { event: "render_error", boundary: "startup", errorCode: "RangeError" },
      {
        event: "transition_land",
        fromRoute: "Home",
        toRoute: "Thread",
        tab: "threads",
        atBottom: true,
        scrollOffsetBucket: "bottom",
        hasModal: false,
      },
      {
        event: "transition_land",
        toRoute: "PullRequest",
        hasModal: true,
      },
      { event: "back_button_tap", routeName: "Thread", outcome: "noop", source: "header" },
      {
        event: "back_button_tap",
        routeName: "PullRequest",
        outcome: "navigated",
        source: "gesture",
      },
      { event: "back_button_tap", routeName: "Settings", outcome: "navigated" },
      {
        event: "post_transition_interaction",
        routeName: "Thread",
        firstInteractionMs: 246,
        interactionKind: "scroll",
      },
      {
        event: "post_transition_interaction",
        routeName: "Thread",
        firstInteractionMs: 0,
        interactionKind: "composer_focus",
      },
      {
        event: "post_transition_interaction",
        routeName: "Home",
        firstInteractionMs: 300_000,
        interactionKind: "tab_switch",
      },
    ]);
    expect(parsed.events[6]).not.toHaveProperty("fromRoute");
    expect(parsed.events[6]).not.toHaveProperty("tab");
    expect(parsed.events[6]).not.toHaveProperty("scrollOffsetBucket");
    expect(parsed.events[9]).not.toHaveProperty("source");

    stop();
    expect(isUsageTelemetryActive()).toBe(false);
  });

  it("classifies and clamps scroll offset buckets cleanly", () => {
    expect(
      classifyScrollOffsetBucket({ offset: -50, contentLength: 2000, viewportLength: 800 }),
    ).toBe("top");
    expect(
      classifyScrollOffsetBucket({ offset: 0, contentLength: 2000, viewportLength: 800 }),
    ).toBe("top");
    expect(
      classifyScrollOffsetBucket({ offset: 120, contentLength: 2000, viewportLength: 800 }),
    ).toBe("near_top");
    expect(
      classifyScrollOffsetBucket({ offset: 600, contentLength: 2000, viewportLength: 800 }),
    ).toBe("mid");
    expect(
      classifyScrollOffsetBucket({ offset: 1050, contentLength: 2000, viewportLength: 800 }),
    ).toBe("near_bottom");
    expect(
      classifyScrollOffsetBucket({ offset: 1200, contentLength: 2000, viewportLength: 800 }),
    ).toBe("bottom");
    expect(
      classifyScrollOffsetBucket({ offset: 1450, contentLength: 2000, viewportLength: 800 }),
    ).toBe("bottom");
    expect(
      classifyScrollOffsetBucket({
        offset: 0,
        contentLength: 2000,
        viewportLength: 800,
        isAtEnd: true,
      }),
    ).toBe("bottom");
    expect(classifyScrollOffsetBucket({ offset: 0, contentLength: 400, viewportLength: 800 })).toBe(
      "bottom",
    );
    expect(
      classifyScrollOffsetBucket({ offset: Number.NaN, contentLength: 2000, viewportLength: 800 }),
    ).toBe("top");
  });

  it("enriches app_foreground with sanitized structural breadcrumbs and survives throwing readers", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response());
    vi.stubGlobal("fetch", fetch);

    let step = 0;
    const buffer = createUsageTelemetryBuffer({
      ...options,
      foregroundState: () => {
        step += 1;
        if (step === 1) return { routeName: "Thread", tab: "threads", hasModal: false };
        if (step === 2) return { routeName: "/secret/route", tab: "inbox", hasModal: true };
        throw new Error("navigation not ready");
      },
    });

    buffer.record("app_foreground");
    buffer.record("app_foreground");
    buffer.record("app_foreground");
    await buffer.flush();

    const raw = String(fetch.mock.calls[0]![1]!.body);
    expect(raw).not.toContain("/secret/route");
    expect(raw).not.toContain("navigation not ready");
    const parsed = JSON.parse(raw) as { events: Array<Record<string, unknown>> };
    expect(parsed.events[0]).toMatchObject({
      event: "app_foreground",
      routeName: "Thread",
      tab: "threads",
      hasModal: false,
    });
    expect(parsed.events[1]).toMatchObject({
      event: "app_foreground",
      tab: "inbox",
      hasModal: true,
    });
    expect(parsed.events[1]).not.toHaveProperty("routeName");
    expect(parsed.events[2]).toMatchObject({ event: "app_foreground" });
    expect(parsed.events[2]).not.toHaveProperty("routeName");
    expect(parsed.events[2]).not.toHaveProperty("tab");
    expect(parsed.events[2]).not.toHaveProperty("hasModal");
    buffer.stop();
  });
});
