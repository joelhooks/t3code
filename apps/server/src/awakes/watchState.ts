import {
  AwakesMachineDefinition,
  type AwakesWatchRecord,
  AwakesWatchStatus,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { createMachine, transition } from "xstate";

import { type MachineAction, MachineSnapshot, step, timerDueAt } from "./machineWatch.ts";

const gateFields = {
  command: Schema.String,
  cwd: Schema.String,
  checkTimeoutMs: Schema.Number,
};

const UntilDefinition = Schema.Struct({
  kind: Schema.Literal("until"),
  ...gateFields,
  intervalMs: Schema.Number,
  expiresAt: Schema.NullOr(Schema.Number),
  wake: Schema.Literals(["agent", "notify"]),
  instruction: Schema.NullOr(Schema.String),
});

const RepeatDefinition = Schema.Struct({
  kind: Schema.Literal("repeat"),
  gate: Schema.NullOr(Schema.Struct(gateFields)),
  intervalMs: Schema.Number,
  expiresAt: Schema.NullOr(Schema.Number),
  first: Schema.Literals(["now", "afterInterval"]),
  instruction: Schema.String,
});

const MachineDefinition = Schema.Struct({
  kind: Schema.Literal("machine"),
  machine: AwakesMachineDefinition,
  cwd: Schema.String,
  checkTimeoutMs: Schema.Number,
  expiresAt: Schema.NullOr(Schema.Number),
});

const WatchDefinition = Schema.Union([UntilDefinition, RepeatDefinition, MachineDefinition]);
export type WatchDefinition = typeof WatchDefinition.Type;

/** A message owed to the thread. It is saved with the transition that raised it, then sent. */
const Delivery = Schema.Struct({
  /** Stable across restarts, so a resend replays the first send's command receipt. */
  key: Schema.String,
  outcome: Schema.Literals(["completed", "failed", "updated"]),
  summary: Schema.String,
  text: Schema.String,
});
export type Delivery = typeof Delivery.Type;

const WatchFacts = Schema.Struct({
  checks: Schema.Number,
  deliveries: Schema.Number,
  missedTicks: Schema.Number,
  /** The un-jittered anchor, so the cadence never drifts. */
  nextDueAt: Schema.Number,
  lastCheckedAt: Schema.NullOr(Schema.Number),
  lastExitCode: Schema.NullOr(Schema.Number),
  failure: Schema.NullOr(Schema.String),
  pending: Schema.Array(Delivery),
  machine: Schema.NullOr(
    Schema.Struct({
      snapshot: MachineSnapshot,
      sensorDueAt: Schema.Record(Schema.String, Schema.Number),
    }),
  ),
});
type WatchFacts = typeof WatchFacts.Type;

export const StoredWatch = Schema.Struct({
  id: Schema.String,
  threadId: ThreadId,
  projectId: ProjectId,
  label: Schema.String,
  status: AwakesWatchStatus,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  definition: WatchDefinition,
  facts: WatchFacts,
});
export type StoredWatch = typeof StoredWatch.Type;

export interface SensorCheck {
  readonly name: string;
  readonly command: string;
  readonly cwd: string;
  readonly timeoutMs: number;
}

export interface CheckResult {
  readonly name: string;
  /** Null when the check timed out or could not run. */
  readonly exitCode: number | null;
}

export type WatchEvent =
  | { readonly type: "TICK"; readonly at: number; readonly results: ReadonlyArray<CheckResult> }
  | { readonly type: "EXPIRE"; readonly at: number }
  | { readonly type: "COMPLETE"; readonly at: number }
  | { readonly type: "CANCEL"; readonly at: number; readonly reason?: string }
  | { readonly type: "FAIL"; readonly at: number; readonly message: string };

const GATE = "check";
/** A machine state with no sensors and no timer is looked at this often. */
const IDLE_RECHECK_MS = 86_400_000;
/** Deliveries one watch may owe at once; a machine catching up after downtime keeps the newest. */
const MAX_PENDING = 20;
const PHASE_SHARE = 0.2;
const TICK_JITTER_SHARE = 0.1;

/** FNV-1a into [0, 1): the same key always lands on the same value, so nothing is persisted. */
const jitterUnit = (key: string): number => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index += 1) {
    hash = Math.imul(hash ^ key.charCodeAt(index), 0x01000193);
  }
  // FNV barely mixes the last characters into the high bits, so finish with an avalanche.
  hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b);
  return ((hash ^ (hash >>> 16)) >>> 0) / 2 ** 32;
};

const firstDueAt = (id: string, definition: WatchDefinition, createdAt: number): number =>
  definition.kind === "repeat" && definition.first === "afterInterval"
    ? createdAt +
      definition.intervalMs +
      Math.floor(jitterUnit(`phase:${id}`) * PHASE_SHARE * definition.intervalMs)
    : createdAt;

/** When the watch runs next: the anchor moved by up to 10% of the interval. */
const jitteredDueAt = ({ id, definition, createdAt, facts }: StoredWatch): number => {
  // Machine sensors and timers keep exact times, and so does the first run.
  if (definition.kind === "machine" || facts.nextDueAt === firstDueAt(id, definition, createdAt)) {
    return facts.nextDueAt;
  }
  const unit = jitterUnit(`tick:${id}:${facts.nextDueAt}`);
  return facts.nextDueAt + Math.round((unit * 2 - 1) * TICK_JITTER_SHARE * definition.intervalMs);
};

/** When the watch next needs a look: its due time or its expiry, whichever comes first. */
export const wakeAt = (watch: StoredWatch): number =>
  Math.min(jitteredDueAt(watch), watch.definition.expiresAt ?? Number.POSITIVE_INFINITY);

export const createWatch = (
  input: Pick<StoredWatch, "id" | "threadId" | "projectId" | "label" | "definition">,
  now: number,
): StoredWatch => ({
  ...input,
  status: "active",
  createdAt: now,
  updatedAt: now,
  facts: {
    checks: 0,
    deliveries: 0,
    missedTicks: 0,
    nextDueAt: firstDueAt(input.id, input.definition, now),
    lastCheckedAt: null,
    lastExitCode: null,
    failure: null,
    pending: [],
    machine: null,
  },
});

export const runsCommands = (definition: WatchDefinition): boolean =>
  definition.kind === "until" ||
  (definition.kind === "repeat"
    ? definition.gate !== null
    : Object.keys(definition.machine.sensors).length > 0);

/** The shell checks a watch needs run before its next `TICK`. */
export const dueChecks = (
  { definition, facts }: StoredWatch,
  now: number,
): ReadonlyArray<SensorCheck> => {
  if (definition.kind === "machine") {
    if (facts.machine === null) return [];
    // An overdue timer moves the state before any sensor is read.
    if ((timerDueAt(definition.machine, facts.machine.snapshot) ?? now + 1) <= now) return [];
    const due = facts.machine.sensorDueAt;
    return Object.entries(definition.machine.sensors).flatMap(([name, sensor]) =>
      (due[name] ?? Number.POSITIVE_INFINITY) <= now
        ? [
            {
              name,
              command: sensor.condition,
              cwd: definition.cwd,
              timeoutMs: definition.checkTimeoutMs,
            },
          ]
        : [],
    );
  }
  const gate = definition.kind === "until" ? definition : definition.gate;
  return gate === null
    ? []
    : [{ name: GATE, command: gate.command, cwd: gate.cwd, timeoutMs: gate.checkTimeoutMs }];
};

const quoted = (label: string) => JSON.stringify(label);
const followUp = (instruction: string | null) => (instruction === null ? "" : `\n\n${instruction}`);
const count = (value: number, noun: string) => `${value} ${noun}${value === 1 ? "" : "s"}`;

/** Consumes the current tick and coalesces any later ones already due. */
const advanceRepeat = (facts: WatchFacts, intervalMs: number, now: number): WatchFacts => {
  const next = facts.nextDueAt + intervalMs;
  const missed = next > now ? 0 : Math.floor((now - next) / intervalMs) + 1;
  return {
    ...facts,
    missedTicks: facts.missedTicks + missed,
    nextDueAt: next + missed * intervalMs,
  };
};

const owe = (facts: WatchFacts, ...deliveries: ReadonlyArray<Delivery>): WatchFacts => {
  const pending = [...facts.pending, ...deliveries];
  const dropped = Math.max(0, pending.length - MAX_PENDING);
  return {
    ...facts,
    missedTicks: facts.missedTicks + dropped,
    pending: pending.slice(dropped),
  };
};

const machineDelivery = (label: string, action: MachineAction, key: string): Delivery => {
  const via =
    action.via.kind === "sensor"
      ? `sensor ${quoted(action.via.sensor)} passed`
      : action.via.kind === "after"
        ? "its timer ended"
        : "it is the initial state";
  const entered = `Watch ${quoted(label)} entered state ${quoted(action.state)} (${via}).`;
  return {
    key,
    outcome: action.kind === "wake" ? "completed" : "updated",
    summary: `${label}: ${action.state}`,
    text:
      action.kind === "wake"
        ? `${entered}\n\n${action.text}`
        : `${entered} This is a status update; carry on unless it changes your work.\n\n${action.text}`,
  };
};

interface Settled {
  readonly status: "active" | "satisfied" | "completed";
  readonly facts: WatchFacts;
}

const settleTick = (
  watch: StoredWatch,
  now: number,
  results: ReadonlyArray<CheckResult>,
): Settled => {
  const { definition, label } = watch;
  const last = results.at(-1);
  const facts: WatchFacts =
    last === undefined
      ? watch.facts
      : {
          ...watch.facts,
          checks: watch.facts.checks + 1,
          lastCheckedAt: now,
          lastExitCode: last.exitCode,
        };
  if (definition.kind === "machine") {
    const previous = facts.machine;
    const result = step(definition.machine, previous?.snapshot ?? null, {
      now,
      fired: results.flatMap(({ name, exitCode }) => (exitCode === 0 ? [name] : [])),
    });
    const entered =
      result.snapshot.state !== previous?.snapshot.state ||
      result.snapshot.enteredAt !== previous.snapshot.enteredAt;
    const checked = new Set(results.map(({ name }) => name));
    const sensorDueAt = Object.fromEntries(
      result.active.map((name) => {
        const prior = previous?.sensorDueAt[name];
        const intervalMs = (definition.machine.sensors[name]?.intervalSeconds ?? 1) * 1_000;
        // A state just entered checks sensors that did not run in this tick at once.
        return [
          name,
          checked.has(name) ? now + intervalMs : entered || prior === undefined ? now : prior,
        ];
      }),
    );
    const timer = timerDueAt(definition.machine, result.snapshot);
    const due = [...Object.values(sensorDueAt), ...(timer === undefined ? [] : [timer])];
    return {
      status: result.done ? "completed" : "active",
      facts: owe(
        {
          ...facts,
          machine: { snapshot: result.snapshot, sensorDueAt },
          nextDueAt: due.length === 0 ? now + IDLE_RECHECK_MS : Math.min(...due),
        },
        ...result.actions.map((action, index) =>
          machineDelivery(label, action, `${action.state}@${action.at}:${index}`),
        ),
      ),
    };
  }
  const passed = last === undefined || last.exitCode === 0;
  if (definition.kind === "until") {
    if (!passed) {
      return { status: "active", facts: { ...facts, nextDueAt: now + definition.intervalMs } };
    }
    const met = `Watch ${quoted(label)} is satisfied: its check exited 0 after ${count(facts.checks, "check")}.`;
    return {
      status: "satisfied",
      facts: owe(facts, {
        key: "satisfied",
        outcome: definition.wake === "agent" ? "completed" : "updated",
        summary: `${label}: satisfied`,
        text:
          definition.wake === "agent"
            ? `${met}${followUp(definition.instruction)}`
            : `${met} This is a status update; carry on unless it changes your work.${followUp(definition.instruction)}`,
      }),
    };
  }
  const advanced = advanceRepeat(facts, definition.intervalMs, now);
  return {
    status: "active",
    facts: passed
      ? owe(advanced, {
          key: `tick@${facts.nextDueAt}`,
          outcome: "completed",
          summary: label,
          text: `Watch ${quoted(label)} is due${definition.gate === null ? "" : " and its check exited 0"}. It repeats on its own, so do not re-arm it; end it with awakes_watch action "complete" once its goal is met.\n\n${definition.instruction}`,
        })
      : advanced,
  };
};

const settleExpiry = ({ definition, facts, label }: StoredWatch): WatchFacts => {
  // A repeat watch running out is its normal end; the others ended without what they waited for.
  if (definition.kind === "repeat") return facts;
  const last =
    definition.kind === "machine"
      ? ` It was in state ${quoted(facts.machine?.snapshot.state ?? definition.machine.initial)}.`
      : ` The last exit code was ${facts.lastExitCode ?? "unknown"}.`;
  return owe(facts, {
    key: "expired",
    outcome: "failed",
    summary: `${label}: expired`,
    text: `Watch ${quoted(label)} expired after ${count(facts.checks, "check")} without finishing.${last} It is no longer running; do not re-arm it unless the user still needs it.`,
  });
};

interface LifecycleInput {
  readonly context: { readonly watch: StoredWatch };
  readonly event: WatchEvent;
}

const eventOf = <Type extends WatchEvent["type"]>(event: WatchEvent, _type: Type) =>
  event as Extract<WatchEvent, { readonly type: Type }>;

/** Every final state ignores all events, so an ended watch can never move again. */
const lifecycle = createMachine({
  id: "awakesWatch",
  context: ({ input }: { readonly input: LifecycleInput["context"] }) => input,
  initial: "active",
  states: {
    active: {
      on: {
        TICK: ({ context: { watch }, event }: LifecycleInput) => {
          const { at, results } = eventOf(event, "TICK");
          const { status, facts } = settleTick(watch, at, results);
          return { target: status, context: { watch: { ...watch, facts } } };
        },
        EXPIRE: ({ context: { watch } }: LifecycleInput) => ({
          target: "expired",
          context: { watch: { ...watch, facts: settleExpiry(watch) } },
        }),
        COMPLETE: ({ context: { watch } }: LifecycleInput) => ({
          target: "completed",
          context: { watch: { ...watch, facts: { ...watch.facts, pending: [] } } },
        }),
        CANCEL: ({ context: { watch }, event }: LifecycleInput) => ({
          target: "cancelled",
          context: {
            watch: {
              ...watch,
              facts: {
                ...watch.facts,
                pending: [],
                failure: eventOf(event, "CANCEL").reason ?? null,
              },
            },
          },
        }),
        FAIL: ({ context: { watch }, event }: LifecycleInput) => {
          const { message } = eventOf(event, "FAIL");
          return {
            target: "failed",
            context: {
              watch: {
                ...watch,
                facts: owe(
                  { ...watch.facts, failure: message },
                  {
                    key: "failed",
                    outcome: "failed",
                    summary: `${watch.label}: stopped`,
                    text: `Watch ${quoted(watch.label)} stopped: ${message}`,
                  },
                ),
              },
            },
          };
        },
      },
    },
    satisfied: { type: "final" },
    completed: { type: "final" },
    expired: { type: "final" },
    cancelled: { type: "final" },
    failed: { type: "final" },
  },
  // SAFETY: the transitions above are checked against `LifecycleInput`; XState's own typing wants
  // its schema builder, which this one-context machine does not need.
} as never);

/** Applies one event. An ended watch comes back unchanged. */
export const applyEvent = (watch: StoredWatch, event: WatchEvent): StoredWatch => {
  if (watch.status !== "active") return watch;
  const current = lifecycle.resolveState({ value: watch.status, context: { watch } } as never);
  const [next] = transition(lifecycle, current, event as never);
  const context = next.context as unknown as LifecycleInput["context"];
  return {
    ...context.watch,
    status: next.value as unknown as AwakesWatchStatus,
    updatedAt: event.at,
  };
};

/** Takes the oldest owed delivery off the watch, whether it was sent or skipped. */
export const settleDelivery = (
  watch: StoredWatch,
  now: number,
  outcome: "sent" | "skipped",
): StoredWatch => ({
  ...watch,
  updatedAt: now,
  facts: {
    ...watch.facts,
    pending: watch.facts.pending.slice(1),
    deliveries: watch.facts.deliveries + (outcome === "sent" ? 1 : 0),
    missedTicks: watch.facts.missedTicks + (outcome === "skipped" ? 1 : 0),
  },
});

const SUMMARY_CHARS = 200;
const shorten = (text: string) => {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length <= SUMMARY_CHARS ? line : `${line.slice(0, SUMMARY_CHARS - 1).trimEnd()}…`;
};

const sensorSummary = (definition: WatchDefinition): string => {
  switch (definition.kind) {
    case "until":
      return shorten(definition.command);
    case "repeat":
      return definition.gate === null ? "" : shorten(definition.gate.command);
    case "machine":
      return shorten(
        Object.entries(definition.machine.sensors)
          .map(([name, { condition }]) => `${name}: ${condition}`)
          .join(" · "),
      );
  }
};

const intervalMs = (definition: WatchDefinition): number => {
  if (definition.kind !== "machine") return definition.intervalMs;
  const intervals = Object.values(definition.machine.sensors).map(
    ({ intervalSeconds }) => intervalSeconds * 1_000,
  );
  return intervals.length === 0 ? IDLE_RECHECK_MS : Math.min(...intervals);
};

const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));
const isoOrNull = (at: number | null) => (at === null ? null : iso(at));

export const toRecord = (watch: StoredWatch): AwakesWatchRecord => {
  const { definition, facts } = watch;
  return {
    id: watch.id,
    threadId: watch.threadId,
    projectId: watch.projectId,
    label: watch.label,
    kind: definition.kind,
    status: watch.status,
    ...(definition.kind === "machine"
      ? { currentState: facts.machine?.snapshot.state ?? definition.machine.initial }
      : {}),
    sensorSummary: sensorSummary(definition),
    intervalMs: intervalMs(definition),
    nextDueAt: watch.status === "active" ? iso(jitteredDueAt(watch)) : null,
    expiresAt: isoOrNull(definition.expiresAt),
    lastCheckedAt: isoOrNull(facts.lastCheckedAt),
    lastExitCode: facts.lastExitCode,
    deliveries: facts.deliveries,
    createdAt: iso(watch.createdAt),
    updatedAt: iso(watch.updatedAt),
    failureMessage: facts.failure,
    wakeInstruction: definition.kind === "machine" ? null : definition.instruction,
  };
};
