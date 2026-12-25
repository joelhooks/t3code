import type { AwakesArmInput } from "@t3tools/contracts/awakes";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as AwakesService from "../../../awakes/AwakesService.ts";
import { commandsBlockedBy } from "../../../awakes/pause.ts";
import { awakesRefusal, commandsRefusal } from "../../../awakes/refusal.ts";
import {
  callingSession,
  delegatedRefusal,
  PROVIDER_REFUSAL,
  subagentRefusal,
} from "../../../awakes/subagents.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { armedTimes } from "./armedTimes.ts";
import { AwakesToolkit } from "./tools.ts";

const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const toFailure = (error: { readonly _tag: string; readonly message: string }) =>
  error._tag === "AwakesStoreError" || error._tag === "AwakesThreadUnavailableError"
    ? new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message })
    : invalidRequest(error.message);

const currentThread = McpInvocationContext.McpInvocationContext.pipe(
  Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, "awakes_watch")),
  Effect.map(({ thread }) => thread.threadId),
);

/** The server runs a watch's commands itself, outside the harness's own sandbox and approvals. */
const runsCommands = (input: AwakesArmInput) =>
  input.action === "start" ||
  (input.action === "repeat"
    ? input.condition !== undefined
    : Object.keys(input.definition.sensors).length > 0);

const requireAwakesAllowed = Effect.fnUntraced(function* (action: string) {
  const threadId = yield* currentThread;
  const refusal = awakesRefusal(threadId, action);
  return refusal === undefined ? threadId : yield* invalidRequest(refusal);
});

const arm = Effect.fnUntraced(function* (input: AwakesArmInput) {
  const threadId = yield* requireAwakesAllowed(input.action);
  const context = yield* readCaller();
  const request = yield* Effect.serviceOption(McpSchema.McpRequestContext);
  const metadata = Option.getOrUndefined(request)?.requestMetadata;
  const refusal = context.scope.capabilities.has("watches")
    ? subagentRefusal(threadId, metadata)
    : ((context.caller && delegatedRefusal(context.caller)) ?? PROVIDER_REFUSAL);
  if (refusal !== undefined) return yield* invalidRequest(refusal);
  if (runsCommands(input) && commandsBlockedBy(context.limits) !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: commandsRefusal(),
    });
  }
  const awakes = yield* AwakesService.AwakesService;
  const watch = yield* awakes
    .arm(threadId, input, { nativeSessionId: callingSession(metadata) })
    .pipe(Effect.mapError(toFailure));
  return { times: armedTimes(input, watch), watch };
});

/** The calling thread's watch. Another thread's must read as one that does not exist. */
const ownWatch = Effect.fnUntraced(function* (threadId: ThreadId, watchId: string) {
  const awakes = yield* AwakesService.AwakesService;
  const watch = yield* awakes.get(watchId).pipe(Effect.orElseSucceed(() => undefined));
  return watch?.threadId === threadId
    ? watch
    : yield* invalidRequest(
        `This thread has no watch with id ${watchId}. \`list\` with \`includeCompleted\` shows the ones it has.`,
      );
});

const end = Effect.fnUntraced(function* (action: "complete" | "cancel", watchId: string) {
  const threadId = yield* requireAwakesAllowed(action);
  const awakes = yield* AwakesService.AwakesService;
  yield* ownWatch(threadId, watchId);
  return { watch: yield* awakes[action](watchId).pipe(Effect.mapError(toFailure)) };
});

export const layer = McpToolAccess.toLayer(AwakesToolkit, {
  awakes_watch: McpToolAccess.either(
    ({ action }) => action === "list" || action === "status",
    McpToolAccess.readsAsCaller((input) =>
      Effect.gen(function* () {
        const threadId = yield* requireAwakesAllowed(input.action);
        if (input.action === "status") {
          return { watch: yield* ownWatch(threadId, input.id) };
        }
        if (input.action !== "list") return yield* Effect.die("unreachable");
        const awakes = yield* AwakesService.AwakesService;
        const { watches, activeCount } = yield* awakes.list({
          threadId,
          includeCompleted: input.includeCompleted,
        });
        return { watches, activeCount };
      }),
    ),
    McpToolAccess.writes(
      (input) =>
        Effect.gen(function* () {
          switch (input.action) {
            case "start":
            case "repeat":
            case "machine":
              return yield* arm(input);
            case "complete":
            case "cancel":
              return yield* end(input.action, input.id);
            default:
              return yield* Effect.die("unreachable");
          }
        }),
      // A watch runs long after the call, with nothing to carry the link's limits.
      { linkedCallers: { refused: "arm or end watches in this environment" } },
    ),
  ),
});
