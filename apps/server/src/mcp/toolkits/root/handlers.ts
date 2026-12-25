import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RootRequests from "../../../rootRequests/RootRequests.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { RootToolkit } from "./tools.ts";

/** Ten minutes for the answer, five for the command, and a little more. */
const WHOLE_WAIT = "16 minutes";
/** Agents T3 Code can't give a longer tool timeout may drop a call after a minute. */
const SHORT_WAIT = "50 seconds";
/** Their adapters set T3's tool timeout above an hour. */
const PATIENT_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent", "codex"]);

export const layer = McpToolAccess.toLayer(RootToolkit, {
  request_root_command: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext.pipe(
        Effect.flatMap((context) =>
          McpInvocationContext.requireThreadScope(context, "request_root_command"),
        ),
      );
      const { threadId, providerInstanceId } = scope.thread;
      const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
      const patient = yield* adapters.get(providerInstanceId).pipe(
        Effect.map(({ driver }) => PATIENT_DRIVERS.has(driver)),
        Effect.orElseSucceed(() => false),
      );
      const rootRequests = yield* RootRequests.RootRequests;
      return yield* rootRequests
        .request({
          ...input,
          threadId,
          providerInstanceId,
          waitFor: patient ? WHOLE_WAIT : SHORT_WAIT,
        })
        .pipe(
          Effect.mapError(
            ({ message }) => new OrchestratorMcpFailure({ code: "orchestration_error", message }),
          ),
        );
    }),
  ),
});
