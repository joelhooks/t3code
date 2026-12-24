import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createTelemetryUploads, type TelemetryStore } from "./telemetryUploads.ts";

interface Upload {
  readonly kind: string;
  readonly build?: string;
  readonly events: ReadonlyArray<number>;
}

/** What is on disk outlives the app, which `restart` stands in for. */
function setup() {
  let disk: string | null = null;
  const store: TelemetryStore = {
    load: async () => disk,
    save: async (contents) => {
      disk = contents;
    },
  };
  const uploads: Upload[] = [];
  let online = true;
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (!online) throw new Error("offline");
    uploads.push(JSON.parse(String(init!.body)));
    return new Response();
  });
  const start = (build = "1") =>
    createTelemetryUploads({
      url: "https://example.invalid/telemetry",
      build,
      fetch: fetch as typeof globalThis.fetch,
      store,
    });
  return {
    uploads,
    fetch,
    start,
    setOnline: (next: boolean) => {
      online = next;
    },
  };
}
const addMany = (to: ReturnType<typeof createTelemetryUploads>, from: number, count: number) => {
  for (let n = from; n < from + count; n++) to.add("usage", n);
};
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("batched telemetry", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse("2026-01-01T12:00:00.000Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends once enough have piled up, and otherwise only when the app is left", async () => {
    const { uploads, start } = setup();
    const telemetry = start();
    addMany(telemetry, 1, 24);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(uploads).toEqual([]);
    addMany(telemetry, 25, 1);
    await settle();
    expect(uploads.map((upload) => upload.events.length)).toEqual([25]);

    addMany(telemetry, 26, 9);
    await telemetry.leaving();
    expect(uploads).toHaveLength(1);
    addMany(telemetry, 35, 1);
    await telemetry.leaving();
    expect(uploads[1]!.events).toEqual([26, 27, 28, 29, 30, 31, 32, 33, 34, 35]);

    addMany(telemetry, 36, 1);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    await telemetry.leaving();
    expect(uploads[2]!.events).toEqual([36]);
  });

  it("never puts more than fifty events or two kinds in one upload", async () => {
    const { uploads, start, setOnline } = setup();
    const telemetry = start();
    setOnline(false);
    addMany(telemetry, 1, 120);
    telemetry.add("dictation", 121);
    addMany(telemetry, 122, 1);
    await telemetry.flush();
    setOnline(true);
    await telemetry.flush();
    expect(uploads.map(({ kind, events }) => [kind, events.length])).toEqual([
      ["usage", 50],
      ["usage", 50],
      ["usage", 20],
      ["dictation", 1],
      ["usage", 1],
    ]);
    expect(uploads.flatMap((upload) => upload.events)).toEqual(
      Array.from({ length: 122 }, (_, index) => index + 1),
    );
  });

  it("keeps waiting events over a kill, under the build that recorded them", async () => {
    const { uploads, start } = setup();
    addMany(start("1"), 1, 3);
    await settle();
    // No goodbye: the app is simply gone, and a new build starts.
    const next = start("2");
    addMany(next, 4, 1);
    await settle();
    await next.flush();
    expect(uploads).toEqual([
      { kind: "usage", build: "1", events: [1, 2, 3] },
      { kind: "usage", build: "2", events: [4] },
    ]);
    // What was sent does not come back.
    const last = start("2");
    await last.flush();
    expect(uploads).toHaveLength(2);
  });

  it("loses nothing while offline, and does not try again for every new event", async () => {
    const { uploads, fetch, start, setOnline } = setup();
    const telemetry = start();
    setOnline(false);
    addMany(telemetry, 1, 25);
    await settle();
    expect(fetch).toHaveBeenCalledTimes(1);
    addMany(telemetry, 26, 5);
    await settle();
    expect(fetch).toHaveBeenCalledTimes(1);
    setOnline(true);
    await telemetry.leaving();
    expect(uploads.flatMap((upload) => upload.events)).toHaveLength(30);
  });

  it("says whether what was added is safely stored", async () => {
    let full = false;
    const stored: string[] = [];
    const telemetry = createTelemetryUploads({
      url: "https://example.invalid/telemetry",
      store: {
        load: async () => null,
        save: async (contents) => {
          if (full) throw new Error("disk full");
          stored.push(contents);
        },
      },
    });
    telemetry.add("power", 1);
    expect(await telemetry.saved()).toBe(true);
    expect(JSON.parse(stored.at(-1)!)).toHaveLength(1);
    full = true;
    telemetry.add("power", 2);
    expect(await telemetry.saved()).toBe(false);
    full = false;
    expect(await telemetry.saved()).toBe(true);
    expect(JSON.parse(stored.at(-1)!)).toHaveLength(2);
  });

  it("starts over from an unreadable file", async () => {
    const uploads: unknown[] = [];
    const telemetry = createTelemetryUploads({
      url: "https://example.invalid/telemetry",
      fetch: (async (_url: unknown, init?: RequestInit) => {
        uploads.push(JSON.parse(String(init!.body)));
        return new Response();
      }) as typeof globalThis.fetch,
      store: { load: async () => "{half a fi", save: async () => {} },
    });
    telemetry.add("usage", 1);
    await telemetry.flush();
    expect(uploads).toEqual([{ kind: "usage", events: [1] }]);
  });
});
