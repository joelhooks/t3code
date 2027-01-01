import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CUT_BY_RESTART_ERROR_CODE,
  OUT_OF_MEMORY_ERROR_CODE,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderAdapterResumeThreadError } from "@t3tools/provider-core/server/ProviderAdapter";
import { ContextHandoffBackgroundWorkError } from "@t3tools/provider-core/server/failure";
import * as Effect from "effect/Effect";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Server Restart Continuation & Recovery", () => {
  const autoContinueStory = Story.make({
    name: "restart-continuation-on",
    continueThreadsAfterServerUpdate: true,
  });

  const noContinueStory = Story.make({
    name: "restart-continuation-off",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "cancels an interrupted turn on startup and automatically continues it when enabled",
    () => {
      const t1 = Thread.ref("restart-auto");
      return autoContinueStory(
        Story.runningTurn(t1, "refactor parser"),

        // Server restarts while turn is running -> old run is cancelled, continuation turn starts.
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        Story.runs(t1, ["cancelled", "completed"]),
      );
    },
  );

  it.effect.each(["next turn", "full summary", "startup", "restart"] as const)(
    "carries refused agent and user messages once in the handoff on %s",
    (trigger) => {
      const t = Thread.ref("restart-refused");
      const restarting = trigger === "startup" || trigger === "restart";
      const story =
        trigger === "full summary"
          ? Story.make({
              name: "refused-resume",
              providers: { codex: { scriptResumeThread: true } },
            })
          : autoContinueStory;
      const refuse = (dropped: boolean) => [
        Story.when(
          dropped
            ? Thread.send(t, "USER_NOTE")
            : Thread.send(t, "AGENT_MAIL", { createdBy: "agent", creationSource: "mcp" }),
        ),
        ...(trigger === "full summary" && !dropped
          ? [
              Story.call(Provider.resumeThread, { threadId: t }),
              Story.succeed(Provider.resumeThread),
            ]
          : []),
        Story.call(Provider.startTurn, { threadId: t }),
        ...(dropped ? [Story.emit(Provider.turnRunning(t))] : []),
        Story.fail(
          Provider.startTurn,
          Provider.startError(new ContextHandoffBackgroundWorkError(), {
            refusedBeforePrompt: true,
          }),
        ),
      ];
      return story(
        Story.runningTurn(t, "watch the build"),
        Story.emit(
          Provider.backgroundTasks(t, [{ taskId: "build", kind: "command", awaited: true }]),
        ),
        ...(trigger === "restart"
          ? [Story.emit(Provider.commandItem(t, { id: "watch", command: "watch build" }))]
          : []),
        Story.emit(Provider.turnCompleted(t)),
        ...refuse(true),
        ...refuse(false),
        Story.runs(t, ["completed", "failed", "failed"]),
        restarting ? Story.reconcile(trigger) : Story.when(Thread.send(t, "check the build")),
        ...(trigger === "full summary"
          ? [
              Story.call(Provider.resumeThread, { threadId: t }),
              Story.fail(
                Provider.resumeThread,
                ({ driver, providerThreadId }) =>
                  new ProviderAdapterResumeThreadError({
                    driver,
                    providerThreadId,
                    providerSessionId: ProviderSessionId.make("missing"),
                  }),
              ),
            ]
          : []),
        Story.turnStarts(
          t,
          /^(?![^]*AGENT_MAIL[^]*AGENT_MAIL)(?![^]*USER_NOTE[^]*USER_NOTE)(?=[^]*build)[^]*USER_NOTE[^]*AGENT_MAIL/,
        ),
        Story.emit(Provider.turnCompleted(t)),
        ...(restarting ? [Story.reconcile("startup")] : []),
        Story.runs(t, ["completed", "failed", "failed", "completed"]),
        Story.projection(t, ({ runs, contextHandoffs }) => {
          if (trigger === "full summary")
            assert.equal(contextHandoffs.at(-1)?.strategy, "full_thread_summary");
          if (!restarting) {
            assert.isUndefined(runs[3]?.restartContinuationOfRunId);
            return;
          }
          assert.equal(runs[3]?.restartContinuationOfRunId, runs[0]?.id);
          assert.isTrue(
            runs[0]?.restartCancelledBackgroundWork?.some((work) => work.id === "build"),
          );
          for (const failed of runs.slice(1, 3)) {
            assert.isNotNull(failed.startedAt);
            assert.isNotNull(failed.completedAt);
            assert.isUndefined(failed.restartCancelledBackgroundWork);
          }
        }),
      );
    },
  );

  // regression: #63041 the scheduled retry was refused because the dropped turn had ended
  it.effect(
    "starts a continuation again after its provider turn failed with a dropped prompt",
    () => {
      const t1 = Thread.ref("restart-dropped-prompt");
      return autoContinueStory(
        Story.runningTurn(t1, "refactor parser"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(
          Provider.turnFailed(t1, {
            message: "The provider timed out.",
            class: "transport_error",
            promptDropped: true,
          }),
        ),
        Story.runs(t1, ["cancelled", "failed"]),

        Story.advance("61 seconds"),
        Story.turnStarts(t1),
        Story.runs(t1, ["cancelled", "failed", "running"]),
      );
    },
  );

  it.effect.each(["startup", "shutdown"] as const)(
    "ends a turn cut at %s as a failure when continuation is disabled",
    (trigger) => {
      const t1 = Thread.ref("restart-disabled");
      return noContinueStory(
        Story.runningTurn(t1, "refactor parser"),
        Story.reconcile(trigger),
        Story.runs(t1, ["failed"]),
        Story.shell(t1, (shell) => assert.equal(shell.lastErrorCode, CUT_BY_RESTART_ERROR_CODE)),

        // The provider did nothing wrong, so the next messages are not held.
        Story.when(Thread.queue(t1, "carry on")),
        Story.turnStarts(t1, "carry on"),
      );
    },
  );

  it.effect("a restart leaves no sleep behind on the turn it cuts", () => {
    const t1 = Thread.ref("restart-asleep");
    return noContinueStory(
      Story.runningTurn(t1, "wait for the build"),
      Story.emit(Provider.sleep(t1, "running")),
      Story.shell(t1, (shell) => assert.isNotNull(shell.asleepUntil ?? null)),
      Story.reconcile("startup"),
      Story.runs(t1, ["failed"]),
      Story.shell(t1, (shell) => assert.isNull(shell.asleepUntil ?? null)),
      Story.projection(t1, (p) =>
        assert.deepEqual(
          p.turnItems.flatMap((item) => (item.type === "dynamic_tool" ? [item.status] : [])),
          ["cancelled"],
        ),
      ),
    );
  });

  it.effect.each(["fails", "declined"] as const)(
    "ends a cut turn as one failure when its resume is lost: %s",
    (outcome) => {
      const t1 = Thread.ref("restart-resume-lost");
      let isResuming = false;
      const run = Story.make({
        name: "restart-resume-lost",
        continueThreadsAfterServerUpdate: true,
        wrapProjectionStore: (store) => ({
          ...store,
          getThreadRecords: Effect.fn("test.getThreadRecords")(function* (id, fields, filter) {
            const records = yield* store.getThreadRecords(id, fields, filter);
            if (
              !isResuming ||
              !filter?.messageIds?.some((messageId) => messageId.includes("restart-continuation"))
            )
              return records;
            if (outcome === "fails")
              return yield* new ProjectionStore.ProjectionStoreReadError({ threadId: id });
            // As when a person moved the thread to another provider in between.
            return {
              ...records,
              thread: { ...records.thread, providerInstanceId: ProviderInstanceId.make("other") },
            };
          }),
        }),
      })(
        Story.runningTurn(t1, "refactor parser"),
        Story.when(Thread.queue(t1, "waiting")),
        Story.projection(t1, () => {
          isResuming = true;
        }),
        Story.reconcile("startup"),
        ...Array.from({ length: 4 }, () => Story.advance("1 second")),
        Story.runs(t1, ["failed", "queued:held"]),
        Story.shell(t1, (shell) => assert.equal(shell.lastErrorCode, CUT_BY_RESTART_ERROR_CODE)),
        Story.projection(t1, (p) =>
          assert.deepEqual(
            p.turnItems.flatMap((item) =>
              item.type === "error" || item.type === "system_notice" ? [item.type] : [],
            ),
            ["error"],
          ),
        ),
        Story.events(t1, (events) =>
          assert.equal(
            events.filter(
              (event) => event.type === "run.updated" && event.payload.status === "failed",
            ).length,
            1,
          ),
        ),

        Story.when(Thread.send(t1, "carry on")),
        Story.turnStarts(t1, "carry on"),
      );
      if (outcome === "declined") return run;
      // Every step passes, and the story then names the effect that gave up.
      return Effect.flip(run).pipe(
        Effect.map((failure) =>
          assert.match(
            failure.reason,
            /^failed outbox effects: provider-runtime\.continue \[failed/,
          ),
        ),
      );
    },
  );

  // A person's own message goes back to the queue instead, where they see it.
  it.effect.each([
    { resends: 0, story: noContinueStory },
    { resends: 3, story: autoContinueStory },
  ])("ends an agent's message as a failure when restarts cut $resends resends", (scenario) => {
    const t1 = Thread.ref("restart-agent-message");
    const cutBeforeItsPrompt = [
      Story.call(Provider.startTurn, { threadId: t1, text: /check the build$/ }),
      Story.advance("1 second"),
      Story.reconcile("startup", { abortInFlightCalls: true }),
    ];
    return scenario.story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "check the build", { createdBy: "agent", creationSource: "mcp" })),
      ...Array.from({ length: scenario.resends }, () => cutBeforeItsPrompt).flat(),
      ...cutBeforeItsPrompt,
      Story.runs(t1, ["failed"]),
      Story.shell(t1, (shell) => assert.equal(shell.lastErrorCode, CUT_BY_RESTART_ERROR_CODE)),
    );
  });

  it.effect("cancels a cut turn that a person had stopped or snoozed", () => {
    const stopped = Thread.ref("restart-disabled-stopped");
    const snoozed = Thread.ref("restart-disabled-snoozed");
    return noContinueStory(
      Story.runningTurn(stopped, "refactor parser"),
      Story.when(Thread.stop(stopped)),
      Story.call(Provider.interruptTurn, { threadId: stopped }),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.runs(stopped, ["cancelled"]),

      Story.runningTurn(snoozed, "refactor lexer"),
      Story.when(Thread.snooze(snoozed, 60 * 60_000)),
      Story.reconcile("startup"),
      Story.runs(snoozed, ["cancelled"]),
    );
  });

  it.effect(
    "upgrades a cut blocking delegate_task to completionWake=always so it wakes its parent",
    () => {
      const parent = Thread.ref("cut-blocking-parent");
      const waited = Thread.ref("cut-blocking-waited");
      const asyncTask = Thread.ref("cut-blocking-async");
      return autoContinueStory(
        Story.runningTurn(parent, "coordinate tasks"),
        Story.when(
          Thread.delegate(parent, "blocking child", {
            as: waited,
            completionWake: "settled_only",
          }),
        ),
        Story.turnStarts(waited, /blocking child/),

        Story.when(
          Thread.delegate(parent, "async child", {
            as: asyncTask,
            completionWake: "always",
          }),
        ),
        Story.turnStarts(asyncTask, /async child/),

        // Restart cuts parent and both children; blocking child is upgraded to wake its parent.
        Story.reconcile("startup"),
        Story.projection(parent, (p) => {
          const waitedTask = p.subagents.find((task) => task.prompt === "blocking child");
          const asyncSub = p.subagents.find((task) => task.prompt === "async child");
          assert.equal(waitedTask?.completionWake, "always");
          assert.equal(asyncSub?.completionWake, "always");
        }),

        // Answer continuations spawned by startup recovery.
        Story.call(Provider.startTurn, { threadId: parent }),
        Story.succeed(Provider.startTurn),
        Story.call(Provider.startTurn, { threadId: waited }),
        Story.succeed(Provider.startTurn),
        Story.call(Provider.startTurn, { threadId: asyncTask }),
        Story.succeed(Provider.startTurn),
      );
    },
  );

  it.effect(
    "continues a cut run ahead of queued follow-ups, leaving queued follow-ups held",
    () => {
      const t1 = Thread.ref("restart-queued");
      return autoContinueStory(
        Story.runningTurn(t1, "first task"),
        Story.when(Thread.queue(t1, "queued follow-up")),
        Story.runs(t1, ["running", "queued"]),

        // Restart cancels run 1 and runs continuation FIRST while keeping the queued follow-up held.
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        Story.projection(t1, (p) => {
          const queued = p.runs.find((r) => r.status === "queued");
          assert.isDefined(queued);
          assert.isTrue(queued.queueHeld);
        }),
      );
    },
  );

  it.effect.each([
    { sentBy: "the user", options: {} },
    { sentBy: "a client on return", options: { idleCompaction: "onReturn" as const } },
  ])(
    "[#30206] finishes a restarted /compact from $sentBy before draining its queue in order",
    ({ options }) => {
      const thread = Thread.ref("restart-compact");
      const compaction = [
        Story.call(Provider.compactThread, { threadId: thread, text: "/compact" }),
        Story.succeed(Provider.compactThread),
        Story.emit(Provider.turnRunning(thread)),
      ];
      return autoContinueStory(
        Story.runningTurn(thread, "hello"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.when(Thread.send(thread, "/compact", options)),
        compaction,
        Story.when(Thread.queue(thread, "first")),
        Story.when(Thread.queue(thread, "second")),
        Story.reconcile("startup"),
        compaction,
        Story.advance("1 second"),
        Story.reconcile("startup"),
        compaction,
        Story.projection(thread, (p) => {
          assert.lengthOf(
            p.runs.filter((run) => run.status === "queued" && run.queueHeld),
            2,
          );
        }),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(thread, "first"),
        Story.emit(Provider.turnCompleted(thread)),
        Story.turnStarts(thread, "second"),
      );
    },
  );

  it.effect("does not continue a run the user already asked to stop before the restart", () => {
    const t1 = Thread.ref("restart-after-stop");
    return autoContinueStory(
      Story.runningTurn(t1, "stop me before restart"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),

      // Process dies while interruptTurn is in flight; startup recovery must NOT resume the stopped run.
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.projection(t1, (p) => {
        assert.equal(p.runs.length, 1);
        assert.notEqual(p.runs[0]?.status, "running");
      }),
    );
  });

  it.effect(
    "stops auto-continuing after 3 consecutive process losses even across 22+ minutes",
    () => {
      const t1 = Thread.ref("restart-process-loss-cap");
      return autoContinueStory(
        Story.runningTurn(t1, "long running job"),

        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),

        // The 4th process loss exceeds the continuation cap even outside the 5m loop window.
        Story.advance("8 minutes"),
        Story.reconcile("startup"),
        Story.runs(t1, ["cancelled", "cancelled", "cancelled", "failed"]),
        Story.shell(t1, (shell) => assert.equal(shell.lastErrorCode, CUT_BY_RESTART_ERROR_CODE)),
      );
    },
  );
});

describe("Spec: A Turn Whose Agent Ran Out of Memory", () => {
  const story = Story.make({ name: "memory-kill", continueThreadsAfterServerUpdate: true });
  const memoryKill = (threadId: ThreadId) =>
    Provider.turnFailed(threadId, {
      message: "Killed: out of memory.",
      class: "transport_error",
      code: OUT_OF_MEMORY_ERROR_CODE,
    });
  const RESUMED = /ran out of memory[^]*Continue where you left off/;

  it.effect("resumes once, and stops when the resumed turn is killed too", () => {
    const t1 = Thread.ref("memory-twice");
    return story(
      Story.runningTurn(t1, "build everything"),
      Story.emit(memoryKill(t1)),
      Story.turnStarts(t1, RESUMED),
      Story.runs(t1, ["failed", "running"]),
      Story.emit(memoryKill(t1)),
      Story.runs(t1, ["failed", "failed"]),

      // The person's next message starts a chain of its own.
      Story.when(Thread.send(t1, "try the small build")),
      Story.turnStarts(t1, "try the small build"),
      Story.emit(memoryKill(t1)),
      Story.turnStarts(t1, RESUMED),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "failed", "failed", "completed"]),
    );
  });

  it.effect("counts the one resume across a restart in between", () => {
    const t1 = Thread.ref("memory-restart-between");
    return story(
      Story.runningTurn(t1, "build everything"),
      Story.emit(memoryKill(t1)),
      Story.turnStarts(t1, RESUMED),
      Story.reconcile("startup"),
      Story.turnStarts(t1, /^Continue where you left off/),
      Story.emit(memoryKill(t1)),
      Story.runs(t1, ["failed", "cancelled", "failed"]),
    );
  });

  it.effect("does not resume a turn a person stopped in the same second", () => {
    const t1 = Thread.ref("memory-stopped");
    return story(
      Story.runningTurn(t1, "build everything"),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.emit(memoryKill(t1)),
      Story.succeed(Provider.interruptTurn),
      Story.runs(t1, ["failed"]),
    );
  });

  it.effect("holds a waiting message until the resumed turn succeeds", () => {
    const t1 = Thread.ref("memory-queued");
    return story(
      Story.runningTurn(t1, "build everything"),
      Story.when(Thread.queue(t1, "then write it up")),
      Story.emit(memoryKill(t1)),
      Story.turnStarts(t1, RESUMED),
      Story.runs(t1, ["failed", "queued:held", "running"]),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "then write it up"),
      Story.runs(t1, ["failed", "completed", "running"]),
    );
  });

  it.effect("keeps a waiting message held when a person stops the resumed turn", () => {
    const t1 = Thread.ref("memory-queued-stop");
    return story(
      Story.runningTurn(t1, "build everything"),
      Story.when(Thread.queue(t1, "then write it up")),
      Story.emit(memoryKill(t1)),
      Story.turnStarts(t1, RESUMED),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.succeed(Provider.interruptTurn),
      Story.when(
        Thread.send(t1, "something else", { createdBy: "agent", creationSource: "server" }),
      ),
      Story.turnStarts(t1, /something else/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.projection(t1, (p) => {
        const waiting = p.runs.filter((run) => run.status === "queued");
        assert.deepEqual(
          waiting.map((run) => [run.queueHeld, run.queueHoldReason]),
          [[true, "stop"]],
        );
      }),
    );
  });

  it.effect("ends as a failure where threads may not continue by themselves", () => {
    const t1 = Thread.ref("memory-disabled");
    return Story.make({ name: "memory-off", continueThreadsAfterServerUpdate: false })(
      Story.runningTurn(t1, "build everything"),
      Story.emit(memoryKill(t1)),
      Story.runs(t1, ["failed"]),
    );
  });

  it.effect("leaves an agent that died any other way to the person", () => {
    const t1 = Thread.ref("memory-other-death");
    return story(
      Story.runningTurn(t1, "build everything"),
      Story.emit(
        Provider.turnFailed(t1, {
          message: "Claude Code process terminated by signal SIGKILL.",
          class: "transport_error",
          code: "process_killed_by_signal",
        }),
      ),
      Story.runs(t1, ["failed"]),
    );
  });
});

describe("Spec: Provider Runtime Recovery", () => {
  const story = Story.make({
    name: "runtime-recovery",
    continueThreadsAfterServerUpdate: false,
  });

  it.effect(
    "cancels in-flight runs, expires live runtime requests, and stops persisted sessions idempotently on process loss",
    () => {
      const t1 = Thread.ref("recovery-live-request");
      let eventsAfterFirstReconcile = 0;
      return story(
        Story.runningTurn(t1, "run migration"),
        Story.emit(Provider.approvalRequest(t1, { id: "approval-lost" })),
        Story.emit(Provider.userInputRequest(t1, { id: "question-lost" })),

        Story.reconcile("startup"),
        Story.events(t1, (events) => {
          eventsAfterFirstReconcile = events.length;
        }),
        Story.reconcile("startup"),
        Story.events(t1, (events) => {
          assert.equal(events.length, eventsAfterFirstReconcile);
        }),
        Story.runs(t1, ["cancelled"]),
        Story.projection(t1, (p) => {
          const byId = new Map<string, (typeof p.runtimeRequests)[number]>(
            p.runtimeRequests.map((req) => [req.id, req]),
          );
          assert.equal(byId.get("approval-lost")?.status, "expired");
          assert.equal(byId.get("approval-lost")?.responseCapability.type, "not_resumable");
          assert.equal(byId.get("question-lost")?.status, "expired");
          assert.equal(byId.get("question-lost")?.responseCapability.type, "not_resumable");
          assert.isTrue(p.providerSessions.every((session) => session.status === "stopped"));
        }),
      );
    },
  );

  it.effect.each([true, false])("recovers a context receipt with promptDropped = %s", (dropped) => {
    const t = Thread.ref("recover-note");
    return story(
      Story.when(Thread.create(t)),
      Story.when(Thread.record(t, "RECOVERY_NOTE", "next")),
      Story.when(Thread.send(t, "initial")),
      Story.turnStarts(t, /RECOVERY_NOTE[\s\S]*initial$/),
      Story.emit(Provider.turnInterrupted(t, dropped ? { promptDropped: true } : {})),
      Story.reconcile("startup"),
      Story.when(Thread.send(t, "subsequent")),
      Story.turnStarts(
        t,
        dropped ? /RECOVERY_NOTE[\s\S]*subsequent$/ : /^(?![\s\S]*RECOVERY_NOTE)[\s\S]*subsequent$/,
      ),
    );
  });

  it.effect("shows a background approval where it was asked and closes it on restart", () => {
    const t1 = Thread.ref("recovery-background-approval");
    return story(
      Story.runningTurn(t1, "clean up in the background"),
      Story.when(Thread.queue(t1, "next")),
      Story.when(Thread.queue(t1, "last")),
      Story.emit(Provider.approvalRequest(t1, { id: "background", background: true })),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "next"),
      Story.projection(t1, (p) => {
        assert.equal(p.runtimeRequests[0]?.status, "pending");
        // Clients drop a new item that sorts before the history they loaded, and a queued run's
        // place is still to come.
        const order = p.turnItems.flatMap((item) =>
          item.type === "user_message" || item.type === "approval_request" ? [item.type] : [],
        );
        assert.deepEqual(order, ["user_message", "approval_request", "user_message"]);
      }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "last"),
      Story.emit(Provider.turnCompleted(t1)),

      Story.reconcile("startup"),
      Story.projection(t1, (p) => {
        const card = p.turnItems.find((item) => item.type === "approval_request");
        assert.equal(p.runtimeRequests[0]?.status, "expired");
        assert.equal(card?.status, "cancelled");
        assert.equal(p.nodes.find((node) => node.id === card?.nodeId)?.status, "cancelled");
      }),
    );
  });

  it.effect("preserves async message-backed questions across startup and shutdown recovery", () => {
    const t1 = Thread.ref("recovery-async-question");
    return story(
      Story.runningTurn(t1, "ask async question"),
      Story.emit(Provider.userInputRequest(t1, { id: "async-q-1", responseMode: "message" })),
      Story.emit(Provider.turnCompleted(t1)),

      // Both shutdown and startup recovery keep async message-backed questions pending.
      Story.reconcile("shutdown"),
      Story.advance("1 second"),
      Story.reconcile("startup"),
      Story.projection(t1, (p) => {
        const question = p.runtimeRequests.find((req) => req.id === "async-q-1");
        assert.isDefined(question);
        assert.equal(question.status, "pending");
        assert.equal(question.responseCapability.type, "message");
      }),
    );
  });

  it.effect(
    "terminalizes stale running background commands on settled runs during recovery",
    () => {
      const t1 = Thread.ref("recovery-stale-bg");
      return story(
        Story.runningTurn(t1, "start background watcher"),
        Story.emit(
          Provider.commandItem(t1, {
            id: "bg-cmd-stale",
            command: "npm run watch",
            status: "running",
          }),
        ),
        Story.emit(Provider.turnCompleted(t1)),

        Story.reconcile("startup"),
        Story.projection(t1, (p) => {
          const cmd = p.turnItems.find((item) => item.id === "bg-cmd-stale");
          assert.isDefined(cmd);
          assert.notEqual(cmd.status, "running");
        }),
      );
    },
  );

  it.effect(
    "leaves delegated tasks on a settled parent to their own child threads after process loss",
    () => {
      const parent = Thread.ref("recovery-deleg-parent");
      const child = Thread.ref("recovery-deleg-child");
      return story(
        Story.runningTurn(parent, "spawn worker"),
        Story.when(Thread.delegate(parent, "child job", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /child job/),
        Story.emit(Provider.turnCompleted(parent)),

        // Startup recovery cancels the child's run, which settles the child and wakes the parent.
        Story.reconcile("startup"),
        Story.turnStarts(parent),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(child, ["cancelled"]),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.status, "completed");
          assert.notEqual(p.subagents[0]?.status, "running");
        }),
      );
    },
  );

  it.effect("holds queued messages across process loss until explicitly resumed", () => {
    const t1 = Thread.ref("recovery-queued-hold");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "queued-after-crash")),

      Story.reconcile("startup"),
      Story.runs(t1, ["failed", "queued:held"]),

      Story.when(Thread.resumeQueue(t1)),
      Story.turnStarts(t1, "queued-after-crash"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "completed"]),
    );
  });

  it.effect("settles a native subagent's child thread when its provider process is gone", () => {
    const parent = Thread.ref("recovery-native-subagent-parent");
    const child = Thread.ref("recovery-native-subagent-child");
    return story(
      Story.runningTurn(parent, "audit adapters in background"),
      Story.emit(
        Provider.nativeChild(parent, {
          child,
          status: "running",
        }),
      ),
      Story.emit(Provider.turnCompleted(parent, { childTurnsContinue: true })),

      Story.reconcile("startup"),
      Story.projection(parent, (p) => {
        const subagent = p.subagents[0];
        assert.isDefined(subagent);
        assert.notEqual(subagent.status, "running");
      }),
      Story.projection(child, (p) => {
        assert.isTrue(p.nodes.every((node) => node.status !== "running"));
        assert.isTrue(p.turnItems.every((item) => item.status !== "running"));
      }),
    );
  });
});

describe("Regressions: Restart Continuation", () => {
  const autoContinueStory = Story.make({
    name: "restart-continuation-regressions",
    continueThreadsAfterServerUpdate: true,
  });

  it.effect(
    "[PR #27222] chains continuation across repeated restarts and never duplicates or cancels a completed run",
    () => {
      const t1 = Thread.ref("chained-restart-cont");
      return autoContinueStory(
        Story.runningTurn(t1, "long analysis"),

        // First restart -> continuation #1 starts and is running when a second restart hits.
        Story.reconcile("startup"),
        Story.turnStarts(t1),

        // Second restart -> server chains continuation #2 cleanly and completes.
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.turnStarts(t1),
        Story.emit(Provider.turnCompleted(t1)),

        // Shutdown/startup after completion never cancels or duplicates the completed run.
        Story.advance("1 second"),
        Story.reconcile("shutdown"),
        Story.advance("1 second"),
        Story.reconcile("startup"),
        Story.runs(t1, ["cancelled", "cancelled", "completed"]),
      );
    },
  );
});
