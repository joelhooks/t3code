import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpSessionRegistry from "./McpSessionRegistry.ts";

export type OnWithheld = (
  ...args: Parameters<McpSessionRegistry.McpSessionRegistryShape["setWithheld"]>
) => void;

export const layerWith = (onWithheld: OnWithheld = () => {}, onRenewed = Effect.void) =>
  Layer.sync(McpSessionRegistry.McpSessionRegistry, () => {
    const marked = new Set<string>();
    return McpSessionRegistry.McpSessionRegistry.of({
      issue: ({ threadId, ownerSessionId, providerInstanceId }) =>
        Effect.succeed({
          config: {
            environmentId: EnvironmentId.make("environment:mcp-test"),
            threadId,
            providerSessionId: `mcp-test:${ownerSessionId}:${threadId}`,
            ownerSessionId,
            providerInstanceId,
            endpoint: "http://127.0.0.1/mcp",
            authorizationHeader: `Bearer mcp-test:${ownerSessionId}:${threadId}`,
            browserToolsAvailable: true,
          },
        }),
      resolve: () => Effect.undefined,
      renew: () => Effect.as(onRenewed, true),
      touch: () => Effect.void,
      setWithheld: (threadId, ownerSessionId, withheld) =>
        Effect.sync(() => {
          const holder = `${threadId} ${ownerSessionId}`;
          const changed = marked.has(holder) !== withheld;
          if (withheld) marked.add(holder);
          else marked.delete(holder);
          onWithheld(threadId, ownerSessionId, withheld);
          return changed;
        }),
      isWithheld: (threadId, ownerSessionId) =>
        Effect.sync(() => marked.has(`${threadId} ${ownerSessionId}`)),
      revokeProviderSession: () => Effect.void,
      revokeThread: () => Effect.void,
      revokeAll: Effect.void,
    });
  });

export const layer = layerWith();
