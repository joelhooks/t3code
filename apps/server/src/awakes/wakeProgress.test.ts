import { expect, it } from "@effect/vitest";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { MessageId, RunAttemptId, RunId } from "@t3tools/contracts/baseSchemas";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";

import { idleMsSince, wakeProgress } from "./wakeProgress.ts";

const at = (ms: number) => DateTime.makeUnsafe(ms);
const active = RunAttemptId.make("attempt:2");
const earlier = RunAttemptId.make("attempt:1");
const messageId = MessageId.make("message:awakes:watch:satisfied");
const run = (status: OrchestrationV2Run["status"], userMessageId = messageId) =>
  ({
    id: RunId.make("run:1"),
    userMessageId,
    status,
    activeAttemptId: active,
    requestedAt: at(1),
    completedAt: at(2),
  }) as OrchestrationV2Run;
const progress = (
  status: OrchestrationV2Run["status"],
  providerTurns: Parameters<typeof wakeProgress>[0]["providerTurns"] = [],
  turnItems: ReadonlyArray<Partial<OrchestrationV2TurnItem>> = [],
  ...prompts: NonNullable<Parameters<typeof wakeProgress>[0]["prompts"]>
) =>
  wakeProgress({
    messageId,
    run: run(status),
    providerTurns,
    turnItems: turnItems as ReadonlyArray<OrchestrationV2TurnItem>,
    prompts,
  }).type;

it("counts a wake as taken only when some attempt's prompt landed", () => {
  expect(progress("running")).toBe("starting");
  expect(progress("running", [{ runAttemptId: active }])).toBe("taken");
  expect(progress("failed", [{ runAttemptId: active }])).toBe("taken");
  expect(progress("failed")).toBe("failed");
  expect(progress("failed", [{ runAttemptId: active, promptDropped: true }])).toBe("failed");
  expect(progress("interrupted")).toBe("failed");
  // A steer replaced the attempt that had the prompt, so sending again would repeat it.
  expect(progress("failed", [{ runAttemptId: earlier }])).toBe("taken");
});

const recoveryNotice = {
  id: IdAllocator.derive.runSignalTurnItem({
    runId: RunId.make("run:1"),
    signal: "server-recovery",
  }),
  type: "system_notice" as const,
};

it("goes by how far the prompt got, not by a turn that was only announced", () => {
  const turn = [{ runAttemptId: active }];
  const dropped = [{ runAttemptId: active, promptDropped: true as const }];
  const unsent = { attemptId: active, state: "unsent" } as const;
  const sending = { attemptId: active, state: "sending" } as const;
  const taken = { attemptId: active, state: "taken" } as const;
  const cut = [recoveryNotice];
  expect(progress("running", turn, [], unsent)).toBe("starting");
  expect(progress("running", turn, [], sending)).toBe("starting");
  expect(progress("running", [], [], taken)).toBe("taken");
  expect(progress("failed", turn, [], unsent)).toBe("failed");
  // A provider that refused it had the note put back to unsent, so this one only went quiet.
  expect(progress("failed", [], [], sending)).toBe("unconfirmed");
  expect(progress("failed", dropped, [], sending)).toBe("failed");
  expect(progress("failed", turn, [], sending)).toBe("unconfirmed");
  expect(progress("cancelled", turn, cut, unsent)).toBe("missing");
  expect(progress("cancelled", [], cut, sending)).toBe("unconfirmed");
  expect(progress("cancelled", [], cut, taken)).toBe("taken");
  expect(progress("failed", dropped, [], taken)).toBe("failed");
  // Someone took it out of the queue it was waiting in, so it is not theirs to send again.
  expect(progress("cancelled", turn, [{ ...recoveryNotice, title: "Wake paused" }], sending)).toBe(
    "dropped",
  );
});

it("goes by the wake's own attempt once another message restarts its turn", () => {
  const restarted = (
    status: OrchestrationV2Run["status"],
    state?: "unsent" | "sending" | "taken",
    promptDropped?: true,
  ) =>
    wakeProgress({
      messageId,
      run: run(status, MessageId.make("message:instead")),
      providerTurns: [
        { runAttemptId: earlier, ...(promptDropped === undefined ? {} : { promptDropped }) },
        { runAttemptId: active },
      ],
      turnItems: [],
      prompts: state === undefined ? [] : [{ attemptId: earlier, state }],
    }).type;
  expect(restarted("running", "sending")).toBe("replaced");
  expect(restarted("completed", "sending")).toBe("unconfirmed");
  expect(restarted("completed", "unsent")).toBe("missing");
  expect(restarted("completed", "sending", true)).toBe("missing");
  expect(restarted("running", "taken")).toBe("taken");
  // One from before there were notes goes by the turns, as it did then.
  expect(restarted("completed")).toBe("taken");
});

it("tells a person's cancel from a restart's, and a Stop from a failure", () => {
  expect(progress("cancelled")).toBe("dropped");
  expect(progress("cancelled", [], [recoveryNotice])).toBe("missing");
  expect(progress("interrupted", [], [{ type: "run_interrupt_request" }])).toBe("stopped");
  expect(progress("rolled_back")).toBe("dropped");
});

it("adds up the gaps between turns, and counts none of a turn still running", () => {
  const runs = [
    { startedAt: at(0), completedAt: at(100) },
    { startedAt: at(130), completedAt: at(200) },
    { startedAt: at(240), completedAt: null },
    { startedAt: null, completedAt: at(250) },
  ];
  expect(idleMsSince(runs, 100, 300)).toBe(70);
});
