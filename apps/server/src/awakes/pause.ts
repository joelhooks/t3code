import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { timerDueAt } from "./machineWatch.ts";
import type { StoredWatch } from "./watchState.ts";

/** What a thread lacks for T3 Code to run its watches' commands. */
const PauseReason = Schema.Literals(["access", "plan"]);
type PauseReason = typeof PauseReason.Type;

/** Kept with the watch, so the panel still says why after a restart. */
export const WatchPause = Schema.Struct({ reason: PauseReason, since: Schema.Number });

/**
 * The one rule for arming a command and for each run of it. T3 Code runs these commands outside the
 * harness, so nothing else would hold them to the thread's access or its plan mode.
 */
export const commandsBlockedBy = (
  thread: Pick<OrchestrationV2ThreadShell, "runtimeMode" | "interactionMode">,
): PauseReason | undefined => {
  if (thread.runtimeMode !== "full-access") return "access";
  return thread.interactionMode === "default" ? undefined : "plan";
};

export const pauseWatch =
  (reason: PauseReason, at: number) =>
  (watch: StoredWatch): StoredWatch =>
    watch.status !== "active" || watch.facts.paused?.reason === reason
      ? watch
      : {
          ...watch,
          updatedAt: at,
          facts: { ...watch.facts, paused: { reason, since: watch.facts.paused?.since ?? at } },
        };

export const resumeWatch = (watch: StoredWatch): StoredWatch => {
  if (watch.facts.paused === undefined) return watch;
  const { paused: _paused, ...facts } = watch.facts;
  return { ...watch, facts };
};

const PAUSE_REASONS = {
  access: "this thread no longer has full access, which running a watch's commands needs",
  plan: "this thread is in plan mode, and a watch's commands run only outside it",
} as const satisfies Record<PauseReason, string>;

const PAUSE_ENDS = {
  access: "Give the thread full access again and the watch goes on by itself.",
  plan: "Take the thread out of plan mode and the watch goes on by itself.",
} as const satisfies Record<PauseReason, string>;

/** An ended watch is not paused any more. */
const pauseOf = ({ status, facts: { paused } }: StoredWatch) =>
  status === "active" ? paused : undefined;

export const pauseReason = (watch: StoredWatch): string | null => {
  const paused = pauseOf(watch);
  return paused === undefined ? null : PAUSE_REASONS[paused.reason];
};

/** For the panel. */
export const pauseNotice = (watch: StoredWatch): string | null => {
  const paused = pauseOf(watch);
  return paused === undefined
    ? null
    : `Paused: ${PAUSE_REASONS[paused.reason]}. ${PAUSE_ENDS[paused.reason]}`;
};

/** For the agent, when a paused watch runs out or its thread moves: its checks could not pass. */
export const pausedSince = ({ facts: { paused } }: StoredWatch): string =>
  paused === undefined
    ? ""
    : ` It was paused since ${DateTime.formatIso(DateTime.makeUnsafe(paused.since))}, because ${PAUSE_REASONS[paused.reason]}.`;

const LOOK_AGAIN_MS = 60_000;

/** How long a paused watch waits: until its thread is looked at again, or its own next deadline. */
export const pausedForMs = ({ definition, facts }: StoredWatch, now: number): number => {
  const timer =
    definition.kind === "machine" && facts.machine !== null
      ? timerDueAt(definition.machine, facts.machine.snapshot)
      : undefined;
  const deadline = Math.min(
    definition.expiresAt ?? Number.POSITIVE_INFINITY,
    timer ?? Number.POSITIVE_INFINITY,
  );
  return Math.max(0, Math.min(LOOK_AGAIN_MS, deadline - now));
};
