import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createUsageTelemetryBuffer, startUsageTelemetry } from "./usageTelemetry.ts";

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
    expect(batch.events).toHaveLength(100);
    expect(batch.events[0].id).toBe(2);
    buffer.record("approval_respond", ref);
    pending.resolve(new Response());
    await vi.advanceTimersByTimeAsync(500);
    expect(JSON.parse(String(fetch.mock.calls[2]![1]!.body)).events).toMatchObject([
      { id: 102, event: "approval_respond" },
    ]);
    buffer.stop();
  });
});
