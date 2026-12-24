// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Runs on the client outside the command runtime.

/** The receiver keeps the first 50 events of an upload and drops the rest without saying so. */
const MAX_UPLOAD = 50;
const UPLOAD_TIMEOUT_MS = 3_000;
const FIRST_RETRY_MS = 3_000;
const LAST_RETRY_MS = 60_000;

/** Without a store events go out right away, so few wait. */
const MAX_WAITING = 100;
const SEND_SOON_MS = 500;

const MAX_STORED = 1_000;
const ENOUGH = 25;
const ENOUGH_TO_LEAVE = 10;
const OLD_MS = 15 * 60_000;

/** Holds waiting events over a restart or a kill. */
export interface TelemetryStore {
  readonly load: () => Promise<string | null>;
  readonly save: (contents: string) => Promise<void>;
}

interface Waiting {
  readonly kind: string;
  /** Of the app that recorded it, which an update may have replaced since. */
  readonly appVersion?: string | undefined;
  readonly build?: string | undefined;
  readonly at: number;
  readonly event: unknown;
}

function parseWaiting(contents: string | null): Waiting[] {
  try {
    const saved: unknown = JSON.parse(contents ?? "[]");
    return Array.isArray(saved)
      ? saved.filter((item) => typeof item?.kind === "string" && typeof item.at === "number")
      : [];
  } catch {
    return [];
  }
}

export type TelemetryUploads = ReturnType<typeof createTelemetryUploads>;

/**
 * Sends telemetry events in batches. With a store it waits until enough have piled up or the app is
 * left, because each upload wakes the phone's radio.
 */
export function createTelemetryUploads(options: {
  readonly url: string;
  readonly token?: string | null | undefined;
  readonly appVersion?: string | undefined;
  readonly build?: string | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly store?: TelemetryStore | undefined;
}) {
  const { url, token, appVersion, build, store } = options;
  let waiting: Waiting[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | undefined;
  let sending: Promise<void> | undefined;
  let retryDelay = FIRST_RETRY_MS;
  let retryAt = 0;
  let unsaved = false;
  let saving: Promise<void> | undefined;
  let stopped = false;

  const trim = () => {
    waiting = waiting.slice(store ? -MAX_STORED : -MAX_WAITING);
  };
  const loaded = store
    ? store
        .load()
        .catch(() => null)
        .then((contents) => {
          waiting = [...parseWaiting(contents), ...waiting];
          trim();
        })
    : undefined;

  async function writeAll(to: TelemetryStore) {
    // Saving before the load would replace what the last run left behind.
    await loaded;
    let failed = false;
    while (unsaved && !failed) {
      unsaved = false;
      await to.save(JSON.stringify(waiting)).catch(() => {
        failed = true;
      });
    }
    // Tried again with the next event.
    if (failed) unsaved = true;
    saving = undefined;
  }

  function save(): Promise<void> {
    unsaved = true;
    if (!store) return Promise.resolve();
    return (saving ??= writeAll(store));
  }

  function schedule(delay: number) {
    if (store || stopped || timer !== undefined || sending || waiting.length === 0) return;
    timer = setTimeout(() => void flush(), delay);
  }

  async function post(batch: ReadonlyArray<Waiting>): Promise<boolean> {
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), UPLOAD_TIMEOUT_MS);
    const { kind, appVersion, build } = batch[0]!;
    try {
      const response = await (options.fetch ?? globalThis.fetch)(url, {
        method: "POST",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ kind, appVersion, build, events: batch.map((item) => item.event) }),
        signal: controller.signal,
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timeout);
      request = undefined;
    }
  }

  async function sendAll() {
    await loaded;
    while (waiting.length > 0 && !stopped) {
      const first = waiting[0]!;
      const other = waiting.findIndex(
        (item) =>
          item.kind !== first.kind ||
          item.build !== first.build ||
          item.appVersion !== first.appVersion,
      );
      const batch = waiting.slice(0, Math.min(MAX_UPLOAD, other === -1 ? MAX_UPLOAD : other));
      if (!(await post(batch))) {
        retryAt = Date.now() + retryDelay;
        return;
      }
      retryDelay = FIRST_RETRY_MS;
      retryAt = 0;
      const sent = new Set(batch);
      waiting = waiting.filter((item) => !sent.has(item));
      void save();
    }
  }

  function flush(): Promise<void> {
    if (stopped) return Promise.resolve();
    clearTimeout(timer);
    timer = undefined;
    sending ??= sendAll().finally(() => {
      sending = undefined;
      if (retryAt === 0) return schedule(SEND_SOON_MS);
      schedule(retryDelay);
      retryDelay = Math.min(retryDelay * 2, LAST_RETRY_MS);
    });
    return sending;
  }

  return {
    add(kind: string, event: unknown) {
      if (stopped) return;
      waiting.push({ kind, appVersion, build, at: Date.now(), event });
      trim();
      void save();
      if (!store) schedule(SEND_SOON_MS);
      else if (waiting.length >= ENOUGH && Date.now() >= retryAt) void flush();
    },
    flush,
    /** Whether every event so far is on disk, trying once more if it is not. */
    async saved(): Promise<boolean> {
      await saving;
      if (unsaved) await save();
      return store !== undefined && !unsaved;
    },
    /** Call as the app leaves the screen. A few new events can wait for the next time. */
    async leaving() {
      await loaded;
      const oldest = waiting[0];
      if (!oldest) return;
      if (waiting.length >= ENOUGH_TO_LEAVE || Date.now() - oldest.at >= OLD_MS) await flush();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      request?.abort();
      waiting = [];
    },
  };
}
