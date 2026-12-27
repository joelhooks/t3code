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
  let answer: (body: string) => number = () => 200;
  let bytesPerSecond = Infinity;
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (!online) throw new Error("offline");
    const body = String(init!.body);
    await new Promise<void>((resolve, reject) => {
      if (bytesPerSecond === Infinity) return resolve();
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests, effecttsgo/global-timers -- Fake timers: the time a transfer takes.
      setTimeout(resolve, (Buffer.byteLength(body) / bytesPerSecond) * 1000);
      init!.signal!.addEventListener("abort", () => reject(new Error("aborted")));
    });
    const status = answer(body);
    if (status === 200) uploads.push(JSON.parse(body));
    return new Response(null, { status });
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
    setSpeed: (next: number) => {
      bytesPerSecond = next;
    },
    /** Each upload so far, in bytes, also those that did not get through. */
    sizes: () => fetch.mock.calls.map(([, init]) => Buffer.byteLength(String(init!.body))),
    setAnswer: (next: typeof answer) => {
      answer = next;
    },
  };
}
const addMany = (to: ReturnType<typeof createTelemetryUploads>, from: number, count: number) => {
  for (let n = from; n < from + count; n++) to.add("usage", n);
};
const settle = () => vi.advanceTimersByTimeAsync(0);
/** The phone's own tries: as it is left, or as more events come in. */
const tryTimes = async (telemetry: ReturnType<typeof createTelemetryUploads>, times: number) => {
  for (let n = 0; n < times; n++) {
    void telemetry.flush();
    await vi.advanceTimersByTimeAsync(300_000);
  }
};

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

  it("drops an event the receiver refuses for good, and sends the ones around it", async () => {
    const { uploads, start, setOnline, setAnswer } = setup();
    const telemetry = start();
    setOnline(false);
    addMany(telemetry, 1, 29);
    telemetry.add("usage", "poison");
    addMany(telemetry, 31, 40);
    await settle();
    setOnline(true);
    setAnswer((body) => (body.includes("poison") ? 400 : 200));
    await telemetry.flush();
    expect(uploads.flatMap((upload) => upload.events)).toEqual([
      ...Array.from({ length: 29 }, (_, index) => index + 1),
      ...Array.from({ length: 40 }, (_, index) => index + 31),
    ]);
    // It is gone from the file too.
    const next = start();
    await next.flush();
    expect(uploads.flatMap((upload) => upload.events)).toHaveLength(69);
  });

  it.each([401, 429, 503])("keeps a batch that was answered with %s", async (status) => {
    const { uploads, fetch, start, setAnswer } = setup();
    const telemetry = start();
    setAnswer(() => status);
    addMany(telemetry, 1, 3);
    await telemetry.flush();
    expect(fetch).toHaveBeenCalledTimes(1);
    setAnswer(() => 200);
    await telemetry.flush();
    expect(uploads.map((upload) => upload.events)).toEqual([[1, 2, 3]]);
  });

  it("does not take an event for sent that came in during the upload", async () => {
    const { uploads, start, setAnswer } = setup();
    const telemetry = start();
    addMany(telemetry, 1, 3);
    setAnswer(() => {
      if (uploads.length === 0) telemetry.add("usage", 4);
      return 200;
    });
    await telemetry.flush();
    expect(uploads.map((upload) => upload.events)).toEqual([[1, 2, 3], [4]]);
  });

  it("does not split a full power upload for optional UI counts", async () => {
    const send = async (ui?: object) => {
      const { start, fetch, sizes } = setup();
      const telemetry = start();
      telemetry.add("power", { event: "day", data: "x".repeat(65_400) });
      telemetry.add("power", { event: "session", ui });
      await telemetry.flush();
      expect(sizes()[0]).toBeLessThanOrEqual(64 * 1024);
      return fetch.mock.calls.length;
    };
    expect(await send()).toBe(1);
    expect(await send({ screens: { phone: { seconds: 90, taps: { "tabs.home": 15 } } } })).toBe(1);
  });

  it("keeps an upload under 64 KB, counted in bytes", async () => {
    const { uploads, fetch, start, setOnline } = setup();
    const telemetry = start();
    setOnline(false);
    // 40,000 characters, but 120,000 bytes.
    for (let n = 0; n < 40; n++) telemetry.add("power", "漢".repeat(1_000));
    await settle();
    setOnline(true);
    fetch.mockClear();
    await telemetry.flush();
    const sizes = fetch.mock.calls.map(([, init]) => Buffer.byteLength(String(init!.body)));
    expect(sizes).toHaveLength(2);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(64 * 1024);
    expect(uploads.flatMap((upload) => upload.events)).toHaveLength(40);
  });

  it("gets everything through a network that only takes small uploads in time", async () => {
    const { uploads, fetch, start, setOnline, setSpeed, sizes } = setup();
    const telemetry = start();
    const event = (n: number) => `${n}:`.padEnd(1_000, "x");
    const addBacklog = async (from: number) => {
      setOnline(false);
      for (let n = from; n < from + 60; n++) telemetry.add("power", event(n));
      await settle();
      setOnline(true);
      fetch.mockClear();
    };
    await addBacklog(0);
    // 15 KB in the three seconds an upload has.
    setSpeed(5_000);
    await tryTimes(telemetry, 4);
    expect(uploads.flatMap((upload) => upload.events)).toEqual(
      Array.from({ length: 60 }, (_, n) => event(n)),
    );
    expect(sizes().filter((size) => size > 40_000)).toHaveLength(1);
    expect(sizes().reduce((sum, size) => sum + size, 0)).toBeLessThan(3 * 60_000);

    // On a good network the size comes back.
    await addBacklog(60);
    setSpeed(Infinity);
    await tryTimes(telemetry, 1);
    expect(uploads.flatMap((upload) => upload.events)).toHaveLength(120);
    expect(Math.max(...sizes())).toBeGreaterThan(25_000);
  });

  it("gives an event that is too big for three seconds more time", async () => {
    const { uploads, start, setSpeed } = setup();
    const telemetry = start();
    const big = "x".repeat(14_000);
    setSpeed(2_000);
    telemetry.add("power", big);
    addMany(telemetry, 1, 3);
    await tryTimes(telemetry, 2);
    expect(uploads.flatMap((upload) => upload.events)).toEqual([big, 1, 2, 3]);
  });

  it("does not let an event that never gets through hold back the others", async () => {
    const { uploads, start, setSpeed } = setup();
    const telemetry = start();
    setSpeed(200);
    telemetry.add("power", "x".repeat(14_000));
    addMany(telemetry, 1, 3);
    await tryTimes(telemetry, 3);
    expect(uploads.flatMap((upload) => upload.events)).toEqual([1, 2, 3]);
    // It is not lost: a better network takes it.
    setSpeed(Infinity);
    await tryTimes(start(), 1);
    expect(uploads.flatMap((upload) => upload.events)).toHaveLength(4);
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
