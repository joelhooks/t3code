import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { DECISION_SHOW_TITLE } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";

import * as DecisionInbox from "../../../decisionInbox.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DecisionShowToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(DecisionShowToolkit, {
  decision_show: McpToolAccess.readsAsCaller(({ id }) =>
    DecisionInbox.DecisionInbox.use((inbox) => inbox.resolveWaiting(id)).pipe(
      Effect.map((ref) => ({ ...ref, message: DECISION_SHOW_TITLE }) as const),
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({
            code: error._tag === "DecisionLookupError" ? "invalid_request" : "orchestration_error",
            message: error.message,
          }),
      ),
    ),
  ),
});
