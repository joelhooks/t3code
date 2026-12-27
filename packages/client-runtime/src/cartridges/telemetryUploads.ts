// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Runs on the client outside the command runtime.

/** The receiver keeps the first 50 events of an upload and drops the rest without saying so. */
const MAX_UPLOAD = 50;
/** It also refuses an upload over 128 KB. */
const MAX_UPLOAD_BYTES = 64 * 1024;
/** Each costs a request, so a receiver that refuses everything is asked again another time. */
const MAX_REFUSALS = 20;
const UPLOAD_TIMEOUT_MS = 3_000;
/** For one event that did not make it in that time and cannot be split. */
const PATIENT_TIMEOUT_MS = 20_000;
/** A few events. */
const MIN_UPLOAD_BYTES = 2 * 1024;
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

const encoder = new TextEncoder();
const byteLength = (value: unknown) => encoder.encode(JSON.stringify(value)).length;

interface Waiting {
  readonly kind: string;
  /** Of the app that recorded it, which an update may have replaced since. */
  readonly appVersion?: string | undefined;
  readonly build?: string | undefined;
  readonly at: number;
  readonly event: unknown;
}

// The optional counters must never split a power batch or push it past the byte limit.
function withoutUi({ kind, event }: Waiting) {
  if (kind !== "power" || !event || typeof event !== "object" || !("ui" in event)) return event;
  const { ui: _ui, ...base } = event;
  return base;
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
  let refusals = 0;
  let maxBytes = MAX_UPLOAD_BYTES;
  /** Events that go alone, with more time. */
  const patient = new WeakSet<Waiting>();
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

  const bodyOf = ({ kind, appVersion, build }: Waiting, events: ReadonlyArray<unknown>) => ({
    kind,
    appVersion,
    build,
    events,
  });

  /** The oldest events that can share an upload. One that is too big by itself goes alone. */
  function nextBatch(): ReadonlyArray<Waiting> {
    const first = waiting[0]!;
    let bytes = byteLength(bodyOf(first, []));
    const end = waiting.findIndex((item, index) => {
      bytes += byteLength(withoutUi(item)) + 1;
      return (
        index === MAX_UPLOAD ||
        (index > 0 && (bytes > maxBytes || patient.has(first) || patient.has(item))) ||
        item.kind !== first.kind ||
        item.build !== first.build ||
        item.appVersion !== first.appVersion
      );
    });
    // A copy: events that come in during the upload join `waiting`.
    return end === -1 ? [...waiting] : waiting.slice(0, end);
  }

  async function post(
    batch: ReadonlyArray<Waiting>,
  ): Promise<"taken" | "refused" | "slow" | "failed"> {
    const controller = new AbortController();
    request = controller;
    let slow = false;
    const timeout = setTimeout(
      () => {
        slow = true;
        controller.abort();
      },
      patient.has(batch[0]!) ? PATIENT_TIMEOUT_MS : UPLOAD_TIMEOUT_MS,
    );
    try {
      const first = batch[0]!;
      let body = JSON.stringify(
        bodyOf(
          first,
          batch.map((item) => item.event),
        ),
      );
      if (first.kind === "power" && encoder.encode(body).length > maxBytes) {
        body = JSON.stringify(bodyOf(first, batch.map(withoutUi)));
      }
      const response = await (options.fetch ?? globalThis.fetch)(url, {
        method: "POST",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body,
        signal: controller.signal,
      });
      if (response.ok) return "taken";
      // The same upload would be refused again. Anything else can pass: a token, a limit, a restart.
      return response.status === 400 || response.status === 413 ? "refused" : "failed";
    } catch {
      return slow ? "slow" : "failed";
    } finally {
      clearTimeout(timeout);
      request = undefined;
    }
  }

  /** What did not make it in time is not sent again as it was, which could go on for good. */
  function makeSmaller(batch: ReadonlyArray<Waiting>) {
    const [item, ...others] = batch;
    if (others.length > 0) {
      const bytes = byteLength(bodyOf(item!, batch.map(withoutUi)));
      maxBytes = Math.max(MIN_UPLOAD_BYTES, Math.floor(bytes / 2));
    } else if (!patient.has(item!)) {
      patient.add(item!);
    } else {
      // Not even then, so the others go first.
      waiting = [...waiting.filter((other) => other !== item), item!];
      void save();
    }
  }

  /**
   * Sends a batch, a refused one in halves down to the event at fault, which is dropped: kept at the
   * front it would hold back everything behind it for good.
   */
  async function deliver(batch: ReadonlyArray<Waiting>): Promise<"done" | "slow" | "failed"> {
    if (stopped || refusals >= MAX_REFUSALS) return "failed";
    const answer = await post(batch);
    if (answer === "slow") makeSmaller(batch);
    if (answer === "slow" || answer === "failed") return answer;
    if (answer === "refused") refusals += 1;
    if (answer === "refused" && batch.length > 1) {
      const middle = Math.ceil(batch.length / 2);
      const first = await deliver(batch.slice(0, middle));
      return first === "done" ? deliver(batch.slice(middle)) : first;
    }
    const done = new Set(batch);
    waiting = waiting.filter((item) => !done.has(item));
    void save();
    return "done";
  }

  async function sendAll() {
    await loaded;
    refusals = 0;
    let gotThrough = false;
    let wasSlow = false;
    let slowInARow = 0;
    while (waiting.length > 0 && !stopped) {
      const answer = await deliver(nextBatch());
      if (answer === "done") {
        gotThrough = true;
        slowInARow = 0;
        // Back towards the full size, but in one go only until something is too slow.
        if (!wasSlow) maxBytes = Math.min(MAX_UPLOAD_BYTES, maxBytes * 2);
        retryDelay = FIRST_RETRY_MS;
        retryAt = 0;
        continue;
      }
      wasSlow = true;
      slowInARow += 1;
      // With nothing through, the network may be gone: one try is enough until the next time.
      if (answer === "slow" && gotThrough && slowInARow < 2) continue;
      retryAt = Date.now() + retryDelay;
      return;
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
