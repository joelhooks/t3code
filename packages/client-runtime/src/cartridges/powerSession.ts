import type { Received } from "../state/receivedCounts.ts";
import controls from "./uiControls.json" with { type: "json" };

const SCREENS = ["duo-folded", "duo-unfolded", "phone", "pad"] as const;
type Screen = (typeof SCREENS)[number];
export type UiControlId = keyof typeof controls;

interface UiCounts {
  screens: Partial<Record<Screen, { seconds: number; taps: Partial<Record<UiControlId, number>> }>>;
  inbox?: { answered: number; bounced: number };
}

function isControl(id: string): id is UiControlId {
  return typeof id === "string" && Object.hasOwn(controls, id);
}

// Rebuild from fixed keys on restore, including when sealing an older build.
function restoreUi(saved: UiCounts | undefined): UiCounts | undefined {
  if (!saved) return;
  const screens: UiCounts["screens"] = {};
  for (const screen of SCREENS) {
    const entry = saved.screens?.[screen];
    if (!entry || !Number.isFinite(entry.seconds) || entry.seconds < 0) continue;
    const taps = Object.fromEntries(
      Object.entries(entry.taps ?? {}).filter(
        ([id, count]) => isControl(id) && Number.isSafeInteger(count) && count > 0,
      ),
    );
    screens[screen] = { seconds: entry.seconds, taps };
  }
  const inbox = saved.inbox;
  if (
    inbox &&
    Number.isSafeInteger(inbox.answered) &&
    inbox.answered > 0 &&
    Number.isSafeInteger(inbox.bounced) &&
    inbox.bounced >= 0 &&
    inbox.bounced <= inbox.answered
  ) {
    return { screens, inbox: { answered: inbox.answered, bounced: inbox.bounced } };
  }
  return Object.keys(screens).length ? { screens } : undefined;
}

const SEND_EVERY_MS = 60 * 60_000;
/** A new connection this soon after a return is because of the time away. */
const RETURN_MS = 30_000;
const MAX_RETURNS = 200;
const MAX_STARTS = 20;
const MAX_REQUEST_NAMES = 25;
/** Enough to see a bad day. A phone that goes back and forth would fill the queue. */
const MAX_HEAT_REPORTS = 6;
/** Critical is worth a few more. */
const MAX_CRITICAL_REPORTS = 10;
const DAY_MS = 24 * 60 * 60_000;

/** In iOS's order and words. */
const HEAT = ["nominal", "fair", "serious", "critical"] as const;
type Heat = (typeof HEAT)[number];
const SERIOUS = 2;

export interface ObservedConnection {
  readonly phase: string;
  /** Rises with each new connection. */
  readonly generation: number;
  /** Rises each time the connection from before a return answers. */
  readonly confirmedResumes?: number | undefined;
  /** A fixed code, never a message: those can name a host. */
  readonly failure?: string | null | undefined;
}

interface ConnectionReturn {
  /** Seconds. */
  readonly away: number;
  /** Null when it was not back before the person left again. */
  readonly kept: boolean | null;
  readonly ms: number;
  /** Whether the screen showed that it was reconnecting. */
  readonly reconnecting: boolean;
}

/** From the phone's native side. `battery` is 0 to 1, below 0 when unknown; the flags are 0 or 1. */
export interface PowerSnapshot {
  readonly battery: number;
  readonly pluggedIn: number;
  readonly lowPower: number;
  /** 0 is nominal, 3 is critical. */
  readonly thermal: number;
  /** Since the last reading, as the seconds are. */
  readonly worstThermal: number;
  readonly nominalSeconds: number;
  readonly fairSeconds: number;
  readonly seriousSeconds: number;
  readonly criticalSeconds: number;
  /** Since the app's process started. */
  readonly thermalChanges: number;
}

/** What a reading is asked for, because the answer can come after the person is back. */
interface AskedReading {
  readonly turn: number;
  readonly stretch: "onScreen" | "away";
}

interface BatteryUse {
  /** Of a full battery. iOS may report it in steps of a few percent, so only long totals mean much. */
  readonly percent: number;
  readonly seconds: number;
}

interface AppStart {
  /** Where the last run ended: a kill on screen is a crash, a hang or too much memory. */
  readonly endedIn: "foreground" | "background" | null;
  readonly sameBuild: boolean;
  /** True when only JavaScript started again, as after an update. Absent without a native side. */
  readonly onlyJavaScript?: boolean;
  /** From the last sign of life to this start. */
  readonly quietSeconds?: number;
}

type Counter =
  | "dictations"
  | "webViews"
  | "memoryWarnings"
  | "thermalChanges"
  | "heatReportsLeftOut"
  | "socketsOpened"
  | "charsIn"
  | "charsOut";

/** One phone getting hot, or cooling down again, with what the app had done since its last summary. */
interface HeatReport {
  readonly event: "heat";
  readonly device: string;
  readonly build: string;
  readonly at: number;
  /** Null when it was hot from the start. */
  readonly from: Heat | null;
  readonly to: Heat;
  /** It changed while the app was away; `at` is when it came back. */
  readonly seenLate: boolean;
  /** Without a break. */
  readonly onScreenSeconds: number;
  readonly since: number;
  readonly foregroundSeconds: number;
  readonly reconnects: Readonly<Record<string, number>>;
  readonly counts: Readonly<Partial<Record<Counter, number>>>;
  readonly requests: Readonly<Record<string, number>>;
}

interface PowerSummary {
  readonly event: "session";
  /** Such as "ios-phone". A tablet's battery is another matter. */
  readonly device: string;
  readonly build: string;
  readonly since: number;
  readonly until: number;
  readonly foregroundSeconds: number;
  /** Time iOS kept the app running after it was left. */
  readonly backgroundSeconds: number;
  readonly leaves: number;
  readonly keptAwakeBy: Readonly<Record<string, number>>;
  readonly reconnects: Readonly<Record<string, number>>;
  readonly returns: ReadonlyArray<ConnectionReturn>;
  readonly starts: ReadonlyArray<AppStart>;
  readonly counts: Readonly<Partial<Record<Counter, number>>>;
  readonly batteryOnScreen?: BatteryUse;
  readonly batteryAway?: BatteryUse;
  /** Percent. */
  readonly batteryNow?: number;
  /** How many readings found low power mode on. */
  readonly lowPowerSeen?: number;
  readonly worstThermal?: number;
  /** On screen only. */
  readonly heatSeconds: Readonly<Partial<Record<Heat, number>>>;
  /** How many went out, by method or API group. */
  readonly requests: Readonly<Record<string, number>>;
  /** What came in, by kind and by server. The kinds add up to `counts.charsIn`. */
  readonly received: Received;
  readonly ui?: UiCounts;
}

type Totals = Omit<PowerSummary, "event" | "device" | "until">;

interface Saved extends Totals {
  readonly phase: "foreground" | "background";
  readonly at: number;
  readonly process?: number | undefined;
  readonly heatReports?: ReadonlyArray<number>;
}

const emptyTotals = (build: string, since: number): Totals => ({
  build,
  since,
  foregroundSeconds: 0,
  backgroundSeconds: 0,
  leaves: 0,
  keptAwakeBy: {},
  reconnects: {},
  returns: [],
  starts: [],
  counts: {},
  heatSeconds: {},
  requests: {},
  received: { kinds: {}, servers: {} },
});

function parseSaved(contents: string | null): Saved | null {
  try {
    const saved = JSON.parse(contents ?? "null") as Saved | null;
    if (typeof saved?.at !== "number" || !Array.isArray(saved.returns)) return null;
    const { ui, ...rest } = saved;
    const restored = restoreUi(ui);
    return restored ? { ...rest, ui: restored } : rest;
  } catch {
    return null;
  }
}

function mostFrequent(requests: Readonly<Record<string, number>>): Record<string, number> {
  const sorted = Object.entries(requests).sort(([, a], [, b]) => b - a);
  const rest = sorted.slice(MAX_REQUEST_NAMES).reduce((sum, [, times]) => sum + times, 0);
  return {
    ...Object.fromEntries(sorted.slice(0, MAX_REQUEST_NAMES)),
    ...(rest > 0 ? { other: rest } : {}),
  };
}

/** Adds the numbers of two objects, at every depth. */
function addUp<T extends object>(before: T, more: T): T {
  const sum = { ...before } as Record<string, unknown>;
  for (const [key, value] of Object.entries(more)) {
    const had = sum[key];
    sum[key] =
      typeof value === "number"
        ? ((had as number | undefined) ?? 0) + value
        : addUp((had as object | undefined) ?? {}, value as object);
  }
  return sum as T;
}

const plusOne = (counts: Readonly<Record<string, number>>, key: string) => ({
  ...counts,
  [key]: (counts[key] ?? 0) + 1,
});

const summaryOf = (totals: Totals): Omit<PowerSummary, "device" | "until"> => ({
  event: "session",
  build: totals.build,
  since: totals.since,
  foregroundSeconds: Math.round(totals.foregroundSeconds),
  backgroundSeconds: Math.round(totals.backgroundSeconds),
  leaves: totals.leaves,
  keptAwakeBy: totals.keptAwakeBy,
  reconnects: totals.reconnects,
  returns: totals.returns,
  starts: totals.starts,
  counts: totals.counts,
  ...(totals.batteryOnScreen ? { batteryOnScreen: totals.batteryOnScreen } : {}),
  ...(totals.batteryAway ? { batteryAway: totals.batteryAway } : {}),
  ...(totals.batteryNow === undefined ? {} : { batteryNow: totals.batteryNow }),
  ...(totals.lowPowerSeen ? { lowPowerSeen: totals.lowPowerSeen } : {}),
  ...(totals.worstThermal ? { worstThermal: totals.worstThermal } : {}),
  heatSeconds: Object.fromEntries(
    Object.entries(totals.heatSeconds).map(([state, seconds]) => [state, Math.round(seconds)]),
  ),
  requests: mostFrequent(totals.requests),
  received: totals.received,
  ...(totals.ui
    ? {
        ui: {
          ...totals.ui,
          screens: Object.fromEntries(
            Object.entries(totals.ui.screens).map(([key, screen]) => [
              key,
              { seconds: Math.round(screen.seconds), taps: { ...screen.taps } },
            ]),
          ),
        },
      }
    : {}),
});

/**
 * Adds up what costs a phone power, in memory, as numbers and fixed words only. The caller saves
 * and sends it. A kill loses at most the counters of the visit it ended.
 */
export function createPowerSession(options: {
  readonly device: string;
  readonly build: string;
  /** Names the app's process, when the native side can tell. */
  readonly process?: number | undefined;
  /** What the last run saved. */
  readonly saved: string | null;
  readonly now: () => number;
  readonly save: (contents: string) => void;
  readonly send: (summary: PowerSummary) => void;
}) {
  const { build, now } = options;
  const last = parseSaved(options.saved);
  // The first carries what a version before a field did not save.
  let totals: Totals = { ...emptyTotals(build, now()), ...last };
  if (last && last.build !== build) {
    options.send({ ...summaryOf(totals), device: options.device, until: last.at });
    totals = emptyTotals(build, now());
  }
  totals = {
    ...totals,
    starts: [
      ...totals.starts,
      {
        endedIn: last?.phase ?? null,
        sameBuild: last === null || last.build === build,
        ...(last?.process === undefined || options.process === undefined
          ? {}
          : { onlyJavaScript: last.process === options.process }),
        ...(last ? { quietSeconds: Math.round((now() - last.at) / 1000) } : {}),
      },
    ].slice(-MAX_STARTS),
  };
  let onScreenSince: number | null = null;
  let screen: Screen | undefined;
  let screenSince = 0;
  const screenCounts = (key: Screen) => {
    const ui: UiCounts = totals.ui ?? { screens: {} };
    if (!totals.ui) totals = { ...totals, ui };
    return (ui.screens[key] ??= { seconds: 0, taps: {} });
  };
  const accrueScreen = (at: number) => {
    if (screen && onScreenSince !== null && at > screenSince) {
      screenCounts(screen).seconds += (at - screenSince) / 1000;
    }
    screenSince = at;
  };
  // Item keys never enter totals, even temporarily. A trip can span hourly summaries.
  const visits = new Map<string, "chat" | "returned">();
  let leftAt: number | null = null;
  let returnedAt = 0;
  let cameBackAt: number | null = null;
  let reading: (PowerSnapshot & { readonly at: number }) | null = null;
  let thermalChanges = 0;
  let heat: number | null = null;
  /** Counts leaves and returns. */
  let turn = 0;
  let heatReports = last?.heatReports ?? [];
  const connections = new Map<string, ObservedConnection>();
  let whenLeft: ReadonlyMap<string, ObservedConnection> = new Map();
  /** Connections that were up when the person left and have not answered since the return. */
  const awaited = new Map<
    string,
    { readonly left: ObservedConnection; readonly away: number; reconnecting: boolean }
  >();

  const save = (phase: Saved["phase"]) => {
    const { process } = options;
    const at = now();
    accrueScreen(at);
    const saved: Saved = { ...totals, build, phase, at, process, heatReports };
    options.save(JSON.stringify(saved));
  };
  const addHeatTime = (next: PowerSnapshot) => {
    const heatSeconds = { ...totals.heatSeconds };
    for (const state of HEAT) {
      const seconds = next[`${state}Seconds`];
      if (seconds > 0) heatSeconds[state] = (heatSeconds[state] ?? 0) + seconds;
    }
    totals = { ...totals, heatSeconds };
  };
  const read = (): PowerSummary => {
    const until = now();
    accrueScreen(until);
    return { ...summaryOf(totals), device: options.device, until };
  };
  const addUse = (use: BatteryUse | undefined, percent: number, seconds: number): BatteryUse => ({
    percent: Math.round(((use?.percent ?? 0) + percent) * 10) / 10,
    seconds: Math.round((use?.seconds ?? 0) + seconds),
  });
  const count = (counter: Counter, by: number) => {
    if (by === 0) return;
    const counted = (totals.counts[counter] ?? 0) + by;
    totals = { ...totals, counts: { ...totals.counts, [counter]: counted } };
  };
  const noteReturn = (id: string, kept: boolean | null) => {
    const { away, reconnecting } = awaited.get(id)!;
    awaited.delete(id);
    const entry = { away, kept, ms: Math.round(now() - returnedAt), reconnecting };
    totals = { ...totals, returns: [...totals.returns, entry].slice(-MAX_RETURNS) };
  };

  const setHeat = (next: number, seenLate: boolean): HeatReport | null => {
    const to = HEAT[next];
    if (to === undefined || next === heat) return null;
    const before = heat;
    heat = next;
    totals = { ...totals, worstThermal: Math.max(totals.worstThermal ?? 0, next) };
    if (Math.max(before ?? 0, next) < SERIOUS) return null;
    const at = now();
    heatReports = heatReports.filter((sent) => at - sent < DAY_MS);
    const most = to === "critical" ? MAX_CRITICAL_REPORTS : MAX_HEAT_REPORTS;
    if (heatReports.length >= most) {
      count("heatReportsLeftOut", 1);
      return null;
    }
    heatReports = [...heatReports, at];
    save(onScreenSince === null ? "background" : "foreground");
    const onScreenSeconds = onScreenSince === null ? 0 : (at - onScreenSince) / 1000;
    return {
      event: "heat",
      device: options.device,
      build,
      at,
      from: before === null ? null : HEAT[before]!,
      to,
      seenLate,
      onScreenSeconds: Math.round(onScreenSeconds),
      since: totals.since,
      foregroundSeconds: Math.round(totals.foregroundSeconds + onScreenSeconds),
      reconnects: totals.reconnects,
      counts: totals.counts,
      requests: mostFrequent(totals.requests),
    };
  };

  save("foreground");
  return {
    read,
    screen(next: Screen) {
      if (screen === next || !SCREENS.includes(next)) return;
      if (screen) accrueScreen(now());
      else if (onScreenSince !== null) screenSince = onScreenSince;
      screen = next;
    },
    tap(id: string) {
      if (!screen || !isControl(id)) return;
      const { taps } = screenCounts(screen);
      taps[id] = (taps[id] ?? 0) + 1;
    },
    inboxChat(key: string) {
      visits.delete(key);
      visits.set(key, "chat");
      if (visits.size > 128) visits.delete(visits.keys().next().value!);
    },
    inboxVisible() {
      for (const key of visits.keys()) visits.set(key, "returned");
    },
    inboxAnswered(key: string) {
      const previous = totals.ui?.inbox;
      const inbox = {
        answered: (previous?.answered ?? 0) + 1,
        bounced: (previous?.bounced ?? 0) + Number(visits.get(key) === "returned"),
      };
      visits.delete(key);
      totals = { ...totals, ui: { screens: totals.ui?.screens ?? {}, inbox } };
    },
    /** Call as iOS reports a change. What it returns belongs in the queue. */
    heat: (next: number) => setHeat(next, false),
    /** Adds requests made since the last call, by name. */
    requests(more: Readonly<Record<string, number>>) {
      const requests = { ...totals.requests };
      for (const [name, times] of Object.entries(more)) {
        requests[name] = (requests[name] ?? 0) + times;
      }
      totals = { ...totals, requests };
    },
    /** Adds what came in since the last call. */
    received(more: Received) {
      totals = { ...totals, received: addUp(totals.received, more) };
    },
    returned() {
      if (onScreenSince !== null) return;
      turn += 1;
      onScreenSince = now();
      screenSince = onScreenSince;
      returnedAt = onScreenSince;
      if (leftAt !== null) {
        cameBackAt = onScreenSince;
        const away = Math.round((onScreenSince - leftAt) / 1000);
        for (const [id, left] of whenLeft) {
          if (left.phase !== "connected") continue;
          awaited.set(id, { left, away, reconnecting: false });
          const current = connections.get(id);
          if (current?.phase === "connected" && current.generation !== left.generation) {
            noteReturn(id, false);
          }
        }
      }
      leftAt = null;
      save("foreground");
    },
    left() {
      if (onScreenSince === null) return;
      turn += 1;
      const time = now();
      accrueScreen(time);
      const onScreen = (time - onScreenSince) / 1000;
      totals = {
        ...totals,
        foregroundSeconds: totals.foregroundSeconds + onScreen,
        leaves: totals.leaves + 1,
      };
      onScreenSince = null;
      leftAt = time;
      for (const id of awaited.keys()) noteReturn(id, null);
      whenLeft = new Map(connections);
      if (time - totals.since >= SEND_EVERY_MS) {
        options.send(read());
        totals = emptyTotals(build, time);
      }
      save("background");
    },
    /** How long the app ran on after it was left, and what for. */
    backgroundTime(seconds: number, work: ReadonlyArray<string>) {
      totals = {
        ...totals,
        backgroundSeconds: totals.backgroundSeconds + seconds,
        keptAwakeBy: work.reduce(plusOne, totals.keptAwakeBy),
      };
      save(leftAt === null ? "foreground" : "background");
    },
    count: (counter: Counter, by = 1) => count(counter, by),
    /** Call right after each leave and return, and hand the result in with the reading. */
    asking: (): AskedReading => ({
      turn,
      stretch: onScreenSince === null ? "onScreen" : "away",
    }),
    power(next: PowerSnapshot, asked: AskedReading): HeatReport | null {
      const before = reading;
      // iOS can freeze the app between the question and the answer. Then nobody knows which stretch
      // the answer closes, so it closes none, and the next one starts from the next reading.
      const late = asked.turn !== turn;
      reading = late ? null : { ...next, at: now() };
      if (!late && asked.stretch === "onScreen") addHeatTime(next);
      totals = { ...totals, worstThermal: Math.max(totals.worstThermal ?? 0, next.worstThermal) };
      count("thermalChanges", Math.max(0, next.thermalChanges - thermalChanges));
      thermalChanges = next.thermalChanges;
      totals = {
        ...totals,
        lowPowerSeen: (totals.lowPowerSeen ?? 0) + (next.lowPower ? 1 : 0),
        ...(next.battery < 0 ? {} : { batteryNow: Math.round(next.battery * 100) }),
      };
      const known = before !== null && before.battery >= 0 && next.battery >= 0;
      if (
        !late &&
        known &&
        !before.pluggedIn &&
        !next.pluggedIn &&
        next.battery <= before.battery
      ) {
        const percent = (before.battery - next.battery) * 100;
        const seconds = (now() - before.at) / 1000;
        totals =
          asked.stretch === "away"
            ? { ...totals, batteryAway: addUse(totals.batteryAway, percent, seconds) }
            : { ...totals, batteryOnScreen: addUse(totals.batteryOnScreen, percent, seconds) };
      }
      const hot = setHeat(next.thermal, true);
      save(leftAt === null ? "foreground" : "background");
      return hot;
    },
    /** Call with each change of a connection. `id` stays in memory. */
    connection(id: string, next: ObservedConnection) {
      const previous = connections.get(id);
      if (previous && next.phase === "connected" && next.generation > previous.generation) {
        // Zero is the state before the first connection.
        if (previous.generation > 0) {
          const soon = cameBackAt !== null && now() - cameBackAt <= RETURN_MS;
          const cause = previous.failure ?? (soon ? "return" : "unknown");
          totals = { ...totals, reconnects: plusOne(totals.reconnects, cause) };
        }
      }
      // While connecting, the last working connection's number stays the one to compare with.
      connections.set(
        id,
        next.phase === "connected" || !previous
          ? next
          : { ...next, generation: previous.generation },
      );
      const waiting = awaited.get(id);
      if (!waiting) return;
      if (next.phase !== "connected") waiting.reconnecting = true;
      else if (next.generation !== waiting.left.generation) noteReturn(id, false);
      else if ((next.confirmedResumes ?? 0) > (waiting.left.confirmedResumes ?? 0)) {
        noteReturn(id, true);
      }
    },
  };
}
