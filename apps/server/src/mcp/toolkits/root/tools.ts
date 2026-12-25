import {
  OrchestratorMcpFailure,
  OrchestratorMcpRequestRootCommandInput,
  OrchestratorMcpRequestRootCommandResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as RootRequests from "../../../rootRequests/RootRequests.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const RootToolkit = Toolkit.make(
  Tool.make("request_root_command", {
    description:
      "Run one command as root on this machine once the user approves it with a touch on their phone. Call it before `request_secret` for a sudo password. No shell: no pipes, scripts or input, and only commands on the machine's short list. Waits, then returns the output and exit code. On `waiting` or `unknown`, don't ask again. On `declined`, stop: no password, no other way to root. If the command isn't on the list, sudo's password is the way.",
    parameters: OrchestratorMcpRequestRootCommandInput,
    success: OrchestratorMcpRequestRootCommandResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      RootRequests.RootRequests,
      ThreadManagementService.ThreadManagementService,
    ],
  })
    .annotate(Tool.Title, "Ask to run a command as root")
    .annotate(Tool.Destructive, true)
    // Deferred, agents never look for it and ask for the sudo password. Only machines with a
    // checker pay for this.
    .annotate(Tool.Meta, { "anthropic/alwaysLoad": true })
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutRootChecker),
);
