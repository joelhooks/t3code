import { expect, it } from "@effect/vitest";
import type { OrchestrationV2QueueHoldReason } from "@t3tools/contracts/forkOrchestration";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";

import * as DateTime from "effect/DateTime";

import {
  holdMayEndItself,
  holdQueuedRun,
  inheritedHold,
  resumedByPerson,
  stopHoldsWakes,
  wakesLiftedBy,
  wakesResumed,
  wakesStopped,
} from "./QueueHold.ts";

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
  // An agent can lift its own Stop, which must not send a wake the agent may already have.
  expect(holdQueuedRun(held("restart_limit"), "stop").queueHoldReason).toBe("restart_limit");
});

it("gives a wake that joins a stopped queue the Stop, and other messages a passing hold", () => {
  const queue = [held("provider_failure"), held("stop")];
  expect(inheritedHold(queue, true)).toEqual({ queueHeld: true, queueHoldReason: "stop" });
  expect(inheritedHold(queue, false)).toEqual({ queueHeld: true, queueHoldReason: "joined" });
  expect(inheritedHold([held()], true)).toEqual({ queueHeld: true });
});

it("lets an agent lift only its own Stop, and only while no person has stopped the thread", () => {
  const now = DateTime.makeUnsafe("2026-06-01T12:00:00.000Z");
  const [one, two, person] = [{ threadId: "one" }, { threadId: "two" }, undefined] as never as [
    { readonly threadId: ThreadId },
    { readonly threadId: ThreadId },
    undefined,
  ];
  const after = (...stops: ReadonlyArray<typeof one | undefined>) =>
    stops.reduce<Pick<OrchestrationV2AppThread, "wakeStop">>(
      (thread, by) => wakesStopped(thread, now, by),
      {},
    );
  const isHeld = (thread: ReturnType<typeof after>, ...senders: ReadonlyArray<typeof one>) =>
    stopHoldsWakes(senders.reduce((held, sender) => wakesLiftedBy(held, sender, now), thread));

  expect(isHeld(after(one), one)).toBe(false);
  expect(isHeld(after(one), two)).toBe(true);
  expect(isHeld(after(one, two), one)).toBe(true);
  expect(isHeld(after(one, two), one, two)).toBe(false);
  expect(isHeld(after(person, one), one)).toBe(true);
  expect(isHeld(after(one, person), one)).toBe(true);
  // The same thread id in another environment is another agent.
  expect(isHeld(after(one), { ...one, environmentId: "elsewhere" } as never)).toBe(true);
  // A Stop from before this was recorded may have been a person's.
  const old = { wakeStop: { stoppedAt: DateTime.formatIso(now) } };
  expect(isHeld(old, one)).toBe(true);
  expect(isHeld(wakesStopped(old, now, one), one)).toBe(true);

  // Lifted, the Stop still stands for everything but wakes until a person resumes the thread.
  const lifted = wakesLiftedBy(after(one), one, now);
  expect(resumedByPerson(lifted)).toBe(false);
  expect(resumedByPerson(wakesResumed(lifted, now))).toBe(true);
  expect(isHeld(wakesResumed(after(person), now))).toBe(false);
  expect(isHeld(wakesStopped(wakesResumed(after(person), now), now, one), one)).toBe(false);
});
