import {
  AwakesArmMachineInput,
  AwakesArmRepeatInput,
  AwakesArmUntilInput,
  AwakesWatchRecord,
} from "@t3tools/contracts/awakes";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";

import * as AwakesService from "../../../awakes/AwakesService.ts";
import { isAwakesEnabled } from "../../../awakes/gate.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { ArgumentHelp } from "../../argumentHelp.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { oldNamesRefusal } from "./oldNames.ts";

const awakesToolEnabled = (): boolean => {
  if (!isAwakesEnabled()) return false;
  if (!McpInvocationContext.hiddenFromOutsideClients()) return false;
  if (!McpInvocationContext.hiddenFromSubagents()) return false;
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  // Outside a request nobody is listing it for themselves, as when the list is measured.
  if (scope === undefined) return true;
  return scope.capabilities.has("watches") || scope.capabilities.has("own-watches");
};

const oneWatch = <const Action extends string>(action: Action) =>
  Schema.Struct({ action: Schema.Literal(action), id: TrimmedNonEmptyString });

const AwakesWatchTool = Tool.make("awakes_watch", {
  description:
    "Wait or poll without holding your turn: a durable watch wakes this thread with a new turn, even after a server restart. Arm it, then end your turn; never sleep or poll for it. A subagent never arms one: it tells its parent what to wait for. start: run shell `condition` until it exits 0. repeat: send `instruction` every `intervalSeconds` until `timeoutSeconds`, only when an optional `condition` exits 0. machine: `definition` is a state machine; a state's `on` maps a sensor whose `condition` exits 0 to the next state, `after` is a timer, `entry` lists {wake} or {notify} texts, and one reachable state is `final`. Only {wake} texts wake you; notify just shows in the thread. list, status, complete (goal met), cancel. Conditions need a full-access thread. Prefer `schedule_task` for clock times or new threads, and `watch_pull_request` for PRs.",
  parameters: Schema.Union([
    AwakesArmUntilInput,
    AwakesArmRepeatInput,
    AwakesArmMachineInput,
    Schema.Struct({
      action: Schema.Literal("list"),
      includeCompleted: Schema.optional(Schema.Boolean),
    }),
    oneWatch("status"),
    oneWatch("complete"),
    oneWatch("cancel"),
  ]),
  success: Schema.Union([
    Schema.Struct({ times: Schema.optionalKey(Schema.String), watch: AwakesWatchRecord }),
    Schema.Struct({ watches: Schema.Array(AwakesWatchRecord), activeCount: Schema.Number }),
  ]),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    AwakesService.AwakesService,
  ],
})
  .annotate(Tool.Title, "Watch and wake this thread")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(ArgumentHelp, oldNamesRefusal)
  // Hidden unless T3CODE_AWAKES_ENABLED opts in, and then as `mayArmWatches` decides.
  .annotate(McpSchema.EnabledWhen, awakesToolEnabled);

export const AwakesToolkit = Toolkit.make(AwakesWatchTool);
