import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2ToolCapabilities,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as AwakesStore from "./AwakesStore.ts";
import { isAwakesEnabled } from "./gate.ts";
import { mayArmWatches } from "./subagents.ts";

const NO_WATCHES =
  "Note: This thread is a fork, and it has no watches. Any watch set earlier in its conversation belongs to the original thread and wakes only that one.";
const SET_ONE_HERE = "If this thread needs a watch, set it here with awakes_watch.";

/**
 * What a fork's agent is told with its first prompt when the original thread had watches: the
 * history they share can say that a watch will wake "this thread". Empty when there is nothing to
 * tell.
 */
export const forkNote = Effect.fn("Awakes.forkNote")(function* (input: {
  readonly store: Pick<AwakesStore.AwakesStore["Service"], "load">;
  readonly thread: Parameters<typeof mayArmWatches>[0] &
    Pick<OrchestrationV2AppThread, "createdAt">;
  /** What the provider of this turn can do. */
  readonly tools: OrchestrationV2ToolCapabilities;
  readonly run: Pick<OrchestrationV2Run, "freshContext">;
  readonly wasTold: () => boolean;
}) {
  const { id, lineage, createdAt } = input.thread;
  if (
    !isAwakesEnabled() ||
    lineage.relationshipToParent !== "fork" ||
    input.run.freshContext === true ||
    input.wasTold()
  ) {
    return "";
  }
  const forkedAt = DateTime.toEpochMillis(createdAt);
  // The note is true whatever the file says, and a turn must not wait on it.
  const applies = yield* input.store.load.pipe(
    Effect.map(
      (watches) =>
        watches.some(
          (watch) => watch.threadId === lineage.parentThreadId && watch.createdAt <= forkedAt,
        ) && !watches.some(({ threadId }) => threadId === id),
    ),
    Effect.orElseSucceed(() => true),
  );
  if (!applies) return "";
  return mayArmWatches(input.thread, input.tools) ? `${NO_WATCHES} ${SET_ONE_HERE}` : NO_WATCHES;
});
