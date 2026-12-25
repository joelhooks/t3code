import {
  AWAKES_LIMITS,
  AwakesMachineDefinition,
  AwakesWakeWaitReason,
  type AwakesWatchRecord,
  AwakesWatchStatus,
} from "@t3tools/contracts/awakes";
import { ProjectId, ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { createMachine, transition } from "xstate";

import { wakeMessageId, withRepeatWarning } from "./wakeMessage.ts";
import { type MachineAction, MachineSnapshot, step, timerDueAt } from "./machineWatch.ts";
import { pausedSince, pauseNotice, pauseReason, WatchPause } from "./pause.ts";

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

const WakeWait = Schema.Struct({
  /**
   * `stop` and `person` need someone to act. The engine itself releases a `held` queue, or an
   * `idle` one nothing started. The rest are waits before the next send.
   */
  reason: AwakesWakeWaitReason,
  since: Schema.Number,
  until: Schema.NullOr(Schema.Number),
  tries: Schema.Number,
  /** Who made the Stop it waits for. Absent when that was not recorded. */
  stoppedBy: Schema.optional(Schema.Literals(["person", "agent"])),
  /**
   * Why it waits for a person. A second wake set aside for the same cause means that the thread is
   * broken, and then the others wait behind it untried. Absent when a wake waits for something else,
   * or was set aside before causes were recorded.
   */
  cause: Schema.optional(
    Schema.Literals(["unconfirmed", "restart_limit", "error", "broken_thread"]),
  ),
  /** A person acted or another wake arrived since, so this one no longer counts towards that. */
  excused: Schema.optional(Schema.Boolean),
});
export type WakeWait = typeof WakeWait.Type;

/**
 * A message owed to the thread. It is saved with the transition that raised it, and stays owed
 * until the provider takes its prompt.
 */
const Delivery = Schema.Struct({
  /** Stable across restarts and resends, so the thread holds one message however often it is sent. */
  key: Schema.String,
  outcome: Schema.Literals(["completed", "failed", "updated"]),
  summary: Schema.String,
  text: Schema.String,
  raisedAt: Schema.optional(Schema.Number),
  /** The thread accepted the current attempt, which does not mean the agent saw it. */
  accepted: Schema.optional(Schema.Boolean),
  /** Names the command, since the thread refuses a command id it refused before. */
  attempt: Schema.optional(Schema.Number),
  failures: Schema.optional(Schema.Number),
  wait: Schema.optional(WakeWait),
  /** A person asked for it, so it goes before older wakes and skips the idle gap. */
  runNow: Schema.optional(Schema.Boolean),
  /** A person let it go on, so it is sent even if the agent may already have it. */
  letGo: Schema.optional(Schema.Boolean),
  /** T3 Code can't tell whether the agent got it. The thread's other watches may pass it. */
  unconfirmed: Schema.optional(Schema.Boolean),
  /** The agent may already have it, so every later send says so. */
  mayRepeat: Schema.optional(Schema.Boolean),
  /**
   * The thread was never offered it, so what the watch raises next can still join it. Cleared before
   * the send, since nothing added to the text after that would reach the agent.
   */
  unsent: Schema.optional(Schema.Boolean),
  /** What `text` was made of when it says more than one thing. Those left out only count. */
  folded: Schema.optional(
    Schema.Struct({
      parts: Schema.Array(Schema.Struct({ text: Schema.String, times: Schema.Number })),
      leftOut: Schema.Number,
    }),
  ),
});
export type Delivery = typeof Delivery.Type;

/** Something to show in the thread that wakes nobody, so nothing of a wake's applies to it. */
const Notice = Schema.Struct({
  key: Schema.String,
  text: Schema.String,
  /** Failed tries. Each names a new command, since the thread refuses an id it refused before. */
  tries: Schema.optional(Schema.Number),
  until: Schema.optional(Schema.Number),
  /** About the thread's watches together, so it is not one of this watch's deliveries. */
  isWarning: Schema.optional(Schema.Boolean),
});
export type Notice = typeof Notice.Type;

const WatchFacts = Schema.Struct({
  checks: Schema.Number,
  deliveries: Schema.Number,
  missedTicks: Schema.Number,
  /** The un-jittered anchor, so the cadence never drifts. */
  nextDueAt: Schema.Number,
  lastCheckedAt: Schema.NullOr(Schema.Number),
  lastExitCode: Schema.NullOr(Schema.Number),
  failure: Schema.NullOr(Schema.String),
  /** Set while its thread may not have commands run for it. */
  paused: Schema.optional(WatchPause),
  pending: Schema.Array(Delivery),
  notices: Schema.Array(Notice).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /** The message whose turn the agent is still taking. */
  turn: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  lastTurnEndedAt: Schema.NullOr(Schema.Number).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** Where the thread is moving to. Until it is there or stays here, the watch does nothing. */
  movingTo: Schema.optional(Schema.String),
  movingSince: Schema.optional(Schema.Number),
  /** When this watch's wake last made the thread warn that its watches wake it often. */
  warnedAt: Schema.optional(Schema.Number),
  /** Messages of a cancelled wake still to take out of the thread's queue. */
  withdraw: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /** Wakes taken in the last day: a power cut can lose the thread's own copy. */
  recent: Schema.Array(Schema.Struct({ delivery: Delivery, at: Schema.Number })).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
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
  /** The provider session whose turn armed it. Absent when no turn ran, or from before this was saved. */
  armedBy: Schema.optional(ProviderThreadId),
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
  /** It could not run at all, which only the last check at a deadline may report. */
  readonly couldNotRun?: boolean;
}

export type WatchEvent =
  | { readonly type: "TICK"; readonly at: number; readonly results: ReadonlyArray<CheckResult> }
  /** The deadline passed, with what the last checks said. One that passed is a match instead. */
  | { readonly type: "EXPIRE"; readonly at: number; readonly results: ReadonlyArray<CheckResult> }
  | { readonly type: "COMPLETE"; readonly at: number }
  | { readonly type: "CANCEL"; readonly at: number; readonly reason?: string }
  | { readonly type: "FAIL"; readonly at: number; readonly message: string };

const GATE = "check";
/** A machine state with no sensors and no timer is looked at this often. */
const IDLE_RECHECK_MS = 86_400_000;
const MAX_NOTICES = 20;
/** Taken wakes to keep for a power cut that loses the thread's own copy. */
const MAX_RECENT = 20;
/** Half of what one turn may take, as a warning and the turn's own context can still join it. */
const MAX_FOLDED_CHARS = 60_000;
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

/** A repeat waits for its last wake's turn to end, or a long turn would always find one queued. */
const waitsForTurn = ({ definition, facts }: StoredWatch): boolean =>
  definition.kind === "repeat" && (facts.pending.length > 0 || facts.turn !== null);

/** When the watch next needs a look: its due time or its expiry, whichever comes first. */
export const wakeAt = (watch: StoredWatch): number =>
  watch.facts.movingTo !== undefined
    ? Number.POSITIVE_INFINITY
    : Math.min(
        waitsForTurn(watch) ? Number.POSITIVE_INFINITY : jitteredDueAt(watch),
        watch.definition.expiresAt ?? Number.POSITIVE_INFINITY,
      );

export const createWatch = (
  input: Pick<StoredWatch, "id" | "threadId" | "projectId" | "label" | "definition" | "armedBy">,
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
    notices: [],
    turn: null,
    lastTurnEndedAt: null,
    withdraw: [],
    recent: [],
    machine: null,
  },
});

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

/**
 * The checks to run once more before a watch expires, however long ago that was: the server can have
 * been down since. A repeat gets the follow-up it still owed, but no new one.
 */
export const lastChecks = (watch: StoredWatch): ReadonlyArray<SensorCheck> => {
  const { definition, facts } = watch;
  const { expiresAt } = definition;
  if (definition.kind === "repeat") return owesLastTick(watch) ? dueChecks(watch, 0) : [];
  if (definition.kind !== "machine" || facts.machine === null || expiresAt === null) {
    return dueChecks(watch, expiresAt ?? 0);
  }
  const { snapshot, sensorDueAt } = facts.machine;
  const due = Object.fromEntries(Object.keys(sensorDueAt).map((name) => [name, expiresAt]));
  const now = { ...facts, machine: { snapshot, sensorDueAt: due } };
  return dueChecks({ ...watch, facts: now }, expiresAt);
};

/** Whether a machine still has to move, by the time of its deadline, before its last checks. */
export const isBehindDeadline = ({ definition, facts }: StoredWatch): boolean => {
  if (definition.kind !== "machine" || definition.expiresAt === null) return false;
  if (facts.machine === null) return true;
  const due = timerDueAt(definition.machine, facts.machine.snapshot);
  return due !== undefined && due <= definition.expiresAt;
};

const owesLastTick = (watch: StoredWatch): boolean =>
  !waitsForTurn(watch) && jitteredDueAt(watch) <= (watch.definition.expiresAt ?? 0);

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

/** Adds what a watch raised to its wake that still waits. The same thing again only counts. */
const fold = (label: string, waiting: Delivery, next: Delivery): Delivery => {
  const known = waiting.folded ?? { parts: [{ text: waiting.text, times: 1 }], leftOut: 0 };
  const again = known.parts.find(({ text }) => text === next.text);
  // Moved to the end, so that the last thing it says is always the last that happened.
  const all = [
    ...known.parts.filter((part) => part !== again),
    { text: next.text, times: (again?.times ?? 0) + 1 },
  ];
  let chars = 0;
  const fits = all.findLastIndex(({ text }) => (chars += text.length) > MAX_FOLDED_CHARS) + 1;
  const parts = all.slice(fits);
  const timesOf = (some: typeof all) => some.reduce((sum, { times }) => sum + times, 0);
  const leftOut = known.leftOut + timesOf(all.slice(0, fits));
  const total = leftOut + timesOf(parts);
  const contents =
    leftOut === 0
      ? "This is all of it"
      : `The oldest ${leftOut === 1 ? "one is" : `${leftOut} are`} left out, and this is the rest`;
  return {
    ...waiting,
    outcome: waiting.outcome === "failed" ? "failed" : next.outcome,
    summary: `${next.summary} (${total})`,
    text: [
      `Watch ${quoted(label)} came due ${total} times before it could wake you. ${contents}, the latest last.`,
      ...parts.map(
        ({ text, times }, index) =>
          `## ${index + 1}${times === 1 ? "" : ` (${times} times)`}\n\n${text}`,
      ),
    ].join("\n\n"),
    folded: { parts, leftOut },
  };
};

/** Owes the thread a wake. Only one per watch ever waits here, so more that comes due joins it. */
const owe = (
  facts: WatchFacts,
  label: string,
  raisedAt: number,
  ...deliveries: ReadonlyArray<Delivery>
): WatchFacts => {
  const pending = [...facts.pending];
  for (const delivery of deliveries) {
    const waiting = pending.at(-1);
    if (waiting?.unsent === true) pending[pending.length - 1] = fold(label, waiting, delivery);
    else pending.push({ ...delivery, raisedAt, unsent: true });
  }
  return { ...facts, pending };
};

const show = (facts: WatchFacts, ...notices: ReadonlyArray<Notice>): WatchFacts =>
  notices.length === 0
    ? facts
    : { ...facts, notices: [...facts.notices, ...notices].slice(-MAX_NOTICES) };

const enteredState = (label: string, action: MachineAction): string => {
  const via =
    action.via.kind === "sensor"
      ? `sensor ${quoted(action.via.sensor)} passed`
      : action.via.kind === "after"
        ? "its timer ended"
        : "it is the initial state";
  return `Watch ${quoted(label)} entered state ${quoted(action.state)} (${via}).\n\n${action.text}`;
};

/** Whether nothing this watch has to say wakes the agent, its expiry and failure included. */
const onlyShows = (definition: WatchDefinition): boolean =>
  definition.kind === "until" && definition.wake === "notify";

interface Settled {
  readonly status: "active" | "satisfied" | "completed";
  readonly facts: WatchFacts;
}

const settleTick = (
  watch: StoredWatch,
  now: number,
  results: ReadonlyArray<CheckResult>,
  expires = false,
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
    const actions = result.actions.map((action, index) => ({
      ...action,
      key: `${action.state}@${action.at}:${index}`,
      text: enteredState(label, action),
    }));
    return {
      status: result.done ? "completed" : "active",
      facts: owe(
        show(
          {
            ...facts,
            machine: { snapshot: result.snapshot, sensorDueAt },
            nextDueAt: due.length === 0 ? now + IDLE_RECHECK_MS : Math.min(...due),
          },
          ...actions.flatMap(({ kind, key, text }) => (kind === "notify" ? [{ key, text }] : [])),
        ),
        label,
        now,
        ...actions.flatMap(({ kind, key, text, state }) =>
          kind === "wake"
            ? [{ key, outcome: "completed" as const, summary: `${label}: ${state}`, text }]
            : [],
        ),
      ),
    };
  }
  const passed = last === undefined || last.exitCode === 0;
  if (definition.kind === "until") {
    if (!passed) {
      return { status: "active", facts: { ...facts, nextDueAt: now + definition.intervalMs } };
    }
    const text = `Watch ${quoted(label)} is satisfied: its check exited 0 after ${count(facts.checks, "check")}.${followUp(definition.instruction)}`;
    return {
      status: "satisfied",
      facts: onlyShows(definition)
        ? show(facts, { key: "satisfied", text })
        : owe(facts, label, now, {
            key: "satisfied",
            outcome: "completed",
            summary: `${label}: satisfied`,
            text,
          }),
    };
  }
  const advanced = advanceRepeat(facts, definition.intervalMs, now);
  return {
    status: "active",
    facts: passed
      ? owe(advanced, label, now, {
          key: `tick@${facts.nextDueAt}`,
          outcome: "completed",
          summary: label,
          text: `Watch ${quoted(label)} is due${definition.gate === null ? "" : " and its check exited 0"}. ${expires ? "It has reached its end, so this is its last." : 'It repeats on its own, so do not re-arm it; end it with awakes_watch action "complete" once its goal is met.'}\n\n${definition.instruction}`,
        })
      : advanced,
  };
};

const ARM_AGAIN_UNLESS_TOLD =
  " If it doesn't say what to do on expiry, arm it again only if it's still needed.";
const ARM_AGAIN = " Arm it again only if it's still needed.";
const EXPIRED_END_WITH_INSTRUCTION = `It is no longer running. Follow the instruction above.${ARM_AGAIN_UNLESS_TOLD}`;
const EXPIRED_END_WITHOUT_INSTRUCTION = `It is no longer running.${ARM_AGAIN}`;

/** The text of a wake for a thread that may not arm a watch any more, such as on another provider. */
export const withoutArmingAgain = (text: string): string =>
  text.replaceAll(ARM_AGAIN_UNLESS_TOLD, "").replaceAll(ARM_AGAIN, "");

const lastCheckNote = (results: ReadonlyArray<CheckResult>): string => {
  if (results.some(({ couldNotRun }) => couldNotRun === true)) {
    return " Its last check, after the deadline, could not run.";
  }
  return results.some(({ exitCode }) => exitCode === null)
    ? " Its last check, after the deadline, timed out."
    : "";
};

const settleExpiry = (
  watch: StoredWatch,
  now: number,
  results: ReadonlyArray<CheckResult>,
): WatchFacts => {
  const { definition, facts, label } = watch;
  // A repeat watch running out is its normal end, unless it was paused; the others ended without
  // what they waited for.
  if (definition.kind === "repeat" && facts.paused === undefined) return facts;
  const last =
    definition.kind === "machine"
      ? ` It was in state ${quoted(facts.machine?.snapshot.state ?? definition.machine.initial)}.`
      : ` The last exit code was ${facts.lastExitCode ?? "unknown"}.`;
  const header = `Watch ${quoted(label)} expired after ${count(facts.checks, "check")} without finishing.${last}${lastCheckNote(results)}${pausedSince(watch)}`;
  const instruction =
    definition.kind !== "machine" &&
    definition.instruction !== null &&
    definition.instruction.length > 0
      ? definition.instruction
      : null;
  if (onlyShows(definition)) {
    return show(facts, { key: "expired", text: `${header}${followUp(instruction)}` });
  }
  const limit = AWAKES_LIMITS.maxInstructionChars;
  const text =
    instruction === null
      ? `${header} ${EXPIRED_END_WITHOUT_INSTRUCTION}`
      : instruction.length > limit
        ? `${header}\n\n${instruction.slice(0, limit)}\n\nThe saved instruction was truncated to its first ${limit.toLocaleString("en-US")} characters (${count(instruction.length - limit, "character")} cut).\n\n${EXPIRED_END_WITH_INSTRUCTION}`
        : `${header}\n\n${instruction}\n\n${EXPIRED_END_WITH_INSTRUCTION}`;
  return owe(facts, label, now, {
    key: "expired",
    outcome: "failed",
    summary: `${label}: expired`,
    text,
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
        EXPIRE: ({ context: { watch }, event }: LifecycleInput) => {
          const { at, results } = eventOf(event, "EXPIRE");
          const { expiresAt, kind } = watch.definition;
          // A repeat or a machine gets what was due by the deadline, and nothing from after it.
          const asOf = kind === "until" ? at : (expiresAt ?? at);
          // Without its checks a paused watch has nothing to go by, and no result reads as a pass.
          const isUnchecked = watch.facts.paused !== undefined && results.length === 0;
          const last =
            isUnchecked || (kind === "repeat" && !owesLastTick(watch))
              ? { status: "active" as const, facts: watch.facts }
              : settleTick(watch, asOf, results, true);
          return last.status === "active"
            ? {
                target: "expired",
                context: {
                  watch: {
                    ...watch,
                    facts: settleExpiry({ ...watch, facts: last.facts }, at, results),
                  },
                },
              }
            : { target: last.status, context: { watch: { ...watch, facts: last.facts } } };
        },
        COMPLETE: ({ context: { watch } }: LifecycleInput) => ({
          target: "completed",
          context: {
            watch: { ...watch, facts: { ...watch.facts, pending: [], notices: [], recent: [] } },
          },
        }),
        CANCEL: ({ context: { watch }, event }: LifecycleInput) => ({
          target: "cancelled",
          context: {
            watch: {
              ...watch,
              facts: {
                ...watch.facts,
                pending: [],
                notices: [],
                recent: [],
                failure: eventOf(event, "CANCEL").reason ?? null,
              },
            },
          },
        }),
        FAIL: ({ context: { watch }, event }: LifecycleInput) => {
          const { message } = eventOf(event, "FAIL");
          const facts = { ...watch.facts, failure: message };
          const text = `Watch ${quoted(watch.label)} stopped: ${message}`;
          return {
            target: "failed",
            context: {
              watch: {
                ...watch,
                facts: onlyShows(watch.definition)
                  ? show(facts, { key: "failed", text })
                  : owe(facts, watch.label, event.at, {
                      key: "failed",
                      outcome: "failed",
                      summary: `${watch.label}: stopped`,
                      text,
                    }),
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

const RECENT_MS = 24 * 60 * 60 * 1_000;

/** Takes the oldest owed delivery off the watch: the agent has it, or a person dropped it. */
export const settleDelivery = (
  watch: StoredWatch,
  now: number,
  outcome: "taken" | "dropped",
): StoredWatch => {
  const { definition, facts } = watch;
  const [settled, ...pending] = facts.pending;
  if (settled === undefined) return watch;
  if (outcome === "dropped") {
    return {
      ...watch,
      updatedAt: now,
      facts: {
        ...facts,
        pending,
        missedTicks: facts.missedTicks + 1,
        ...(definition.kind === "repeat" ? { nextDueAt: now + definition.intervalMs } : {}),
      },
    };
  }
  const { wait: _wait, folded: _folded, ...delivery } = settled;
  // Repeat ticks all say the same, so only the last is worth sending again.
  const recent = definition.kind === "repeat" ? [] : facts.recent;
  return {
    ...watch,
    updatedAt: now,
    facts: {
      ...facts,
      pending,
      deliveries: facts.deliveries + 1,
      turn: wakeMessageId(watch.id, delivery.key),
      recent: [...recent.filter(({ at }) => at > now - RECENT_MS), { delivery, at: now }].slice(
        -MAX_RECENT,
      ),
    },
  };
};

/** Takes a notice the thread now shows off the watch. */
export const settleNotice = (watch: StoredWatch, key: string): StoredWatch => {
  const notices = watch.facts.notices.filter((notice) => notice.key !== key);
  const isWarning = watch.facts.notices.some((notice) => notice.key === key && notice.isWarning);
  return notices.length === watch.facts.notices.length
    ? watch
    : {
        ...watch,
        facts: {
          ...watch.facts,
          notices,
          deliveries: watch.facts.deliveries + (isWarning ? 0 : 1),
        },
      };
};

/** Warns the person that the thread's watches wake it often. Nothing waits for it. */
export const warnOfOften = (watch: StoredWatch, now: number, wakes: number): StoredWatch => ({
  ...watch,
  facts: {
    ...show(watch.facts, {
      key: `often@${now}`,
      text: `Watches woke this thread ${wakes} times in the last hour. Each wake is a turn, and other agents' mail has to fit in between. Check whether every watch here is still needed, or could check less often.`,
      isWarning: true,
    }),
    warnedAt: now,
  },
});

export const retryNotice = (
  watch: StoredWatch,
  key: string,
  retry: Required<Pick<Notice, "tries" | "until">>,
): StoredWatch => ({
  ...watch,
  facts: {
    ...watch.facts,
    notices: watch.facts.notices.map((notice) =>
      notice.key === key ? { ...notice, ...retry } : notice,
    ),
  },
});

/** Only `notify` was ever raised as this, from when it was still sent like a wake. */
export const isOldNotice = ({ accepted, outcome }: Delivery): boolean =>
  outcome === "updated" && accepted !== true;

/** Shows what an older server would have sent as a wake, and which the thread never got. */
export const showInstead = (watch: StoredWatch, { key, text }: Delivery): StoredWatch => {
  const pending = watch.facts.pending.filter((delivery) => delivery.key !== key);
  return pending.length === watch.facts.pending.length
    ? watch
    : { ...watch, facts: show({ ...watch.facts, pending }, { key, text }) };
};

/** Drops the oldest owed wake of a watch that goes on, and takes its message out of the thread. */
export const dropWake = (watch: StoredWatch, now: number): StoredWatch => {
  const [owed] = watch.facts.pending;
  if (owed === undefined) return watch;
  const dropped = settleDelivery(watch, now, "dropped");
  return {
    ...dropped,
    facts: {
      ...dropped.facts,
      withdraw: [...dropped.facts.withdraw, wakeMessageId(watch.id, owed.key)],
    },
  };
};

/** A repeat's next interval starts here, whatever its last turn took. */
export const endTurn = (watch: StoredWatch, endedAt: number): StoredWatch => ({
  ...watch,
  facts: {
    ...watch.facts,
    turn: null,
    lastTurnEndedAt: endedAt,
    ...(watch.definition.kind === "repeat"
      ? { nextDueAt: endedAt + watch.definition.intervalMs }
      : {}),
  },
});

/** Changes the oldest owed delivery, the only one ever sent. */
export const updateWake = (watch: StoredWatch, change: Partial<Delivery>): StoredWatch => {
  const [first, ...rest] = watch.facts.pending;
  if (first === undefined) return watch;
  return {
    ...watch,
    facts: { ...watch.facts, pending: [{ ...first, ...change }, ...rest] },
  };
};

/** Owes a wake again that the thread's database lost or never gave the agent. */
export const reopenWake = (
  watch: StoredWatch,
  delivery: Delivery,
  reopened: Pick<Delivery, "accepted" | "mayRepeat">,
): StoredWatch => ({
  ...watch,
  facts: {
    ...watch.facts,
    pending: [{ ...delivery, ...reopened }, ...watch.facts.pending],
    deliveries: Math.max(0, watch.facts.deliveries - 1),
    recent: watch.facts.recent.filter((entry) => entry.delivery.key !== delivery.key),
    turn: watch.facts.turn === wakeMessageId(watch.id, delivery.key) ? null : watch.facts.turn,
  },
});

/**
 * Ends an active watch, or cancels the wake an ended one still owes. The message goes on a list to
 * be withdrawn even if no send was noted: the server can stop between a send and its note.
 */
export const endWatch = (
  watch: StoredWatch,
  event: Extract<WatchEvent, { readonly type: "COMPLETE" | "CANCEL" }>,
): StoredWatch => {
  const [owed] = watch.facts.pending;
  const ended =
    watch.status === "active"
      ? pauseForMove(applyEvent(watch, event), undefined, event.at)
      : {
          ...watch,
          status: "cancelled" as const,
          updatedAt: event.at,
          facts: { ...watch.facts, pending: [], recent: [], movingTo: undefined },
        };
  return owed === undefined
    ? ended
    : {
        ...ended,
        facts: {
          ...ended.facts,
          withdraw: [...ended.facts.withdraw, wakeMessageId(watch.id, owed.key)],
        },
      };
};

/** Pauses a watch while its thread moves to `label`, or lets it go on when that is undefined. */
export const pauseForMove = (
  watch: StoredWatch,
  label: string | undefined,
  at: number,
): StoredWatch =>
  watch.facts.movingTo === label
    ? watch
    : {
        ...watch,
        facts: {
          ...watch.facts,
          movingTo: label,
          movingSince: label === undefined ? undefined : (watch.facts.movingSince ?? at),
        },
      };

/** Ends a watch whose thread is gone from here, with what it still owed. */
export const leaveThread = (
  watch: StoredWatch,
  stop: Extract<WatchEvent, { readonly type: "CANCEL" }>,
): StoredWatch => {
  const ended = applyEvent(watch, stop);
  return {
    ...ended,
    updatedAt: stop.at,
    facts: {
      ...ended.facts,
      failure: stop.reason ?? null,
      pending: [],
      notices: [],
      recent: [],
      turn: null,
      withdraw: [],
      movingTo: undefined,
    },
  };
};

const WATCHES_STAYED =
  "Watches this thread had armed before it moved stayed on the source machine and ended there, so nothing here wakes this thread for them. Check what each one waited for, and wait for it again here only if that is still needed.";

/** What the thread waited for, for the machine it moves to. */
export const moveReport = (
  watches: ReadonlyArray<StoredWatch>,
): { readonly summary: string; readonly sections: ReadonlyArray<string> } | undefined => {
  const sections = watches.flatMap((watch) => {
    const { definition, facts, label, status } = watch;
    // One the thread still has by now is one whose fate could not be read.
    const owed = facts.pending.map(({ accepted, mayRepeat, text, unconfirmed }) =>
      accepted === true || mayRepeat === true || unconfirmed === true
        ? withRepeatWarning(text)
        : text,
    );
    if (status !== "active" && owed.length + facts.notices.length === 0) return [];
    const checks =
      definition.kind === "machine"
        ? [
            `It was in state ${quoted(facts.machine?.snapshot.state ?? definition.machine.initial)} of this machine:`,
            JSON.stringify(definition.machine),
          ]
        : [
            ...(definition.kind === "repeat"
              ? [`It repeated every ${definition.intervalMs / 1_000} seconds.`]
              : []),
            ...dueChecks(watch, 0).map(
              ({ command, cwd }) => `It ran this command in ${cwd} until it exited 0: ${command}`,
            ),
            ...(definition.instruction === null ? [] : [`Then: ${definition.instruction}`]),
          ];
    const deadline =
      definition.expiresAt === null ? [] : [`Its deadline was ${iso(definition.expiresAt)}.`];
    return [
      [
        `## Watch ${quoted(label)}`,
        ...(status === "active"
          ? [`It was still waiting.${pausedSince(watch)}`, ...checks, ...deadline]
          : []),
        ...owed.map((text) => `It had fired, and this did not reach the thread:\n\n${text}`),
        ...facts.notices.map(
          ({ text }) => `The thread was still to show this, which asks nothing of you:\n\n${text}`,
        ),
      ].join("\n\n"),
    ];
  });
  return sections.length === 0 ? undefined : { summary: WATCHES_STAYED, sections };
};

const raisedAtOf = (watch: StoredWatch, delivery: Delivery): number =>
  delivery.raisedAt ?? watch.updatedAt;

/** Whether a wake waits for a person on its own account, so that it holds back only its own watch. */
export const isSetAside = ({ accepted, wait }: Delivery): boolean =>
  accepted !== true && wait?.reason === "person" && wait.cause !== "broken_thread";

/** An agent often stops a thread just before it sends something new, which lets its wakes go. */
const AGENT_STOP_GRACE_MS = 60_000;

/**
 * From when a person should hear that the watch's wake waits for them. Never after a person's own
 * Stop, as they know, nor after one that did not record who made it.
 */
export const needsPersonFrom = ({ facts: { pending } }: StoredWatch): number | undefined => {
  const [owed] = pending;
  if (owed?.wait === undefined || owed.accepted === true) return undefined;
  const { reason, since, stoppedBy } = owed.wait;
  if (reason === "person") return since;
  return reason === "stop" && stoppedBy === "agent" ? since + AGENT_STOP_GRACE_MS : undefined;
};

/** Whether two wakes in a row were set aside for the same cause, so that a third would be too. */
export const isThreadBroken = (threadWatches: ReadonlyArray<StoredWatch>): boolean => {
  const causes = threadWatches.flatMap(({ facts: { pending } }) => {
    const [owed] = pending;
    if (owed === undefined || !isSetAside(owed) || owed.wait?.excused === true) return [];
    const cause = owed.wait?.cause ?? (owed.unconfirmed === true ? "unconfirmed" : undefined);
    return cause === undefined ? [] : [cause];
  });
  return new Set(causes).size < causes.length;
};

/** Starts the count of `isThreadBroken` again, and lets go of what waited behind a broken thread. */
export const excuseWake = (watch: StoredWatch): StoredWatch => {
  const [owed] = watch.facts.pending;
  if (owed?.wait?.cause === "broken_thread") return updateWake(watch, { wait: undefined });
  if (owed?.wait === undefined || !isSetAside(owed) || owed.wait.excused === true) return watch;
  return updateWake(watch, { wait: { ...owed.wait, excused: true } });
};

/**
 * What a thread's watches deliver next: the wake it has, the one a person ran, or the oldest. One
 * set aside for a person comes last.
 */
export const nextWake = (
  watches: ReadonlyArray<StoredWatch>,
): { readonly watch: StoredWatch; readonly delivery: Delivery } | undefined =>
  watches
    .flatMap((watch) => {
      const [delivery] = watch.facts.pending;
      return delivery === undefined ? [] : [{ watch, delivery }];
    })
    .toSorted(
      (left, right) =>
        Number(right.delivery.accepted === true) - Number(left.delivery.accepted === true) ||
        Number(isSetAside(left.delivery)) - Number(isSetAside(right.delivery)) ||
        Number(right.delivery.runNow === true) - Number(left.delivery.runNow === true) ||
        raisedAtOf(left.watch, left.delivery) - raisedAtOf(right.watch, right.delivery),
    )[0];

/**
 * What keeps back the watch's oldest wake. A thread takes one wake at a time, so it also waits for
 * whatever the wake ahead of it does, and for a person before any retry of its own.
 */
export const wakeWaitOf = (
  watch: StoredWatch,
  threadWatches: ReadonlyArray<StoredWatch>,
): WakeWait | undefined => {
  const [owed] = watch.facts.pending;
  if (owed === undefined) return undefined;
  if (watch.facts.movingTo !== undefined) {
    const since = owed.wait?.since ?? raisedAtOf(watch, owed);
    return { reason: "held", since, until: null, tries: 0 };
  }
  if (isSetAside(owed)) return owed.wait;
  const ahead = nextWake(threadWatches)?.delivery.wait;
  return ahead?.until === null ? ahead : (owed.wait ?? ahead);
};

const IN_DOUBT_NOTICE =
  "T3 Code can't tell whether the agent got this wake, so it waits for you. Run it or send a message in this thread to send it again, or drop it.";

/** Since when an active watch runs no checks. Paused twice, that is since the first of the two. */
const pausedFrom = ({ status, updatedAt, facts }: StoredWatch): number | null => {
  const { movingSince = updatedAt, movingTo, paused } = facts;
  const since = [
    ...(paused === undefined ? [] : [paused.since]),
    ...(movingTo === undefined ? [] : [movingSince]),
  ];
  return status !== "active" || since.length === 0 ? null : Math.min(...since);
};

/** The one text for a watch that is paused twice, as nothing else can change until the move ends. */
const movingNotice = (label: string, watch: StoredWatch): string => {
  const reason = pauseReason(watch);
  const goesOn = reason === null ? "it goes on here" : `it stays paused here, because ${reason}`;
  return `Paused while this thread moves to ${label}. If the move fails, ${goesOn}. If not, it ends here, and the thread is told there what it waited for.`;
};

const BROKEN_THREAD_NOTICE =
  "This wake is waiting behind a broken thread. Two in a row got stuck here, so T3 Code has not tried it. Send a message, or run or drop any wake that waits here, to let it through.";

const waitNotice = (wait: WakeWait): string => {
  const next = wait.until === null ? "" : ` T3 Code tries again at ${iso(wait.until)}.`;
  switch (wait.reason) {
    case "stop":
      return wait.stoppedBy === "agent"
        ? "A wake is waiting because an agent stopped this thread. It goes on when that agent writes here again, or when you run it or send a message. You can also drop it."
        : `A wake is waiting because ${wait.stoppedBy === "person" ? "a person stopped this thread" : "this thread was stopped"}. Run it or send a message to let it through, or drop it.`;
    case "person":
      if (wait.cause === "broken_thread") return BROKEN_THREAD_NOTICE;
      return "A wake is waiting for you. Run it or send a message in this thread to let it through, or drop it.";
    case "held":
    case "idle":
      return `A wake is waiting in this thread's queue.${next}`;
    case "usage_limit":
      return `A wake is waiting for the provider's usage limit.${next}`;
    case "failed":
      return `A wake has not reached the agent: the provider failed first.${next}`;
    case "refused":
      return `A wake has not reached the agent: the thread refused it.${next}`;
  }
};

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

/** `wait` and `threadBroken` are what the thread's watches together make of this one's wake. */
export const toRecord = (
  watch: StoredWatch,
  wait: WakeWait | undefined,
  threadBroken: boolean,
): AwakesWatchRecord => {
  const { definition, facts } = watch;
  const paused = pauseNotice(watch);
  const inDoubt = wait?.reason === "person" && facts.pending[0]?.unconfirmed === true;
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
    nextDueAt:
      watch.status === "active" && paused === null && facts.movingTo === undefined
        ? iso(jitteredDueAt(watch))
        : null,
    expiresAt: isoOrNull(definition.expiresAt),
    lastCheckedAt: isoOrNull(facts.lastCheckedAt),
    lastExitCode: facts.lastExitCode,
    deliveries: facts.deliveries,
    createdAt: iso(watch.createdAt),
    updatedAt: iso(watch.updatedAt),
    waitingWake:
      wait === undefined
        ? null
        : {
            reason: wait.reason,
            retryAt: isoOrNull(wait.until),
            since: iso(wait.since),
            holdsOthers: wait.reason === "stop" || (wait.reason === "person" && threadBroken),
            ...(facts.movingTo === undefined ? {} : { canRun: false }),
          },
    pausedAt: isoOrNull(pausedFrom(watch)),
    failureMessage:
      facts.movingTo !== undefined
        ? movingNotice(facts.movingTo, watch)
        : [
            wait === undefined ? facts.failure : inDoubt ? IN_DOUBT_NOTICE : waitNotice(wait),
            paused,
          ]
            .filter((notice) => notice !== null)
            .join(" ") || null,
    wakeInstruction: definition.kind === "machine" ? null : definition.instruction,
  };
};
