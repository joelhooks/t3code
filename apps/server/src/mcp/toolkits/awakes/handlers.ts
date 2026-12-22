import { type AwakesArmInput, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as AwakesService from "../../../awakes/AwakesService.ts";
import { isAwakesActionAllowed, isAwakesAllowedForThread } from "../../../awakes/gate.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertFullAccess, readCaller } from "../../threadAccess.ts";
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
    ? input.command !== undefined
    : Object.keys(input.machine.sensors).length > 0);

const requireAwakesAllowed = Effect.fnUntraced(function* (action: string) {
  const threadId = yield* currentThread;
  if (!isAwakesAllowedForThread(threadId)) {
    return yield* invalidRequest(
      "Awakes is disabled on this server (set T3CODE_AWAKES_ENABLED=1 to enable).",
    );
  }
  if (!isAwakesActionAllowed(action)) {
    return yield* invalidRequest(`Awakes action "${action}" is not allowed on this server.`);
  }
  return threadId;
});

const arm = Effect.fnUntraced(function* (input: AwakesArmInput) {
  const threadId = yield* requireAwakesAllowed(input.action);
  if (runsCommands(input)) {
    yield* assertFullAccess(
      yield* readCaller(),
      "T3 Code runs a watch's commands without asking for approval, so arming one needs a full-access/default thread. A `repeat` watch without `command` works here.",
    );
  }
  const awakes = yield* AwakesService.AwakesService;
  return { watch: yield* awakes.arm(threadId, input).pipe(Effect.mapError(toFailure)) };
});

const end = Effect.fnUntraced(function* (action: "complete" | "cancel", watchId: string) {
  const threadId = yield* requireAwakesAllowed(action);
  const awakes = yield* AwakesService.AwakesService;
  const watch = yield* awakes.get(watchId).pipe(Effect.mapError(toFailure));
  if (watch.threadId !== threadId) {
    return yield* invalidRequest(
      `Watch ${watchId} belongs to thread ${watch.threadId}. Only that thread or the user can end it.`,
    );
  }
  return { watch: yield* awakes[action](watchId).pipe(Effect.mapError(toFailure)) };
});

export const layer = McpToolAccess.toLayer(AwakesToolkit, {
  awakes_watch: McpToolAccess.either(
    ({ action }) => action === "list" || action === "status",
    McpToolAccess.readsAsCaller((input) =>
      Effect.gen(function* () {
        const threadId = yield* requireAwakesAllowed(input.action);
        const awakes = yield* AwakesService.AwakesService;
        if (input.action === "status") {
          return { watch: yield* awakes.get(input.watchId).pipe(Effect.mapError(toFailure)) };
        }
        if (input.action !== "list") return yield* Effect.die("unreachable");
        const { watches, activeCount } = yield* awakes.list({
          threadId: input.allThreads === true ? undefined : threadId,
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
              return yield* end(input.action, input.watchId);
            default:
              return yield* Effect.die("unreachable");
          }
        }),
      // A watch runs long after the call, with nothing to carry the link's limits.
      { linkedCallers: { refused: "arm or end watches in this environment" } },
    ),
  ),
});
