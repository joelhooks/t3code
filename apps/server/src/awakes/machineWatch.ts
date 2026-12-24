import { AWAKES_LIMITS, type AwakesMachineDefinition } from "@t3tools/contracts/awakes";
import * as Schema from "effect/Schema";
import { createMachine, initialTransition, transition } from "xstate";
import type { AnyStateMachine } from "xstate";

/**
 * Steps a machine watch purely with XState 6 `transition()`. Nothing here starts an actor, runs a
 * sensor or schedules a timer; the caller feeds in the sensors that fired and the current time.
 */

const LIMITS = {
  historyEntries: 64,
  maxEntryActions: 8,
  maxSensors: 16,
  maxStates: 32,
  /** A timer cycle that slept through downtime catches up over later steps. */
  maxTimerTransitionsPerStep: 1_024,
  maxSeconds: 366 * 24 * 60 * 60,
  minSeconds: 1,
} as const;

const NAME = /^[A-Za-z0-9_-]{1,64}$/u;

const MachineVia = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("initial") }),
  Schema.Struct({ kind: Schema.Literal("sensor"), sensor: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("after") }),
]);
export type MachineVia = typeof MachineVia.Type;

const MachineHistoryEntry = Schema.Struct({
  enteredAt: Schema.Number,
  state: Schema.String,
  via: MachineVia,
});
type MachineHistoryEntry = typeof MachineHistoryEntry.Type;

export const MachineSnapshot = Schema.Struct({
  enteredAt: Schema.Number,
  history: Schema.Array(MachineHistoryEntry),
  state: Schema.String,
});
export type MachineSnapshot = typeof MachineSnapshot.Type;

export interface MachineAction {
  readonly at: number;
  readonly kind: "wake" | "notify";
  readonly state: string;
  readonly text: string;
  readonly via: MachineVia;
}

export interface MachineStep {
  /** Entry actions of every state entered in this step, in entry order. */
  readonly actions: ReadonlyArray<MachineAction>;
  /** Sensors the current state listens to; empty once done. */
  readonly active: ReadonlyArray<string>;
  readonly done: boolean;
  readonly snapshot: MachineSnapshot;
}

const secondsProblem = (seconds: number, maxSeconds: number) =>
  Number.isFinite(seconds) && seconds >= LIMITS.minSeconds && seconds <= maxSeconds
    ? undefined
    : `must be between ${LIMITS.minSeconds} and ${maxSeconds}`;

const reachesFinalState = (def: AwakesMachineDefinition): boolean => {
  const seen = new Set([def.initial]);
  // A Set visits members added while iterating, so this walks the whole graph.
  for (const name of seen) {
    const state = def.states[name];
    if (state?.final === true) return true;
    for (const target of Object.values(state?.on ?? {})) seen.add(target);
    if (state?.after !== undefined) seen.add(state.after.target);
  }
  return false;
};

/** The first thing wrong with a definition, naming its field, or undefined when it can run. */
export const machineProblem = (def: AwakesMachineDefinition): string | undefined => {
  const states = Object.entries(def.states);
  const sensors = Object.entries(def.sensors);
  if (states.length > LIMITS.maxStates) return `states: at most ${LIMITS.maxStates}`;
  if (sensors.length > LIMITS.maxSensors) return `sensors: at most ${LIMITS.maxSensors}`;
  for (const [name, sensor] of sensors) {
    if (!NAME.test(name)) return `sensors.${name}: name must match ${NAME.source}`;
    const problem = secondsProblem(sensor.intervalSeconds, AWAKES_LIMITS.maxIntervalMs / 1_000);
    if (problem !== undefined) return `sensors.${name}.intervalSeconds: ${problem}`;
  }
  if (!Object.hasOwn(def.states, def.initial)) return `initial: unknown state "${def.initial}"`;
  for (const [name, state] of states) {
    const field = `states.${name}`;
    if (!NAME.test(name)) return `${field}: name must match ${NAME.source}`;
    if (state.final === true && (state.on !== undefined || state.after !== undefined)) {
      return `${field}: a final state takes no transitions (on, after)`;
    }
    for (const [sensor, target] of Object.entries(state.on ?? {})) {
      if (!Object.hasOwn(def.sensors, sensor)) return `${field}.on: unknown sensor "${sensor}"`;
      if (!Object.hasOwn(def.states, target)) {
        return `${field}.on.${sensor}: unknown target state "${target}"`;
      }
    }
    if (state.after !== undefined) {
      const problem = secondsProblem(state.after.seconds, LIMITS.maxSeconds);
      if (problem !== undefined) return `${field}.after.seconds: ${problem}`;
      if (!Object.hasOwn(def.states, state.after.target)) {
        return `${field}.after.target: unknown target state "${state.after.target}"`;
      }
    }
    if ((state.entry?.length ?? 0) > LIMITS.maxEntryActions) {
      return `${field}.entry: at most ${LIMITS.maxEntryActions} actions`;
    }
  }
  return reachesFinalState(def)
    ? undefined
    : `states: no final state is reachable from "${def.initial}"`;
};

interface MachineContext {
  readonly enteredAt: number;
  readonly history: ReadonlyArray<MachineHistoryEntry>;
}

interface MachineEvent {
  readonly at: number;
  readonly type: string;
}

interface TransitionInput {
  readonly context: MachineContext;
  readonly event: MachineEvent;
}

/** Sensor names cannot contain `$`, so the timer event never collides with one. */
const AFTER_EVENT = "$after";
const ACTION_EVENT = "awakes.action";

const enter = (context: MachineContext, state: string, at: number, via: MachineVia) => ({
  context: {
    enteredAt: at,
    history: [...context.history, { enteredAt: at, state, via }].slice(-LIMITS.historyEntries),
  },
  // A self-transition reruns entry actions and restarts the state's timer.
  reenter: true,
  target: state,
});

const buildMachine = (def: AwakesMachineDefinition): AnyStateMachine => {
  const states: Record<string, unknown> = {};
  for (const [name, state] of Object.entries(def.states)) {
    const on: Record<string, unknown> = {};
    for (const [sensor, target] of Object.entries(state.on ?? {})) {
      on[sensor] = ({ context, event }: TransitionInput) =>
        enter(context, target, event.at, { kind: "sensor", sensor });
    }
    const { after } = state;
    if (after !== undefined) {
      on[AFTER_EVENT] = ({ context }: TransitionInput) =>
        enter(context, after.target, context.enteredAt + after.seconds * 1_000, { kind: "after" });
    }
    states[name] = {
      ...(state.final === true ? { type: "final" } : { on }),
      entry: (
        { context }: { readonly context: MachineContext },
        enqueue: { readonly emit: (event: MachineAction & { readonly type: string }) => void },
      ) => {
        for (const action of state.entry ?? []) {
          enqueue.emit({
            type: ACTION_EVENT,
            at: context.enteredAt,
            kind: "wake" in action ? "wake" : "notify",
            state: name,
            text: "wake" in action ? action.wake : action.notify,
            via: context.history.at(-1)?.via ?? { kind: "initial" },
          });
        }
      },
    };
  }
  // SAFETY: `machineProblem` accepted the definition; XState's literal typing cannot follow a
  // state map built at runtime.
  return createMachine({
    id: "awakesMachine",
    context: ({ input }: { readonly input: { readonly at: number } }) => ({
      enteredAt: input.at,
      history: [{ enteredAt: input.at, state: def.initial, via: { kind: "initial" } }],
    }),
    initial: def.initial,
    states,
  } as never);
};

const machines = new WeakMap<AwakesMachineDefinition, AnyStateMachine>();
const machineFor = (def: AwakesMachineDefinition): AnyStateMachine => {
  const cached = machines.get(def);
  if (cached !== undefined) return cached;
  const machine = buildMachine(def);
  machines.set(def, machine);
  return machine;
};

const actionsFrom = (effects: ReadonlyArray<unknown>): ReadonlyArray<MachineAction> =>
  effects.flatMap((effect) => {
    const { event, kind } = effect as {
      readonly kind?: string;
      readonly event?: MachineAction & { readonly type?: string };
    };
    if (kind !== "emit" || event?.type !== ACTION_EVENT) return [];
    const { type: _type, ...action } = event;
    return [action];
  });

type XStateSnapshot = Parameters<typeof transition>[1];

const toSnapshot = (value: XStateSnapshot): MachineSnapshot => {
  const { enteredAt, history } = value.context as MachineContext;
  return { enteredAt, history, state: String(value.value) };
};

export const timerDueAt = (
  def: AwakesMachineDefinition,
  snapshot: MachineSnapshot,
): number | undefined => {
  const after = def.states[snapshot.state]?.after;
  return after === undefined ? undefined : snapshot.enteredAt + after.seconds * 1_000;
};

/**
 * Advances to `now`. A null snapshot enters the initial state. Overdue timers go first, each at its
 * own deadline, because they passed before the sensors were read; then each fired sensor applies in
 * order. A sensor the current state does not listen to is ignored.
 */
export const step = (
  def: AwakesMachineDefinition,
  snapshot: MachineSnapshot | null,
  input: { readonly now: number; readonly fired: ReadonlyArray<string> },
): MachineStep => {
  const machine = machineFor(def);
  const actions: Array<MachineAction> = [];
  let current: XStateSnapshot;
  if (snapshot === null) {
    const [initial, effects] = initialTransition(machine, { at: input.now });
    current = initial;
    actions.push(...actionsFrom(effects));
  } else {
    current = machine.resolveState({
      context: { enteredAt: snapshot.enteredAt, history: snapshot.history },
      value: snapshot.state,
    });
  }
  const send = (event: MachineEvent) => {
    const [next, effects] = transition(machine, current, event);
    current = next;
    actions.push(...actionsFrom(effects));
  };
  let timersCaughtUp = false;
  for (let taken = 0; taken < LIMITS.maxTimerTransitionsPerStep; taken += 1) {
    const dueAt = timerDueAt(def, toSnapshot(current));
    if (dueAt === undefined || dueAt > input.now) {
      timersCaughtUp = true;
      break;
    }
    send({ type: AFTER_EVENT, at: dueAt });
  }
  for (const sensor of timersCaughtUp ? input.fired : []) {
    if (def.states[toSnapshot(current).state]?.final === true) break;
    send({ type: sensor, at: input.now });
  }
  const next = toSnapshot(current);
  const done = def.states[next.state]?.final === true;
  return {
    actions,
    active: done ? [] : Object.keys(def.states[next.state]?.on ?? {}),
    done,
    snapshot: next,
  };
};
