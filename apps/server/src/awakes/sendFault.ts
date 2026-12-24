import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { RunId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { faultsEnabled } from "./faultInjection.ts";

/** How the thread turns down a wake: with a refusal on record, or with nothing to show for it. */
export type AwakesSendFault = "recorded" | "thrown";

type Dispatch = ThreadManagementService.ThreadManagementService["Service"]["dispatch"];
type WakeCommand = Extract<OrchestrationV2ServerCommand, { readonly type: "message.dispatch" }>;

let fault = faultsEnabled ? process.env.T3CODE_AWAKES_TEST_REFUSE_SEND : undefined;

/** Refuses the first wake this process sends. Needs both variables, like the kill points. */
export const dispatchWake: (dispatch: Dispatch, command: WakeCommand) => ReturnType<Dispatch> =
  fault === undefined
    ? (dispatch, command) => dispatch(command)
    : (dispatch, command) =>
        Effect.suspend(() => {
          const kind = fault;
          fault = undefined;
          if (kind === "thrown") {
            return new Orchestrator.OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "The send was lost.",
            });
          }
          if (kind !== "recorded") return dispatch(command);
          // The thread itself refuses this, and keeps the refusal under the command's id.
          return dispatch({
            ...command,
            dispatchMode: { type: "steer_active", targetRunId: RunId.make("run:missing") },
          });
        });
