import { assert, describe, it } from "@effect/vitest";
import { MessageId, ScheduledTaskId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import * as DateTime from "effect/DateTime";
import { wakeMessageId } from "../src/awakes/wakeMessage.ts";
import { queuedRunsInDeliveryOrder } from "../src/orchestration-v2/QueuedRunOrder.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const altModel = { instanceId: ProviderInstanceId.make("codex_alt"), model: "gpt-5.5" };
const claudeModel = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" };

describe("Spec: Queue and Holds", () => {
  describe("a sleeping turn", () => {
    const story = Story.make({ name: "queue-asleep" });
    const t1 = Thread.ref("asleep");
    const steered = (text: string | RegExp) => [
      Story.call(Provider.steerTurn, { threadId: t1, text }),
      Story.succeed(Provider.steerTurn),
    ];
    const agent = { createdBy: "agent", creationSource: "mcp", explicitQueue: true } as const;

    it.effect("wakes for the queue in order, up to a message that needs its own turn", () =>
      story(
        Story.runningTurn(t1, "wait for the build"),
        Story.when(Thread.queue(t1, "from a person")),
        Story.when(Thread.queue(t1, "from an agent", agent)),
        Story.when(Thread.queue(t1, "start over", { freshContext: true })),
        Story.when(Thread.queue(t1, "behind it")),
        Story.emit(Provider.sleep(t1, "running")),
        ...steered("from a person"),
        ...steered(/from an agent$/),
        Story.runs(t1, ["running", "cancelled", "cancelled", "queued", "queued"]),
        Story.shell(t1, (shell) => assert.isNotNull(shell.asleepUntil ?? null)),
        Story.emit(Provider.sleep(t1, "completed")),
        Story.shell(t1, (shell) => assert.isNull(shell.asleepUntil ?? null)),
        Story.when(Thread.queue(t1, "while awake")),
        Story.runs(t1, ["running", "cancelled", "cancelled", "queued", "queued", "queued"]),
      ),
    );

    it.effect("wakes for a message queued while it sleeps, and offers a declined one once", () =>
      story(
        Story.runningTurn(t1, "wait for the build"),
        Story.emit(Provider.sleep(t1, "running")),
        Story.when(Thread.queue(t1, "news", agent)),
        Story.call(Provider.steerTurn, { threadId: t1, text: /news$/ }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),
        Story.runs(t1, ["running", "cancelled", "queued"]),
        Story.when(Thread.queue(t1, "more news")),
        Story.runs(t1, ["running", "cancelled", "queued", "queued"]),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, /news$/),
      ),
    );

    it.effect("does not wake, or take mail as the answer, while a question is open", () =>
      story(
        Story.runningTurn(t1, "wait for the build"),
        Story.emit(Provider.userInputRequest(t1, { id: "which", responseMode: "message" })),
        Story.emit(Provider.sleep(t1, "running")),
        Story.when(Thread.queue(t1, "mail", agent)),
        Story.runs(t1, ["running", "queued"]),
        Story.projection(t1, (p) =>
          assert.deepEqual(
            p.runtimeRequests.map((request) => request.status),
            ["pending"],
          ),
        ),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, /mail$/),
      ),
    );

    it.effect("wakes without the saved mail, which still comes with the next turn", () =>
      story(
        Story.runningTurn(t1, "wait for the build"),
        Story.when(Thread.record(t1, "SAVED_NOTE", "next")),
        Story.emit(Provider.sleep(t1, "running")),
        Story.when(Thread.queue(t1, "wake up")),
        ...steered("wake up"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.when(Thread.send(t1, "after")),
        Story.turnStarts(t1, /SAVED_NOTE[\s\S]*after$/),
      ),
    );

    it.effect("forgets a sleep that its turn never ended", () =>
      story(
        Story.runningTurn(t1, "wait for the build"),
        Story.emit(Provider.sleep(t1, "running")),
        Story.emit(
          Provider.turnFailed(t1, {
            message: "Provider failed",
            class: "provider_error",
            code: "provider_failed",
          }),
        ),
        Story.when(Thread.send(t1, "try again")),
        Story.turnStarts(t1, /try again$/),
        Story.when(Thread.queue(t1, "for later")),
        Story.runs(t1, ["failed", "running", "queued"]),
        Story.emit(Provider.sleep(t1, "running")),
        ...steered("for later"),
      ),
    );

    it.effect("leaves held messages alone until the hold is released", () =>
      story(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "held")),
        Story.when(Thread.interrupt(t1, { holdQueue: true })),
        ...Story.turnInterrupts(t1),
        Story.runs(t1, ["interrupted", "queued:held"]),
        Story.when(Thread.send(t1, "wait", { createdBy: "agent", creationSource: "mcp" })),
        Story.turnStarts(t1, /wait$/),
        Story.emit(Provider.sleep(t1, "running")),
        Story.runs(t1, ["interrupted", "queued:held", "running"]),
        Story.when(Thread.resumeQueue(t1)),
        ...steered("held"),
      ),
    );
  });

  it.effect.each(["provider_error", "usage_limit"] as const)(
    "holds a queued message after a %s failure until resumed or reset passes",
    (failureClass) => {
      const story = Story.make({ name: `queue-hold-${failureClass}` });
      const t1 = Thread.ref(`queue-hold-${failureClass}`);
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "queued")),
        Story.emit(
          Provider.turnFailed(t1, {
            message: "Provider failed",
            class: failureClass,
            code: "provider_failed",
            ...(failureClass === "usage_limit" ? { resetInMs: 60 * 60_000 } : {}),
          }),
        ),
        ...(failureClass === "provider_error"
          ? [
              Story.when(Thread.record(t1, "queued context", "next")),
              Story.runs(t1, ["failed", "queued:held"]),
              Story.when(Thread.resumeQueue(t1)),
              Story.turnStarts(t1, /queued context[\s\S]*queued$/),
              Story.emit(Provider.turnCompleted(t1)),
              Story.runs(t1, ["failed", "completed"]),
              Story.when(Thread.send(t1, "after")),
              Story.turnStarts(t1, "after"),
            ]
          : [
              Story.resumeQueuedRuns(),
              Story.runs(t1, ["failed", "queued"]),
              Story.projection(t1, (p) => {
                assert.isFalse(p.turnItems.some((item) => item.runId === p.runs[1]?.id));
              }),
              Story.when(Thread.resumeQueue(t1)),
              Story.rejected("OrchestratorDispatchError", /Continue the limited thread/),
              Story.runs(t1, ["failed", "queued"]),
            ]),
      );
    },
  );

  it.effect("only a success on the queued provider releases a person's failure hold", () => {
    const story = Story.make({
      name: "queue-release-provider",
      defaultModel: codexModel,
      providers: { codex: { driver: "codex" }, codex_alt: { driver: "codex" } },
    });
    const t1 = Thread.ref("held-provider");
    const agent = { createdBy: "agent", creationSource: "server" } as const;
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(
        Thread.queue(t1, "original provider", { modelSelection: codexModel }),
        Thread.queue(t1, "follow the thread"),
        Thread.queue(t1, "agent mail", agent),
      ),
      Story.emit(Provider.turnFailed(t1, { message: "transient 502" })),
      Story.runs(t1, ["failed", "queued:held", "queued:held", "queued:held"]),
      Story.when(Thread.send(t1, "tick", { ...agent, modelSelection: altModel })),
      Story.call(story.providers.codex.unloadThread, { threadId: t1 }),
      Story.succeed(story.providers.codex.unloadThread),
      Story.turnStarts(t1, /tick$/, { provider: story.providers.codex_alt }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /follow the thread$/, { provider: story.providers.codex_alt }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /agent mail$/, { provider: story.providers.codex_alt }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "queued:held", "completed", "completed", "completed"]),
      Story.projection(t1, (p) => assert.equal(p.runs[1]?.queueHoldReason, "provider_failure")),
    );
  });

  describe("agents' mail after a failed turn", () => {
    const agent = { createdBy: "agent", creationSource: "mcp" } as const;
    const failed = (threadId: ThreadId, code?: string) =>
      Provider.turnFailed(threadId, {
        message: "The provider went silent.",
        class: "transport_error",
        ...(code === undefined ? {} : { code }),
      });
    const agentTurn = (threadId: ThreadId) => [
      Story.when(Thread.create(threadId)),
      Story.when(Thread.send(threadId, "agent work", agent)),
      Story.turnStarts(threadId, /agent work$/),
    ];
    const story = Story.make({ name: "queue-mail-after-failure" });

    it.effect("goes on by itself, and the failure stays on the thread", () => {
      const t1 = Thread.ref("mail-goes-on");
      return story(
        ...agentTurn(t1),
        Story.when(Thread.queue(t1, "one", agent), Thread.queue(t1, "two", agent)),
        Story.emit(failed(t1)),
        Story.turnStarts(t1, /one$/),
        Story.runs(t1, ["failed", "running", "queued:held"]),
        Story.projection(t1, (p) => assert.equal(p.thread.unattendedFailure?.runId, p.runs[0]?.id)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, /two$/),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["failed", "completed", "completed"]),
        Story.shell(t1, (shell) => assert.isDefined(shell.unattendedFailure?.runId)),
        // Clients compare the two times to drop the mark.
        Story.when(Thread.visit(t1)),
        Story.shell(t1, (shell) =>
          assert.isAtLeast(
            DateTime.toEpochMillis(shell.lastVisitedAt!),
            Date.parse(shell.unattendedFailure!.failedAt),
          ),
        ),
      );
    });

    it.effect.each(["started it", "joined it"] as const)(
      "stays held when a person %s",
      (person) => {
        const t1 = Thread.ref("mail-person-turn");
        return story(
          ...(person === "started it"
            ? [Story.runningTurn(t1, "my question")]
            : [
                ...agentTurn(t1),
                Story.when(Thread.steer(t1, "my question")),
                Story.call(Provider.steerTurn, { threadId: t1 }),
                Story.succeed(Provider.steerTurn),
              ]),
          Story.when(Thread.queue(t1, "one", agent)),
          Story.emit(failed(t1)),
          Story.runs(t1, ["failed", "queued:held"]),
          Story.projection(t1, (p) => assert.isUndefined(p.thread.unattendedFailure)),
        );
      },
    );

    it.effect.each(["a person", "a rule"] as const)(
      "counts an approval by %s for who took part",
      (approver) => {
        const t1 = Thread.ref("mail-approval");
        return story(
          ...agentTurn(t1),
          Story.when(Thread.queue(t1, "one", agent)),
          Story.emit(Provider.approvalRequest(t1, { id: "approval" })),
          ...(approver === "a person"
            ? [
                Story.when(
                  Thread.respond(t1, "approval", { decision: "accept", createdBy: "user" }),
                ),
                Story.call(Provider.respondToRuntimeRequest, { threadId: t1 }),
                Story.succeed(Provider.respondToRuntimeRequest),
              ]
            : []),
          Story.emit(Provider.approvalResolved(t1, "approval")),
          Story.emit(failed(t1)),
          ...(approver === "a person"
            ? [Story.runs(t1, ["failed", "queued:held"])]
            : [Story.turnStarts(t1, /one$/)]),
        );
      },
    );

    it.effect("does not hand a failed turn's sleep to the turn that goes on", () => {
      const t1 = Thread.ref("mail-after-sleep");
      const queued = { ...agent, explicitQueue: true } as const;
      return story(
        ...agentTurn(t1),
        Story.emit(Provider.sleep(t1, "running")),
        Story.when(Thread.queue(t1, "one", { ...queued, freshContext: true })),
        Story.emit(failed(t1)),
        Story.turnStarts(t1, /one$/),
        Story.when(Thread.queue(t1, "two", queued)),
        Story.runs(t1, ["failed", "running", "queued"]),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, /two$/),
      );
    });

    it.effect(
      "delivers a person's messages in order before later mail after a successful retry",
      () => {
        const t1 = Thread.ref("mail-person-between");
        return story(
          ...agentTurn(t1),
          Story.when(
            Thread.queue(t1, "one", agent),
            Thread.queue(t1, "first question"),
            Thread.queue(t1, "second question"),
            Thread.queue(t1, "two", agent),
          ),
          Story.emit(failed(t1)),
          Story.turnStarts(t1, /one$/),
          Story.runs(t1, ["failed", "running", "queued:held", "queued:held", "queued:held"]),
          Story.emit(Provider.turnCompleted(t1)),
          Story.turnStarts(t1, "first question"),
          Story.runs(t1, ["failed", "completed", "running", "queued", "queued"]),
          Story.emit(Provider.turnCompleted(t1)),
          Story.turnStarts(t1, "second question"),
          Story.emit(Provider.turnCompleted(t1)),
          Story.turnStarts(t1, /two$/),
          Story.emit(Provider.turnCompleted(t1)),
          Story.runs(t1, ["failed", "completed", "completed", "completed", "completed"]),
        );
      },
    );

    it.effect.each(["during the turn", "after it failed"] as const)(
      "never passes a queue that a person stopped %s",
      (stopped) => {
        const t1 = Thread.ref("mail-behind-stop");
        const during = stopped === "during the turn";
        const isStopped = (p: OrchestrationV2ThreadProjection) =>
          assert.deepEqual(
            p.runs.flatMap((run) => (run.status === "queued" ? [run.queueHoldReason] : [])),
            ["stop", "stop"],
          );
        return story(
          ...agentTurn(t1),
          Story.when(Thread.queue(t1, "my question"), Thread.queue(t1, "one", agent)),
          ...(during
            ? [
                Story.when(Thread.stop(t1)),
                Story.call(Provider.interruptTurn, { threadId: t1 }),
                Story.succeed(Provider.interruptTurn),
                Story.emit(Provider.turnInterrupted(t1)),
              ]
            : [Story.emit(failed(t1)), Story.when(Thread.stop(t1))]),
          Story.projection(t1, isStopped),

          Story.when(Thread.send(t1, "sent since", agent)),
          Story.turnStarts(t1, /sent since$/),
          Story.emit(Provider.turnCompleted(t1)),
          Story.runs(t1, [
            during ? "interrupted" : "failed",
            "queued:held",
            "queued:held",
            "completed",
          ]),
          Story.projection(t1, isStopped),
        );
      },
    );

    it.effect("holds the rest and says so when the next turn fails too", () => {
      const t1 = Thread.ref("mail-two-failures");
      return story(
        ...agentTurn(t1),
        Story.when(
          Thread.queue(t1, "one", agent),
          Thread.queue(t1, "two", agent),
          Thread.queue(t1, "three", agent),
        ),
        Story.emit(failed(t1)),
        Story.turnStarts(t1, /one$/),
        Story.emit(failed(t1)),
        Story.runs(t1, ["failed", "failed", "queued:held", "queued:held"]),
        Story.projection(t1, (p) =>
          assert.deepEqual(
            p.turnItems.flatMap((item) => (item.type === "system_notice" ? [item.message] : [])),
            ["Failed twice. Resume to send 2 held messages."],
          ),
        ),
        // A person resumes; a success then starts the count again.
        Story.when(Thread.resumeQueue(t1)),
        Story.turnStarts(t1, /two$/),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, /three$/),
        Story.when(Thread.queue(t1, "four", agent)),
        Story.emit(failed(t1)),
        Story.turnStarts(t1, /four$/),
      );
    });

    it.effect.each(["before", "after"] as const)(
      "keeps mail whose turn failed %s the provider took its prompt",
      (when) => {
        const t1 = Thread.ref("mail-not-taken");
        const oneId = MessageId.make("message:one");
        const notice = (p: OrchestrationV2ThreadProjection) =>
          p.turnItems.flatMap((item) => (item.type === "system_notice" ? [item.message] : []));
        const waiting = (p: OrchestrationV2ThreadProjection) =>
          queuedRunsInDeliveryOrder(p).map(
            (run) => p.messages.find(({ id }) => id === run.userMessageId)?.text,
          );
        return story(
          ...agentTurn(t1),
          Story.when(
            Thread.queue(t1, "one", { ...agent, messageId: oneId, freshContext: true }),
            Thread.queue(t1, "two", agent),
          ),
          Story.emit(failed(t1)),
          ...(when === "before"
            ? [
                Story.call(Provider.startTurn, { threadId: t1, text: /one$/ }),
                Story.fail(
                  Provider.startTurn,
                  Provider.startError("overloaded", { refusedBeforePrompt: true }),
                ),
                Story.projection(t1, (p) => {
                  assert.deepEqual(waiting(p), ["one", "two"]);
                  assert.isTrue(p.runs.every((run) => run.status !== "queued" || run.queueHeld));
                  assert.lengthOf(
                    p.messages.filter(({ text }) => text === "one"),
                    1,
                  );
                  assert.equal(p.messages.find(({ text }) => text === "one")?.id, oneId);
                  assert.lengthOf(
                    p.turnItems.filter(
                      (item) => item.type === "user_message" && item.messageId === oneId,
                    ),
                    1,
                  );
                  assert.match(notice(p).join(), /2 held messages/);
                }),
                Story.when(Thread.resumeQueue(t1)),
                Story.turnStarts(t1, /one$/),
                Story.projection(t1, (p) => assert.isTrue(p.runs.at(-1)?.freshContext)),
                Story.emit(Provider.turnCompleted(t1)),
              ]
            : [
                Story.turnStarts(t1, /one$/),
                Story.emit(failed(t1)),
                Story.projection(t1, (p) => {
                  assert.deepEqual(waiting(p), ["two"]);
                  assert.match(notice(p).join(), /1 held message\./);
                }),
                Story.when(Thread.resumeQueue(t1)),
              ]),
          Story.turnStarts(t1, /two$/),
        );
      },
    );

    it.effect.each([true, false])(
      "counts a failure before a restart, with continuing after restarts %s",
      (continueThreadsAfterServerUpdate) => {
        const t1 = Thread.ref("mail-restart-between");
        return Story.make({ name: "queue-mail-restart", continueThreadsAfterServerUpdate })(
          ...agentTurn(t1),
          Story.when(Thread.queue(t1, "one", agent), Thread.queue(t1, "two", agent)),
          Story.emit(failed(t1)),
          Story.turnStarts(t1, /one$/),
          Story.reconcile("startup"),
          ...(continueThreadsAfterServerUpdate
            ? [Story.turnStarts(t1)]
            : [
                Story.when(Thread.send(t1, "sent since", agent)),
                Story.turnStarts(t1, /sent since$/),
              ]),
          Story.emit(failed(t1)),
          Story.runs(t1, [
            "failed",
            continueThreadsAfterServerUpdate ? "cancelled" : "failed",
            "queued:held",
            "failed",
          ]),
        );
      },
    );

    it.effect.each([
      { failure: "unauthorized", class: "provider_error" as const },
      { failure: "a permission failure", class: "permission_error" as const },
    ])("waits for a person after $failure", (scenario) => {
      const t1 = Thread.ref("mail-sign-in");
      return story(
        ...agentTurn(t1),
        Story.when(Thread.queue(t1, "one", agent)),
        Story.emit(
          Provider.turnFailed(t1, {
            message: "Your access token could not be refreshed.",
            class: scenario.class,
            code: scenario.failure,
          }),
        ),
        Story.runs(t1, ["failed", "queued:held"]),
      );
    });

    it.effect("waits behind a wake, and follows it once a turn completes", () => {
      const t1 = Thread.ref("mail-behind-wake");
      return story(
        ...agentTurn(t1),
        Story.when(
          Thread.queue(t1, "wake", {
            createdBy: "agent",
            creationSource: "server",
            messageId: wakeMessageId("watch", "1"),
            notification: {
              source: { kind: "system" },
              outcome: "updated",
              summary: "The build finished",
            },
          }),
          Thread.queue(t1, "one", agent),
        ),
        Story.emit(failed(t1)),
        Story.runs(t1, ["failed", "queued:held", "queued:held"]),
        Story.projection(t1, (p) => assert.equal(p.runs[1]?.queueHoldReason, "provider_failure")),
        Story.when(Thread.send(t1, "sent since", agent)),
        Story.turnStarts(t1, /sent since$/),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, /^wake$/),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, /one$/),
      );
    });
  });

  it.effect("keeps a stopped agent message held after a later run, but not one sent since", () => {
    const story = Story.make({ name: "queue-stop-outlasts-later-run" });
    const t1 = Thread.ref("stopped-agent");
    const agent = { createdBy: "agent", creationSource: "server" } as const;
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "agent-issue", agent)),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.runs(t1, ["interrupted", "queued:held"]),

      Story.when(Thread.send(t1, "tick", agent)),
      Story.turnStarts(t1, "tick"),
      Story.when(Thread.queue(t1, "after-stop", agent)),
      Story.runs(t1, ["interrupted", "queued:held", "running", "queued:held"]),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "after-stop"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["interrupted", "queued:held", "completed", "completed"]),
    );
  });

  it.effect.each(["the reset passes", "the user resumes"] as const)(
    "holds a limited provider's queue through another provider's turn until %s",
    (release) => {
      const story = Story.make({
        name: `queue-limit-switch-${release}`,
        defaultModel: codexModel,
        providers: {
          codex: { driver: "codex" },
          codex_alt: { driver: "codex" },
        },
      });
      const t1 = Thread.ref(`limit-switch-${release}`);
      return story(
        Story.when(Thread.create(t1, { modelSelection: codexModel })),
        Story.when(Thread.send(t1, "limited")),
        Story.turnStarts(t1, "limited"),
        Story.when(Thread.queue(t1, "queued-codex", { modelSelection: codexModel })),
        Story.emit(
          Provider.turnFailed(t1, {
            message: "Usage limit reached",
            class: "usage_limit",
            code: "usage_limit",
            resetInMs: 60 * 60_000,
          }),
        ),

        // A turn on another provider unloads codex and completes while codex remains limited.
        Story.when(Thread.send(t1, "alt-turn", { modelSelection: altModel })),
        Story.call(story.providers.codex.unloadThread, { threadId: t1 }),
        Story.succeed(story.providers.codex.unloadThread),
        Story.call(story.providers.codex_alt.startTurn, { threadId: t1, text: /alt-turn/ }),
        Story.succeed(story.providers.codex_alt.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.resumeQueuedRuns(),
        Story.runs(t1, ["failed", "queued", "completed"]),

        ...(release === "the reset passes"
          ? [Story.advance("61 minutes"), Story.resumeQueuedRuns()]
          : [
              Story.when(Thread.resumeQueue(t1)),
              Story.call(story.providers.codex_alt.unloadThread, { threadId: t1 }),
              Story.succeed(story.providers.codex_alt.unloadThread),
            ]),
        Story.call(story.providers.codex.startTurn, { threadId: t1, text: /queued-codex/ }),
        Story.succeed(story.providers.codex.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["failed", "completed", "completed"]),
      );
    },
  );

  it.effect(
    "starts queued agent and scheduled deliveries on a model selection set while they waited",
    () => {
      const picked = { ...codexModel, model: "gpt-5.5" };
      const story = Story.make({
        name: "queue-later-model-pick",
        defaultModel: codexModel,
        providers: {
          codex: { driver: "codex" },
          codex_alt: { driver: "codex" },
        },
      });
      const t1 = Thread.ref("later-pick-agent");
      const t2 = Thread.ref("later-pick-scheduled");
      return story(
        // Agent message with no explicit model inherits the selection picked while waiting.
        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "agent msg", { createdBy: "agent", creationSource: "mcp" })),
        Story.when(Thread.setModel(t1, picked)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.call(story.providers.codex.applyModelSelection, { threadId: t1 }),
        Story.succeed(story.providers.codex.applyModelSelection),
        Story.call(story.providers.codex.startTurn, { threadId: t1, text: /agent msg/ }),
        Story.succeed(story.providers.codex.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          assert.deepEqual(p.runs[1]?.modelSelection, picked);
          assert.deepEqual(p.thread.modelSelection, picked);
        }),

        // Scheduled task delivery follows a provider/model change made while the queue was held.
        Story.runningTurn(t2, "busy"),
        Story.when(
          Thread.queue(t2, "scheduled prompt", {
            scheduledTaskId: ScheduledTaskId.make("task:later-pick"),
          }),
        ),
        Story.when(Thread.stop(t2)),
        Story.call(story.providers.codex.interruptTurn, { threadId: t2 }),
        Story.succeed(story.providers.codex.interruptTurn),
        Story.emit(Provider.turnInterrupted(t2)),
        Story.when(Thread.setModel(t2, altModel)),
        Story.when(Thread.resumeQueue(t2)),
        Story.call(story.providers.codex.unloadThread, { threadId: t2 }),
        Story.succeed(story.providers.codex.unloadThread),
        Story.call(story.providers.codex_alt.startTurn, {
          threadId: t2,
          text: /scheduled prompt/,
        }),
        Story.succeed(story.providers.codex_alt.startTurn),
        Story.emit(Provider.turnRunning(t2)),
        Story.emit(Provider.turnCompleted(t2)),
        Story.projection(t2, (p) => {
          assert.deepEqual(p.runs[1]?.modelSelection, altModel);
          assert.equal(p.thread.providerInstanceId, altModel.instanceId);
        }),
      );
    },
  );

  const usageLimitReached = {
    message: "Usage limit reached",
    class: "usage_limit",
    code: "usage_limit",
    resetInMs: 60 * 60_000,
  } as const;

  it.effect.each(["after", "before"] as const)(
    "holds the queue behind a rewound usage-limited turn for an edit sent %s the rewind ends",
    (sent) => {
      const story = Story.make({ name: `queue-limit-rewind-${sent}` });
      const t1 = Thread.ref(`limit-rewind-${sent}`);
      const sendEdit = Story.when(Thread.send(t1, "edited prompt"));
      return story(
        Story.runningTurn(t1, "limited"),
        Story.when(Thread.queue(t1, "follow-up")),
        Story.emit(Provider.turnFailed(t1, usageLimitReached)),
        Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: t1 }),
        ...(sent === "before"
          ? [sendEdit, Story.succeed(Provider.rollbackThread)]
          : [
              Story.succeed(Provider.rollbackThread),
              Story.advance("61 minutes"),
              Story.resumeQueuedRuns(),
              Story.runs(t1, ["rolled_back", "queued:held"]),
              sendEdit,
            ]),
        Story.turnStarts(t1, "edited prompt"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "follow-up"),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  it.effect("drains a prompt sent after Send now while a usage-limited turn rewinds", () => {
    const story = Story.make({
      name: "queue-limit-rewind-send-now",
      defaultModel: codexModel,
      providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
    });
    const { codex, claude } = story.providers;
    const t1 = Thread.ref("limit-rewind-send-now");
    return story(
      Story.runningTurn(t1, "limited"),
      Story.when(Thread.queue(t1, "plain follow-up")),
      Story.when(Thread.queue(t1, "claude follow-up", { modelSelection: claudeModel })),
      Story.emit(Provider.turnFailed(t1, usageLimitReached)),
      Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
      Story.call(codex.rollbackThread, { threadId: t1 }),
      Story.when(Thread.startQueued(t1, 1)),
      Story.when(Thread.send(t1, "fresh prompt")),
      Story.succeed(codex.rollbackThread),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(t1, "claude follow-up", { provider: claude }),
      Story.emit(Provider.turnCompleted(t1)),
      // Neither waits for a second send or Resume. A message that named no model follows the thread.
      Story.turnStarts(t1, "plain follow-up", { provider: claude }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "fresh prompt", { provider: claude }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect.each([
    { outcome: "sends the queued message after the limit", name: "once" },
    { outcome: "sends the queued message after the limit, asked twice,", name: "twice" },
    { outcome: "keeps a later Stop's hold", name: "stopped" },
  ] as const)("$outcome when the rewind fails", ({ name }) => {
    const stopped = name === "stopped";
    const story = Story.make({
      name: `queue-limit-rewind-fails-${name}`,
      expectedFailedEffects: ["provider-thread.rollback"],
    });
    const t1 = Thread.ref(`limit-rewind-fails-${name}`);
    const failedAttempt = [
      Story.call(Provider.rollbackThread, { threadId: t1 }),
      Story.fail(Provider.rollbackThread, Provider.rollbackError("rewind failed")),
      Story.advance("5 minutes"),
    ];
    return story(
      Story.runningTurn(t1, "limited"),
      Story.when(Thread.queue(t1, "follow-up")),
      Story.emit(Provider.turnFailed(t1, usageLimitReached)),
      Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
      Story.runs(t1, ["failed", "queued:held"]),
      ...(stopped ? [Story.when(Thread.stop(t1))] : []),
      ...(name === "twice" ? [Story.when(Thread.rollback(t1, 0, { restoreFiles: false }))] : []),
      // The effect worker gives up after five attempts, for each request.
      ...Array.from({ length: name === "twice" ? 10 : 5 }, () => failedAttempt).flat(),
      Story.runs(t1, ["failed", stopped ? "queued:held" : "queued"]),
      Story.advance("61 minutes"),
      // The automatic continuation is an agent's message, which releases no hold on a user's.
      Story.when(Thread.send(t1, "continue", { createdBy: "agent", creationSource: "server" })),
      Story.turnStarts(t1, "continue"),
      Story.emit(Provider.turnCompleted(t1)),
      ...(stopped
        ? [Story.runs(t1, ["failed", "queued:held", "completed"])]
        : [Story.turnStarts(t1, "follow-up"), Story.emit(Provider.turnCompleted(t1))]),
    );
  });

  it.effect("places held queued messages after a continuation that started first", () => {
    const story = Story.make({ name: "queue-continuation-order" });
    const t1 = Thread.ref("continuation-order");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "first-queued"), Thread.queue(t1, "second-queued")),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.runs(t1, ["interrupted", "queued:held", "queued:held"]),

      Story.when(Thread.send(t1, "continue")),
      Story.turnStarts(t1, "continue"),
      Story.when(Thread.resumeQueue(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "first-queued"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "second-queued"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.projection(t1, (p) => {
        const texts = p.runs.map(
          (run) => p.messages.find((msg) => msg.id === run.userMessageId)?.text,
        );
        assert.deepEqual(texts, ["active", "continue", "first-queued", "second-queued"]);
        const ordinals = p.runs.map((run) => run.ordinal);
        assert.deepEqual(
          ordinals,
          ordinals.toSorted((a, b) => a - b),
        );
      }),
    );
  });

  it.effect(
    "rejects moving a queued message ahead of a wake notification and starts wakes behind a failure",
    () => {
      const story = Story.make({ name: "queue-wake-ordering" });
      const t1 = Thread.ref("wake-ordering");
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(
          Thread.queue(t1, "provider-wake", {
            createdBy: "agent",
            creationSource: "provider",
            notification: {
              source: { kind: "background_task" },
              outcome: "updated",
              summary: "Background activity updated",
            },
          }),
          Thread.queue(t1, "queued-user"),
        ),
        // Wake notifications stay ahead of user-queued messages.
        Story.when(Thread.reorderQueued(t1, 1, 0)),
        Story.rejected("OrchestratorDispatchError", /cannot be reordered ahead/),

        // When the active run fails, the provider wake still starts while the user's message is held.
        Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
        Story.turnStarts(t1, "provider-wake"),
        Story.runs(t1, ["failed", "running", "queued:held"]),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "queued-user"),
      );
    },
  );

  it.effect("edits, re-targets provider/model, and removes queued runs", () => {
    const story = Story.make({
      name: "queue-edit-remove",
      defaultModel: claudeModel,
      providers: {
        claude: { driver: "claudeAgent" },
        codex: { driver: "codex" },
        codex_alt: { driver: "codex" },
      },
    });
    const t1 = Thread.ref("queue-edit");
    const editedSelection = {
      ...altModel,
      options: [
        { id: "reasoningEffort", value: "medium" },
        { id: "fastMode", value: true },
      ],
    };
    return story(
      Story.when(Thread.create(t1, { modelSelection: claudeModel })),
      Story.when(Thread.send(t1, "active")),
      Story.call(story.providers.claude.startTurn, { threadId: t1, text: "active" }),
      Story.succeed(story.providers.claude.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.when(
        Thread.queue(t1, "original", { modelSelection: codexModel }),
        Thread.queue(t1, "to-remove", { modelSelection: codexModel }),
      ),

      Story.when(
        Thread.editQueued(t1, 0, {
          text: "edited prompt",
          modelSelection: editedSelection,
        }),
      ),
      Story.when(Thread.cancelQueued(t1, 1)),
      Story.projection(t1, (p) => {
        const edited = p.runs[1]!;
        const cancelled = p.runs[2]!;
        assert.deepEqual(edited.modelSelection, editedSelection);
        assert.equal(cancelled.status, "cancelled");
        assert.isFalse(
          p.visibleTurnItems.some(
            (row) => row.item.type === "user_message" && row.item.runId === cancelled.id,
          ),
        );
      }),

      Story.emit(Provider.turnCompleted(t1)),
      Story.call(story.providers.claude.unloadThread, { threadId: t1 }),
      Story.succeed(story.providers.claude.unloadThread),
      Story.call(story.providers.codex_alt.startTurn, {
        threadId: t1,
        text: /edited prompt/,
      }),
      Story.succeed(story.providers.codex_alt.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "cancelled"]),
    );
  });

  it.effect("Send now releases a held message when it skips an agent's compaction", () => {
    const story = Story.make({ name: "send-now-held-over-compaction" });
    const t1 = Thread.ref("held-over-compaction");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "follow-up")),
      Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
      Story.runs(t1, ["failed", "queued:held"]),

      Story.when(Thread.send(t1, "/compact", { createdBy: "agent", creationSource: "mcp" })),
      Story.call(Provider.compactThread, { threadId: t1 }),
      Story.succeed(Provider.compactThread),
      Story.emit(Provider.turnRunning(t1)),

      Story.when(Thread.promoteQueued(t1, 0)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.turnStarts(t1, "follow-up"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "interrupted", "completed"]),
    );
  });

  it.effect("Send now releases a held command to run after an agent's turn", () => {
    const story = Story.make({ name: "send-now-held-command" });
    const t1 = Thread.ref("held-command");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "/compact"), Thread.queue(t1, "still held")),
      Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
      Story.when(Thread.stop(t1)),
      Story.runs(t1, ["failed", "queued:held", "queued:held"]),

      Story.when(Thread.send(t1, "agent work", { createdBy: "agent", creationSource: "mcp" })),
      Story.turnStarts(t1, /agent work/),
      Story.when(Thread.promoteQueued(t1, 0)),
      Story.runs(t1, ["failed", "queued", "queued:held", "running"]),
      Story.emit(Provider.turnCompleted(t1)),
      Story.call(Provider.compactThread, { threadId: t1 }),
      Story.succeed(Provider.compactThread),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "queued:held", "completed", "completed"]),
    );
  });

  it.effect.each(["disabled", "limited"] as const)(
    "Send now keeps a %s provider's command held, so other held work still runs",
    (reason) => {
      const story = Story.make({
        name: `send-now-held-${reason}`,
        defaultModel: codexModel,
        providers: {
          codex: { driver: "codex" },
          codex_alt: { driver: "codex", enabled: reason !== "disabled" },
        },
      });
      const { codex, codex_alt: alt } = story.providers;
      const t1 = Thread.ref(`held-${reason}`);
      const earlier = reason === "limited" ? (["failed"] as const) : [];
      return story(
        Story.when(
          Thread.create(t1, { modelSelection: reason === "limited" ? altModel : codexModel }),
        ),
        ...(reason === "limited"
          ? [
              Story.when(Thread.send(t1, "limited")),
              Story.turnStarts(t1, "limited"),
              Story.emit(
                Provider.turnFailed(t1, {
                  message: "Usage limit reached",
                  class: "usage_limit",
                  code: "usage_limit",
                  resetInMs: 60 * 60_000,
                }),
              ),
            ]
          : []),
        Story.when(Thread.send(t1, "active", { modelSelection: codexModel })),
        ...(reason === "limited"
          ? [Story.call(alt.unloadThread, { threadId: t1 }), Story.succeed(alt.unloadThread)]
          : []),
        Story.call(codex.startTurn, { threadId: t1, text: /active/ }),
        Story.succeed(codex.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.when(
          Thread.queue(t1, "agent-issue", {
            createdBy: "agent",
            creationSource: "server",
            modelSelection: codexModel,
          }),
          Thread.queue(t1, "/compact", { modelSelection: altModel }),
        ),
        Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
        Story.runs(t1, [...earlier, "failed", "queued:held", "queued:held"]),

        Story.when(
          Thread.send(t1, "tick", {
            createdBy: "agent",
            creationSource: "server",
            modelSelection: codexModel,
          }),
        ),
        Story.turnStarts(t1, /tick/),
        Story.when(Thread.promoteQueued(t1, 1)),
        Story.rejected(
          "OrchestratorDispatchError",
          reason === "disabled" ? /is disabled for this project/ : /Continue the limited thread/,
        ),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "agent-issue"),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, [...earlier, "failed", "queued:held", "completed", "completed"]),
      );
    },
  );

  it.effect("Send now starts only the held message whose target turn just ended", () => {
    const story = Story.make({ name: "send-now-held-after-target-ended" });
    const t1 = Thread.ref("held-after-target-ended");
    return story(
      Story.runningTurn(t1, "active"),
      Story.when(Thread.queue(t1, "follow-up"), Thread.queue(t1, "still held")),
      Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
      Story.when(Thread.stop(t1)),
      Story.when(Thread.send(t1, "agent work", { createdBy: "agent", creationSource: "mcp" })),
      Story.turnStarts(t1, /agent work/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "queued:held", "queued:held", "completed"]),
      Story.when(Thread.promoteQueued(t1, 0)),
      Story.turnStarts(t1, "follow-up"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "queued:held", "completed", "completed"]),
    );
  });

  it.effect.each(["misses the turn", "is declined", "waits on an ended turn"] as const)(
    "Send now still runs a held message next when its steer %s",
    (outcome) => {
      const story = Story.make({ name: "send-now-held-steer" });
      const t1 = Thread.ref("held-steer");
      return story(
        Story.runningTurn(t1, "active"),
        Story.when(Thread.queue(t1, "follow-up"), Thread.queue(t1, "still held")),
        Story.emit(Provider.turnFailed(t1, { message: "HTTP 502" })),
        Story.when(Thread.stop(t1)),
        Story.runs(t1, ["failed", "queued:held", "queued:held"]),
        Story.when(Thread.send(t1, "agent work", { createdBy: "agent", creationSource: "mcp" })),
        Story.turnStarts(t1, /agent work/),
        ...(outcome === "waits on an ended turn"
          ? [
              Story.emit(Provider.turnCompletedSnapshot(t1)),
              Story.when(Thread.promoteQueued(t1, 0)),
              Story.emit(Provider.turnCompleted(t1)),
            ]
          : [
              Story.when(Thread.promoteQueued(t1, 0)),
              Story.call(Provider.steerTurn, { threadId: t1, text: /follow-up/ }),
              ...(outcome === "is declined"
                ? [
                    Story.fail(Provider.steerTurn, Provider.steerDeclined()),
                    Story.emit(Provider.turnCompleted(t1)),
                  ]
                : [
                    Story.emit(Provider.turnCompleted(t1)),
                    Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),
                  ]),
            ]),
        Story.turnStarts(t1, /follow-up/),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) =>
          assert.deepEqual(
            p.runs.flatMap((run) => (run.status === "queued" ? [run.queueHeld] : [])),
            [true],
          ),
        ),
      );
    },
  );
});
