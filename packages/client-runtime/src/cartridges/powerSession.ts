const SEND_EVERY_MS = 60 * 60_000;
/** A new connection this soon after a return is because of the time away. */
const RETURN_MS = 30_000;
const MAX_RETURNS = 200;
const MAX_STARTS = 20;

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

interface AppStart {
  /** Where the last run ended: a kill on screen is a crash, a hang or too much memory. */
  readonly endedIn: "foreground" | "background" | null;
  readonly sameBuild: boolean;
  /** From the last sign of life to this start. */
  readonly quietSeconds?: number;
}

type Counter =
  | "dictations"
  | "webViews"
  | "memoryWarnings"
  | "socketsOpened"
  | "charsIn"
  | "charsOut";

interface PowerSummary {
  readonly event: "session";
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
}

type Totals = Omit<PowerSummary, "event" | "until">;

interface Saved extends Totals {
  readonly phase: "foreground" | "background";
  readonly at: number;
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
});

function parseSaved(contents: string | null): Saved | null {
  try {
    const saved = JSON.parse(contents ?? "null") as Saved | null;
    return typeof saved?.at === "number" && Array.isArray(saved.returns) ? saved : null;
  } catch {
    return null;
  }
}

const plusOne = (counts: Readonly<Record<string, number>>, key: string) => ({
  ...counts,
  [key]: (counts[key] ?? 0) + 1,
});

/**
 * Adds up what costs a phone power, in memory, as numbers and fixed words only. The caller saves
 * and sends it. A kill loses at most the counters of the visit it ended.
 */
export function createPowerSession(options: {
  readonly build: string;
  /** What the last run saved. */
  readonly saved: string | null;
  readonly now: () => number;
  readonly save: (contents: string) => void;
  readonly send: (summary: PowerSummary) => void;
}) {
  const { build, now } = options;
  const last = parseSaved(options.saved);
  let totals = last ?? emptyTotals(build, now());
  totals = {
    ...totals,
    starts: [
      ...totals.starts,
      {
        endedIn: last?.phase ?? null,
        sameBuild: last === null || last.build === build,
        ...(last ? { quietSeconds: Math.round((now() - last.at) / 1000) } : {}),
      },
    ].slice(-MAX_STARTS),
  };
  let onScreenSince: number | null = null;
  let leftAt: number | null = null;
  let returnedAt = 0;
  let cameBackAt: number | null = null;
  const connections = new Map<string, ObservedConnection>();
  let whenLeft: ReadonlyMap<string, ObservedConnection> = new Map();
  /** Connections that were up when the person left and have not answered since the return. */
  const awaited = new Map<
    string,
    { readonly left: ObservedConnection; readonly away: number; reconnecting: boolean }
  >();

  const save = (phase: Saved["phase"]) => {
    options.save(JSON.stringify({ ...totals, build, phase, at: now() } satisfies Saved));
  };
  const read = (): PowerSummary => ({
    event: "session",
    build: totals.build,
    since: totals.since,
    until: now(),
    foregroundSeconds: Math.round(totals.foregroundSeconds),
    backgroundSeconds: Math.round(totals.backgroundSeconds),
    leaves: totals.leaves,
    keptAwakeBy: totals.keptAwakeBy,
    reconnects: totals.reconnects,
    returns: totals.returns,
    starts: totals.starts,
    counts: totals.counts,
  });
  const noteReturn = (id: string, kept: boolean | null) => {
    const { away, reconnecting } = awaited.get(id)!;
    awaited.delete(id);
    const entry = { away, kept, ms: Math.round(now() - returnedAt), reconnecting };
    totals = { ...totals, returns: [...totals.returns, entry].slice(-MAX_RETURNS) };
  };

  save("foreground");
  return {
    read,
    returned() {
      if (onScreenSince !== null) return;
      onScreenSince = now();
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
      const time = now();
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
    count(counter: Counter, by = 1) {
      if (by === 0) return;
      const counted = (totals.counts[counter] ?? 0) + by;
      totals = { ...totals, counts: { ...totals.counts, [counter]: counted } };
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
