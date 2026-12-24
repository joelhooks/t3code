import { DecisionInboxItem } from "@t3tools/contracts/decisionInbox";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Schema from "effect/Schema";

import * as DecisionInbox from "../../../decisionInbox.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const SideChatMutationResponse = Schema.Struct({
  ok: Schema.Literal(true),
  decisionId: Schema.String,
  decision: Schema.optionalKey(DecisionInboxItem),
});

const DecisionGetTool = Tool.make("decision_GetDecision_ask", {
  description:
    "Read the latest state, facts, choices, and notes for the decision card bound to this side-chat thread. Never answers or rules on the card.",
  parameters: Schema.Struct({
    decisionId: Schema.optionalKey(
      TrimmedNonEmptyString.annotate({
        description: "Optional decision card ID; if supplied, must match this thread's bound card.",
      }),
    ),
  }),
  success: Schema.Struct({
    decision: DecisionInboxItem,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, DecisionInbox.DecisionInbox],
})
  .annotate(Tool.Title, "Read bound decision card")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DecisionAnnotateTool = Tool.make("decision_AnnotateDecision_send", {
  description:
    "Append an investigation note to the decision card bound to this side-chat thread, and optionally wake the card back into the user's inbox.",
  parameters: Schema.Struct({
    body: TrimmedNonEmptyString.annotate({
      description: "Concise plain-English finding or summary to record on the bound decision card.",
    }),
    wake: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: "When true, also wakes the bound card back into the user's inbox.",
      }),
    ),
    idempotencyKey: Schema.optionalKey(
      TrimmedNonEmptyString.annotate({
        description: "Optional caller-chosen key to deduplicate retried note writes.",
      }),
    ),
    decisionId: Schema.optionalKey(
      TrimmedNonEmptyString.annotate({
        description: "Optional decision card ID; if supplied, must match this thread's bound card.",
      }),
    ),
  }),
  success: SideChatMutationResponse,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    DecisionInbox.DecisionInbox,
  ],
})
  .annotate(Tool.Title, "Annotate bound decision card")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const DecisionWakeTool = Tool.make("decision_WakeDecision_send", {
  description:
    "Wake the decision card bound to this side-chat thread back into the user's inbox once investigation is complete, with an optional summary note.",
  parameters: Schema.Struct({
    summary: Schema.optionalKey(
      TrimmedNonEmptyString.annotate({
        description: "Optional concise summary to attach when waking the bound decision card.",
      }),
    ),
    idempotencyKey: Schema.optionalKey(
      TrimmedNonEmptyString.annotate({
        description: "Optional caller-chosen key to deduplicate retried wake calls.",
      }),
    ),
    decisionId: Schema.optionalKey(
      TrimmedNonEmptyString.annotate({
        description: "Optional decision card ID; if supplied, must match this thread's bound card.",
      }),
    ),
  }),
  success: SideChatMutationResponse,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    DecisionInbox.DecisionInbox,
  ],
})
  .annotate(Tool.Title, "Wake bound decision card")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const DecisionSideChatToolkit = Toolkit.make(
  DecisionGetTool,
  DecisionAnnotateTool,
  DecisionWakeTool,
);
