import type { ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "./ThreadManagementService.ts";

/**
 * The provider session that made a tool call for its thread, so that what it waits for wakes that
 * session. Without the provider's word for it, the running turn is the best guess. Not knowing
 * refuses nobody: the wake then goes to the conversation.
 */
export const callingProviderThread = Effect.fnUntraced(
  function* (
    threads: Pick<ThreadManagementService.ThreadManagementService["Service"], "getThreadRecords">,
    threadId: ThreadId,
    nativeSessionId: string | undefined,
  ) {
    const { runs, providerThreads } = yield* threads.getThreadRecords(
      threadId,
      ["runs", "providerThreads"],
      { runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES },
    );
    const called: ProviderThreadId | null | undefined =
      nativeSessionId === undefined
        ? ThreadManagementService.latestActiveRun({ runs })?.providerThreadId
        : providerThreads.find(
            (row) => row.ownerNodeId === null && row.nativeThreadRef?.nativeId === nativeSessionId,
          )?.id;
    return called ?? undefined;
  },
  (effect, _threads, threadId) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not tell which session made a call", { threadId, cause }).pipe(
          Effect.as(undefined),
        ),
      ),
    ),
);
