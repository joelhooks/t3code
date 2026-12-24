// oxlint-disable-next-line effecttsgo/node-builtin-import -- The marker must be on disk before the process dies on the next line.
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";

export type AwakesKillPoint =
  /** The match is saved; T3 Code has not been asked to wake the thread. */
  | "after_match_before_send"
  /** The thread accepted the wake; the provider has not been handed its prompt. */
  | "after_send_before_provider_prompt"
  /** The thread's queue holds a wake that its watch should keep; the watch has not noticed. */
  | "before_held_wake_is_noted"
  /** The watch says what the wake waits for; the queue still has it. */
  | "before_held_wake_leaves_queue"
  /** The queue let go of the wake; its watch still says the thread has it. */
  | "after_held_wake_left_queue";

export type AwakesHoldPoint =
  /** The turn is announced, where the adapter does that first; the prompt has not left. */
  | "before_prompt_leaves"
  /** The agent showed that it has the prompt; nothing on disk says so. */
  | "before_prompt_recorded";

/**
 * Crash tests name one point and the server SIGKILLs itself there, as a power cut or the OOM killer
 * would: no finalizer runs. Needs both variables, so neither alone can stop a real server.
 */
export const faultsEnabled = process.env.T3CODE_AWAKES_TEST_FAULT_INJECTION === "1";
const armedPoint = faultsEnabled ? process.env.T3CODE_AWAKES_TEST_KILL_AT : undefined;
const heldPoint = faultsEnabled ? process.env.T3CODE_AWAKES_TEST_HOLD_AT : undefined;

/** Tells the test this death from any other SIGKILL. */
const marker = process.env.T3CODE_AWAKES_TEST_KILL_MARKER;
const mark = (point: AwakesKillPoint | AwakesHoldPoint) => {
  if (marker !== undefined) NodeFS.appendFileSync(marker, `${point} ${process.pid}\n`);
};

export const killPoint: (point: AwakesKillPoint) => Effect.Effect<void> =
  armedPoint === undefined
    ? () => Effect.void
    : (point) =>
        Effect.sync(() => {
          if (point !== armedPoint) return;
          mark(point);
          process.kill(process.pid, "SIGKILL");
        });

/**
 * Stops that step for good while the rest of the server goes on, so a test can wait until the server
 * has saved what it needs and then kill it.
 */
export const holdPoint: (point: AwakesHoldPoint) => Effect.Effect<void> =
  heldPoint === undefined
    ? () => Effect.void
    : (point) =>
        Effect.suspend(() => {
          if (point !== heldPoint) return Effect.void;
          mark(point);
          return Effect.never;
        });
