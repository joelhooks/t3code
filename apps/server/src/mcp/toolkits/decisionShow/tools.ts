import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { DECISION_SHOW_TITLE } from "@t3tools/shared/toolOutput";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";

import * as DecisionInbox from "../../../decisionInbox.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const DecisionShowTool = Tool.make("decision_show", {
  description:
    'Show a waiting decision or this side chat’s answer or withdrawal. Pass its item ID or exact JSON key ["project","itemId"] as a string. Report missing IDs. Never recreate cards in HTML.',
  parameters: Schema.Struct({ id: TrimmedNonEmptyString }),
  success: Schema.Struct({
    project: Schema.String,
    itemId: Schema.String,
    message: Schema.Literals([
      DECISION_SHOW_TITLE,
      "Decision shown",
      "Answer recorded",
      "Closed without approval",
    ]),
    status: Schema.optionalKey(Schema.Literals(["answered", "closed"])),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "error",
  dependencies: [McpInvocationContext.McpInvocationContext, DecisionInbox.DecisionInbox],
})
  .annotate(Tool.Strict, true)
  .annotate(Tool.Title, "Show an Inbox decision")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const DecisionShowToolkit = Toolkit.make(DecisionShowTool);
