import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { DECISION_SHOW_TITLE } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";

import * as DecisionInbox from "../../../decisionInbox.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DecisionShowToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(DecisionShowToolkit, {
  decision_show: McpToolAccess.readsAsCaller(({ id }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread, environmentId } = yield* McpInvocationContext.requireThreadScope(
        scope,
        "decision_show",
      );
      const inbox = yield* DecisionInbox.DecisionInbox;
      return yield* inbox.resolveWaiting(id, { threadId: thread.threadId, environmentId }).pipe(
        Effect.map(
          ({ inChat, ...ref }) =>
            ({
              ...ref,
              message:
                ref.status === "closed"
                  ? "Closed without approval"
                  : ref.status === "answered"
                    ? "Answer recorded"
                    : inChat
                      ? "Decision shown"
                      : DECISION_SHOW_TITLE,
            }) as const,
        ),
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code:
                error._tag === "DecisionLookupError" ? "invalid_request" : "orchestration_error",
              message: error.message,
            }),
        ),
      );
    }),
  ),
});
