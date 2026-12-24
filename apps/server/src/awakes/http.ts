import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  requireEnvironmentScope,
} from "../auth/http.ts";
import * as AwakesService from "./AwakesService.ts";

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "awakes",
  Effect.fnUntraced(function* (handlers) {
    const awakes = yield* AwakesService.AwakesService;
    return handlers
      .handle(
        "list",
        Effect.fn("environment.awakes.list")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* awakes.list({
            threadId: args.query.threadId,
            includeCompleted: args.query.includeCompleted === "true",
          });
        }),
      )
      .handle(
        "cancel",
        Effect.fn("environment.awakes.cancel")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          const watch = yield* awakes
            .cancel(args.payload.watchId, { ...args.payload, byPerson: true })
            .pipe(
              Effect.catchTags({
                AwakesStoreError: (cause) => failEnvironmentInternal("internal_error", cause),
              }),
            );
          return { watch };
        }),
      )
      .handle(
        "run",
        Effect.fn("environment.awakes.run")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          const watch = yield* awakes.run(args.payload.watchId).pipe(
            Effect.catchTags({
              AwakesStoreError: (cause) => failEnvironmentInternal("internal_error", cause),
            }),
          );
          return { watch };
        }),
      )
      .handle(
        "complete",
        Effect.fn("environment.awakes.complete")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          const watch = yield* awakes.complete(args.payload.watchId).pipe(
            Effect.catchTags({
              AwakesStoreError: (cause) => failEnvironmentInternal("internal_error", cause),
            }),
          );
          return { watch };
        }),
      );
  }),
);
