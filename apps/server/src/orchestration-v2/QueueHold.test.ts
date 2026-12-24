import { expect, it } from "@effect/vitest";
import type { OrchestrationV2QueueHoldReason } from "@t3tools/contracts/forkOrchestration";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";

import { holdMayEndItself, holdQueuedRun, inheritedHold } from "./QueueHold.ts";

const held = (queueHoldReason?: OrchestrationV2QueueHoldReason) =>
  ({
    status: "queued",
    queueHeld: true,
    ...(queueHoldReason === undefined ? {} : { queueHoldReason }),
  }) as OrchestrationV2Run;

it("lets only a person end a Stop, a restart limit or a hold saved without a reason", () => {
  expect(
    [undefined, "stop", "restart_limit"].map((reason) => holdMayEndItself(held(reason as never))),
  ).toEqual([false, false, false]);
  expect(holdMayEndItself(held("provider_failure"))).toBe(true);
  // A later failure must not turn one of those into a hold that ends by itself.
  expect(holdQueuedRun(held("stop"), "provider_failure").queueHoldReason).toBe("stop");
  expect(holdQueuedRun(held(), "restart").queueHoldReason).toBeUndefined();
  expect(holdQueuedRun(held("provider_failure"), "stop").queueHoldReason).toBe("stop");
});

it("gives a wake that joins a stopped queue the Stop, and other messages a passing hold", () => {
  const queue = [held("provider_failure"), held("stop")];
  expect(inheritedHold(queue, true)).toEqual({ queueHeld: true, queueHoldReason: "stop" });
  expect(inheritedHold(queue, false)).toEqual({ queueHeld: true, queueHoldReason: "joined" });
  expect(inheritedHold([held()], true)).toEqual({ queueHeld: true });
});
