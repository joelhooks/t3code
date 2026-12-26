import {
  EnvironmentId,
  type ProviderSessionId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as McpSessionRegistry from "./McpSessionRegistry.ts";

export type OnWithheld = (
  ...args: Parameters<McpSessionRegistry.McpSessionRegistryShape["setWithheld"]>
) => void;

export const layerWith = (onWithheld: OnWithheld = () => {}, onRenewed = Effect.void) =>
  Layer.sync(McpSessionRegistry.McpSessionRegistry, () => {
    const marked = new Set<string>();
    const issued = new Map<
      string,
      { readonly threadId: ThreadId; readonly ownerSessionId: ProviderSessionId }
    >();
    return McpSessionRegistry.McpSessionRegistry.of({
      issue: ({ threadId, ownerSessionId, providerInstanceId }) =>
        Effect.sync(() => {
          const providerSessionId = `mcp-test:${ownerSessionId}:${threadId}`;
          issued.set(providerSessionId, { threadId, ownerSessionId });
          return {
            config: {
              environmentId: EnvironmentId.make("environment:mcp-test"),
              threadId,
              providerSessionId,
              ownerSessionId,
              providerInstanceId,
              endpoint: "http://127.0.0.1/mcp",
              authorizationHeader: `Bearer ${providerSessionId}`,
              browserToolsAvailable: true,
            },
          };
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
      sessionsThatMayAct: (threadId) =>
        Effect.sync(() =>
          [...issued.values()]
            .filter((login) => login.threadId === threadId)
            .map((login) => login.ownerSessionId)
            .filter((id) => !marked.has(`${threadId} ${id}`)),
        ),
      isWithheld: (threadId, ownerSessionId) =>
        Effect.sync(() => marked.has(`${threadId} ${ownerSessionId}`)),
      revokeProviderSession: (providerSessionId) =>
        Effect.sync(() => void issued.delete(providerSessionId)),
      revokeThread: (threadId) =>
        Effect.sync(() => {
          for (const [id, login] of issued) if (login.threadId === threadId) issued.delete(id);
        }),
      revokeAll: Effect.sync(() => issued.clear()),
    });
  });

export const layer = layerWith();
