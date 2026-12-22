// oxlint-disable-next-line effecttsgo/node-builtin-import -- The marker must be on disk before the process dies on the next line.
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";

export type AwakesKillPoint =
  /** The match is saved; T3 Code has not been asked to wake the thread. */
  | "after_match_before_send"
  /** The thread accepted the wake; the provider has not been handed its prompt. */
  | "after_send_before_provider_prompt";

/**
 * Crash tests name one point and the server SIGKILLs itself there, as a power cut or the OOM killer
 * would: no finalizer runs. Needs both variables, so neither alone can stop a real server.
 */
export const faultsEnabled = process.env.T3CODE_AWAKES_TEST_FAULT_INJECTION === "1";
const armedPoint = faultsEnabled ? process.env.T3CODE_AWAKES_TEST_KILL_AT : undefined;

/** Tells the test this death from any other SIGKILL. */
const marker = process.env.T3CODE_AWAKES_TEST_KILL_MARKER;

export const killPoint: (point: AwakesKillPoint) => Effect.Effect<void> =
  armedPoint === undefined
    ? () => Effect.void
    : (point) =>
        Effect.sync(() => {
          if (point !== armedPoint) return;
          if (marker !== undefined) NodeFS.appendFileSync(marker, `${point} ${process.pid}\n`);
          process.kill(process.pid, "SIGKILL");
        });
