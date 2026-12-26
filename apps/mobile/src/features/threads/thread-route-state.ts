import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";

export type NewTaskDraftRouteParams = {
  readonly requestId?: string;
  readonly environmentId?: string | string[];
  readonly projectId?: string | string[];
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
  readonly title?: string | string[];
  readonly cloning?: string | string[];
  readonly draftId?: string | string[];
  readonly incomingShareId?: string | string[];
  /** The key of the route this draft was first open on, when a tab reopened it on another. */
  readonly flowRouteKey?: string;
  /** The group the new thread joins, when the draft starts from a group heading. */
  readonly group?: ThreadGroup;
};

export function isDraftThreadRoute(
  route:
    | {
        readonly name: string;
        readonly params?: object;
      }
    | undefined,
) {
  return (
    route?.name === "Thread" && Boolean((route.params as { draft?: unknown } | undefined)?.draft)
  );
}

/** The params that reopen a draft on a new route with the flow it had on its old one. */
export function withDraftFlowOf(route: { readonly key: string; readonly params?: unknown }) {
  const params = route.params as { readonly draft?: NewTaskDraftRouteParams } | undefined;
  if (!params?.draft) return params;
  return { ...params, draft: { flowRouteKey: route.key, ...params.draft } };
}

export function submittedThreadParams(environmentId: string, threadId: string) {
  return { draft: undefined, environmentId, threadId };
}

export function draftRouteIdentity(draft: NewTaskDraftRouteParams): string {
  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
  return JSON.stringify([
    draft.requestId,
    first(draft.draftId),
    first(draft.environmentId),
    first(draft.projectId),
    draft.branch ?? null,
    draft.worktreePath ?? null,
    first(draft.incomingShareId),
    draft.group?.id ?? null,
  ]);
}
