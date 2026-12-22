import {
  AwakesArmMachineInput,
  AwakesArmRepeatInput,
  AwakesArmUntilInput,
  AwakesWatchRecord,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as AwakesService from "../../../awakes/AwakesService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const oneWatch = <const Action extends string>(action: Action) =>
  Schema.Struct({ action: Schema.Literal(action), watchId: TrimmedNonEmptyString });

const AwakesWatchTool = Tool.make("awakes_watch", {
  description:
    "Wait or poll without holding your turn: a durable watch wakes this thread with a new turn, even after a server restart. Arm it, then end your turn; never sleep or poll for it. start: run shell `command` until it exits 0. repeat: send `instruction` every `intervalMs` until `expiresInMs`, only when an optional `command` exits 0. machine: a state machine; a state's `on` maps a sensor whose `condition` exits 0 to the next state, `after` is a timer, `entry` lists {wake} or {notify} texts, and one reachable state is `final`. Only entry texts wake you. list, status, complete (goal met), cancel. Commands need a full-access thread. Prefer `schedule_task` for clock times or new threads, and `watch_pull_request` for PRs.",
  parameters: Schema.Union([
    AwakesArmUntilInput,
    AwakesArmRepeatInput,
    AwakesArmMachineInput,
    Schema.Struct({
      action: Schema.Literal("list"),
      allThreads: Schema.optional(Schema.Boolean),
      includeCompleted: Schema.optional(Schema.Boolean),
    }),
    oneWatch("status"),
    oneWatch("complete"),
    oneWatch("cancel"),
  ]),
  success: Schema.Union([
    Schema.Struct({ watch: AwakesWatchRecord }),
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
  // A watch wakes the thread that armed it, and an outside client has none.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const AwakesToolkit = Toolkit.make(AwakesWatchTool);
