import { assert, describe, it } from "@effect/vitest";
import { ScheduledTaskId, type ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderRegistry from "../src/provider/ProviderRegistry.ts";
import type { ProviderEventBuilder } from "../testkit/story/ProviderEvents.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import { Quiescence } from "@t3tools/shared/Quiescence";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import {
  PROMPT_STALLED_ERROR_CODE,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  type HandedOffWork,
  ProviderAdapterProtocolError,
} from "@t3tools/provider-core/server/ProviderAdapter";

const askToDelete = (
  t: ThreadId,
  id = "ask",
  question = "Delete these?",
  /** `live` waits inside the turn; `card` is the provider repeating the card it has. */
  sent: "message" | "live" | "card" = "message",
): ProviderEventBuilder => {
  const request = Provider.userInputRequest(t, { id, responseMode: "message" });
  const questions = [{ id: "q", header: "Clean up", question, options: [] }];
  return {
    ...request,
    build: (turn, ctx) =>
      Effect.map(request.build(turn, ctx), (built) => ({
        ...built,
        events: built.events.flatMap((event): typeof built.events => {
          if (event.type === "turn_item.updated" && event.turnItem.type === "user_input_request") {
            const { responseMode, ...item } = event.turnItem;
            return [
              {
                ...event,
                turnItem: {
                  ...item,
                  ...(sent === "message" ? { responseMode } : {}),
                  ...(sent === "card" ? { status: "completed" as const } : {}),
                  questions,
                },
              },
            ];
          }
          if (event.type !== "runtime_request.updated" || sent === "message") return [event];
          return sent === "card"
            ? []
            : [
                {
                  ...event,
                  runtimeRequest: {
                    ...event.runtimeRequest,
                    responseCapability: {
                      type: "live" as const,
                      providerSessionId: turn.providerSessionId,
                    },
                  },
                },
              ];
        }),
      })),
  };
};

const recording = ChatFileAttachment.make({
  type: "file",
  id: ChatAttachmentId.make("voice-note-12345678-1234-1234-1234-123456789abc"),
  name: "recording.wav",
  mimeType: "audio/wav",
  sizeBytes: 1,
});

describe("Spec: Provider Switch & Context Handoff", () => {
  const codexModel = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  };
  const claudeModel = {
    instanceId: ProviderInstanceId.make("claude"),
    model: "claude-sonnet-4-6",
  };

  const story = Story.make({
    name: "provider-switch",
    defaultModel: codexModel,
    providers: {
      codex: { driver: "codex" },
      claude: { driver: "claudeAgent" },
    },
  });
  const { codex, claude } = story.providers;

  const daily = { freshContext: true, scheduledTaskId: ScheduledTaskId.make("task:daily") };

  const scheduledRunAsks = (t: ThreadId) =>
    [
      Story.runningTurn(t, "plan the release"),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "check the branches", daily)),
      Story.turnStarts(t, /check the branches/),
      Story.emit(askToDelete(t)),
      Story.emit(Provider.assistantMessage(t, "REPORT_1")),
      Story.emit(Provider.turnCompleted(t)),
    ] as const;

  it.effect(
    "[#63583] the answer to a scheduled run's question continues the session that asked",
    () => {
      const t = Thread.ref("scheduled-ask");
      return story(
        ...scheduledRunAsks(t),
        Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
        Story.turnStarts(t, /Delete these\?\nYes$/),
        Story.projection(t, ({ runs }) => {
          assert.equal(runs[2]?.providerThreadId, runs[1]?.providerThreadId);
        }),
      );
    },
  );

  it.effect("[#63583] the answer to a scheduled run's question does not quote a later run", () => {
    const t = Thread.ref("scheduled-ask-rerun");
    return story(
      ...scheduledRunAsks(t),
      Story.when(Thread.send(t, "check the branches", daily)),
      Story.turnStarts(t, /check the branches/),
      Story.emit(Provider.assistantMessage(t, "REPORT_2")),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
      Story.turnStarts(t, /^(?![\s\S]*REPORT_2)[\s\S]*Delete these\?\nYes$/),
    );
  });

  it.effect(
    "[#63583] an answer given during a conversation turn waits for the session that asked",
    () => {
      const t = Thread.ref("scheduled-ask-busy");
      return story(
        ...scheduledRunAsks(t),
        Story.when(Thread.send(t, "keep planning")),
        Story.turnStarts(t, /keep planning$/),
        Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, /Delete these\?\nYes$/),
        Story.emit(Provider.assistantMessage(t, "Deleted A. Delete B too?")),
        Story.emit(Provider.turnCompleted(t)),
        // The conversation never saw the session's reply, so a bare "yes" needs it quoted.
        Story.when(Thread.send(t, "yes")),
        Story.turnStarts(t, /Deleted A\. Delete B too\?[\s\S]*User message:\nyes$/),
        Story.projection(t, ({ runs }) => {
          assert.equal(runs[3]?.providerThreadId, runs[1]?.providerThreadId);
          assert.equal(runs[4]?.providerThreadId, runs[0]?.providerThreadId);
        }),
      );
    },
  );

  it.effect("[#65699] Send now on an answer never puts it into a turn of another session", () => {
    const t = Thread.ref("scheduled-ask-send-now");
    return story(
      ...scheduledRunAsks(t),
      Story.when(Thread.send(t, "keep planning")),
      Story.turnStarts(t, /keep planning$/),
      Story.when(Thread.queue(t, "and the docs")),
      Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
      Story.when(Thread.promoteQueued(t, 1)),
      Story.when(Thread.promoteQueued(t, 0)),
      Story.rejected("OrchestratorDispatchError", /answer/),
      Story.runs(t, ["completed", "completed", "running", "queued", "queued"]),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, /Delete these\?\nYes$/),
      Story.projection(t, ({ runs }) => {
        assert.equal(runs[4]?.providerThreadId, runs[1]?.providerThreadId);
      }),
    );
  });

  it.effect("a sleeping conversation turn does not take the answer to a job's question", () => {
    const t = Thread.ref("scheduled-ask-sleeper");
    return story(
      ...scheduledRunAsks(t),
      Story.when(Thread.send(t, "keep planning")),
      Story.turnStarts(t, /keep planning$/),
      Story.emit(Provider.sleep(t, "running")),
      Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, /Delete these\?\nYes$/),
      Story.projection(t, ({ runs }) => {
        assert.equal(runs[3]?.providerThreadId, runs[1]?.providerThreadId);
      }),
    );
  });

  it.effect("Send now joins an answer to the turn of the session that asked", () => {
    const t = Thread.ref("scheduled-ask-send-now-own");
    return story(
      Story.runningTurn(t, "plan the release"),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "check the branches", daily)),
      Story.turnStarts(t, /check the branches/),
      Story.emit(askToDelete(t)),
      Story.emit(askToDelete(t, "ask-tags", "Delete the tags?")),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "keep planning")),
      Story.turnStarts(t, /keep planning$/),
      Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
      Story.when(Thread.respond(t, "ask-tags", { answers: { q: "No" } })),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, /Delete these\?\nYes$/),
      Story.when(Thread.promoteQueued(t, 0)),
      Story.call(Provider.steerTurn, { threadId: t, text: /Delete the tags\?\nNo$/ }),
      Story.succeed(Provider.steerTurn),
      // Never read, it comes back as its own turn and still belongs to the session that asked.
      Story.emit(Provider.steerUpdated(t, { status: "pending" })),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, /Delete the tags\?\nNo$/),
      Story.projection(t, ({ runs }) => {
        assert.equal(runs.at(-1)?.providerThreadId, runs[1]?.providerThreadId);
      }),
    );
  });

  it.effect("[#63583] resuming a stopped answer turn stays on the session that asked", () => {
    const t = Thread.ref("scheduled-ask-resume");
    return story(
      ...scheduledRunAsks(t),
      Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
      Story.turnStarts(t, /Delete these\?\nYes$/),
      Story.emit(Provider.turnInterrupted(t, { promptDropped: true })),
      Story.when(Thread.continue(t)),
      Story.turnStarts(t, /Delete these\?\nYes$/),
      Story.projection(t, ({ runs }) => {
        assert.equal(runs[3]?.providerThreadId, runs[1]?.providerThreadId);
      }),
    );
  });

  it.effect("[#65699] Send now on a queued answer keeps it for the session that asked", () => {
    const t = Thread.ref("scheduled-ask-promote");
    return story(
      ...scheduledRunAsks(t),
      Story.when(Thread.send(t, "keep planning")),
      Story.turnStarts(t, /keep planning$/),
      Story.when(Thread.queue(t, "then summarize")),
      Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
      // A turn on another session can't take the answer, so Send now only moves it to the front.
      Story.when(Thread.promoteQueued(t, 1)),
      Story.when(Thread.promoteQueued(t)),
      Story.rejected("OrchestratorDispatchError", /An answer to a scheduled task's question/),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, /Delete these\?\nYes$/),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, "then summarize"),
      Story.projection(t, ({ runs, messages }) => {
        const sessionOf = (prompt: RegExp) =>
          runs.find((run) =>
            prompt.test(messages.find((message) => message.id === run.userMessageId)?.text ?? ""),
          )?.providerThreadId;
        assert.equal(sessionOf(/Delete these\?/), runs[1]?.providerThreadId);
        assert.equal(sessionOf(/^then summarize$/), runs[0]?.providerThreadId);
      }),
    );
  });

  it.effect.each([false, true])(
    "[#65699] Send now after the turn has ended keeps an answer for its session (restarted: %s)",
    (restarted) => {
      const t = Thread.ref("scheduled-ask-no-turn");
      return story(
        ...scheduledRunAsks(t),
        Story.when(Thread.send(t, "keep planning")),
        Story.turnStarts(t, /keep planning$/),
        Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
        Story.when(Thread.stop(t)),
        Story.call(Provider.interruptTurn, { threadId: t }),
        Story.succeed(Provider.interruptTurn),
        Story.emit(Provider.turnInterrupted(t)),
        Story.runs(t, ["completed", "completed", "interrupted", "queued:held"]),
        ...(restarted ? [Story.reconcile("startup", { abortInFlightCalls: true })] : []),
        // A client that has not heard of the end yet still names the ended turn.
        Story.when(Thread.promoteQueued(t, 0, { shownRun: 2 })),
        Story.rejected("OrchestratorDispatchError", /./),
        Story.runs(t, ["completed", "completed", "interrupted", "queued:held"]),
        Story.when(Thread.resumeQueue(t)),
        Story.turnStarts(t, /Delete these\?\nYes$/),
        Story.projection(t, ({ runs }) => {
          assert.equal(runs[3]?.providerThreadId, runs[1]?.providerThreadId);
        }),
      );
    },
  );

  it.effect("keeps the scheduled question through a refused reply until acceptance", () => {
    const t = Thread.ref("scheduled-question");
    return story(
      Story.runningTurn(t, "Check the draft"),
      Story.emit(Provider.assistantMessage(t, "Should I publish the draft?")),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(
        Thread.send(t, "Check the build", {
          freshContext: true,
          scheduledTaskId: ScheduledTaskId.make("task:build"),
        }),
      ),
      Story.turnStarts(t, /Check the build/),
      Story.emit(Provider.assistantMessage(t, "Should I retry the build?")),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "yes")),
      Story.call(codex.startTurn, {
        threadId: t,
        text: /Should I retry the build\?[\s\S]*User message:\nyes$/,
      }),
      Story.fail(
        codex.startTurn,
        Provider.startError("rate limit exceeded", { refusedBeforePrompt: true }),
      ),
      Story.runs(t, ["completed", "completed", "failed"]),
      Story.when(Thread.send(t, "yes")),
      Story.turnStarts(t, /Should I retry the build\?[\s\S]*yes$/),
      // Delivery is the first write of a retry handoff, so it must carry the body.
      Story.projection(t, ({ contextHandoffs }) => {
        assert.equal(contextHandoffs.at(-1)?.delivery?.status, "inline");
        assert.isNotEmpty(contextHandoffs.at(-1)?.history?.messages ?? []);
      }),
      Story.emit(Provider.assistantMessage(t, "Which action do you mean?")),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "Retry the build")),
      Story.turnStarts(t, "Retry the build"),
      Story.emit(Provider.turnCompleted(t)),
      Story.projection(t, ({ runs }) => {
        assert.notEqual(runs[0]?.providerThreadId, runs[1]?.providerThreadId);
        assert.equal(runs[0]?.providerThreadId, runs[2]?.providerThreadId);
        assert.equal(runs[0]?.providerThreadId, runs[3]?.providerThreadId);
        assert.equal(runs[0]?.providerThreadId, runs[4]?.providerThreadId);
      }),
    );
  });

  it.effect("hands conversation context to the new provider and back again across switches", () => {
    const t1 = Thread.ref("round-trip-switch");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(
        Thread.record(t1, "CONSUMED_NOTE", "next"),
        Thread.record(t1, "PASSIVE_NOTE", "never"),
      ),
      Story.when(Thread.send(t1, "investigate memory leak")),
      Story.turnStarts(t1, /CONSUMED_NOTE[\s\S]*investigate memory leak$/),
      Story.emit(Provider.assistantMessage(t1, "Found leak in cache.ts")),
      Story.emit(Provider.turnCompleted(t1)),

      // Switch Codex -> Claude: old Codex thread unloads, Claude receives the Codex handoff context.
      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "patch cache.ts")),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(
        t1,
        /^(?![\s\S]*(?:CONSUMED_NOTE|PASSIVE_NOTE))[\s\S]*Found leak in cache\.ts[\s\S]*patch cache\.ts/,
        {
          provider: claude,
          model: "claude-sonnet-4-6",
        },
      ),
      Story.emit(Provider.assistantMessage(t1, "Patched cache.ts cleanly")),
      Story.emit(Provider.turnCompleted(t1)),

      // Switch Claude -> Codex: Claude unloads, Codex receives Claude's summary.
      Story.when(Thread.switchProvider(t1, codexModel)),
      Story.when(Thread.send(t1, "verify patch")),
      Story.call(claude.unloadThread, { threadId: t1 }),
      Story.succeed(claude.unloadThread),
      Story.turnStarts(t1, /Patched cache\.ts cleanly[\s\S]*verify patch/, {
        provider: codex,
        model: "gpt-5.4",
      }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "completed"]),
    );
  });

  it.effect("[#65727] Stop settles old-provider work while a new-provider turn waits", () => {
    const thread = Thread.ref("stop-during-provider-handoff");
    return story(
      Story.runningTurn(thread, "start background work"),
      Story.emit(Provider.commandItem(thread, { id: "cmd:background", command: "vp run dev" })),
      Story.emit(Provider.turnCompleted(thread, { childTurnsContinue: true })),

      Story.when(Thread.stop(thread)),
      Story.call(Provider.interruptTurn, { threadId: thread }),

      Story.when(
        Thread.send(thread, "continue on the new provider", { modelSelection: claudeModel }),
      ),
      Story.projection(thread, ({ runs }) => {
        assert.equal(runs.at(-1)?.status, "starting");
        assert.notEqual(runs[0]?.providerThreadId, runs.at(-1)?.providerThreadId);
      }),

      Story.succeed(Provider.interruptTurn),
      Story.projection(thread, ({ turnItems }) => {
        assert.equal(turnItems.find((item) => item.id === "cmd:background")?.status, "interrupted");
      }),

      Story.call(codex.unloadThread, { threadId: thread }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(thread, /continue on the new provider/, {
        provider: claude,
        model: "claude-sonnet-4-6",
      }),
      Story.emit(Provider.turnCompleted(thread)),
      Story.runs(thread, ["completed", "completed"]),
    );
  });

  it.effect(
    "[#65727] Stop reaches roster-only work on the previous provider after a handoff",
    () => {
      let claudeBusy = true;
      const handoff = Story.make({
        name: "stop-roster-during-handoff",
        defaultModel: claudeModel,
        providers: {
          claude: {
            driver: "claudeAgent",
            capabilities: {
              sessions: {
                supportsRuntimeModeSwitchInSession: false,
                supportsMultipleProviderThreadsPerSession: false,
              },
            },
            hasPendingBackgroundWork: Effect.sync(() => claudeBusy),
          },
          codex: { driver: "codex" },
        },
      });
      const thread = Thread.ref("stop-roster-during-handoff");
      return handoff(
        Story.runningTurn(thread, "start background work"),
        Story.emit(
          Provider.backgroundTasks(thread, [{ taskId: "nested-child", kind: "subagent" }]),
        ),
        Story.when(
          Thread.queue(thread, "continue on another provider", { modelSelection: codexModel }),
        ),
        Story.emit(Provider.turnCompleted(thread, { childTurnsContinue: true })),
        Story.turnStarts(thread, /continue on another provider/, {
          provider: handoff.providers.codex,
        }),
        Story.when(Thread.stop(thread)),
        Story.turnInterrupts(thread, { provider: handoff.providers.codex }),
        Story.call(handoff.providers.claude.interruptTurn, {
          threadId: thread,
        }),
        Story.projection(thread, () => {
          claudeBusy = false;
        }),
        Story.succeed(handoff.providers.claude.interruptTurn),
        Story.shell(thread, (shell) => assert.deepEqual(shell.pendingBackgroundTasks, [])),
      );
    },
  );

  it.effect(
    "[#64439] the handoff ends its sources with the model used right before the switch",
    () => {
      const t = Thread.ref("model-return-switch");
      const miniModel = { ...codexModel, model: "gpt-5.4-mini" };
      return story(
        Story.runningTurn(t, "first"),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.switchProvider(t, miniModel)),
        Story.when(Thread.send(t, "second")),
        Story.turnStarts(t, /second/),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.switchProvider(t, codexModel)),
        Story.when(Thread.send(t, "third")),
        Story.turnStarts(t, /third/),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.switchProvider(t, claudeModel)),
        Story.when(Thread.send(t, "fourth")),
        Story.call(codex.unloadThread, { threadId: t }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t, /fourth/, { provider: claude, model: "claude-sonnet-4-6" }),
        Story.emit(Provider.turnCompleted(t)),
        Story.projection(t, ({ runs, turnItems }) => {
          assert.deepEqual(
            runs.map((run) => run.modelSelection.model),
            ["gpt-5.4", "gpt-5.4-mini", "gpt-5.4", "claude-sonnet-4-6"],
          );
          const handoff = turnItems.find((item) => item.type === "handoff");
          assert(handoff?.type === "handoff");
          assert.equal(handoff.fromModelSelections?.at(-1)?.model, "gpt-5.4");
        }),
      );
    },
  );

  it.effect("reads only the newest tool items of a long history for the new provider", () => {
    const t1 = Thread.ref("long-history-switch");
    const command = (index: number) =>
      Provider.commandItem(t1, {
        id: `command-${index}`,
        command: `step ${index}`,
        status: "completed",
      });
    return story(
      Story.runningTurn(t1, "run every step"),
      ...Array.from({ length: 300 }, (_, index) => Story.emit(command(index))),
      Story.emit(Provider.assistantMessage(t1, "All steps passed")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "summarize")),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(t1, /run every step[\s\S]*step 299\n[\s\S]*All steps passed/, {
        provider: claude,
        model: "claude-sonnet-4-6",
      }),
      Story.projection(t1, ({ contextHandoffs, runs }) => {
        const history = contextHandoffs.at(-1)?.history;
        assert.isDefined(history);
        // Every item is still accounted for; the unread ones are covered by their run, not by ID.
        assert.equal(history.messages.length + history.omittedItems, 302);
        assert.equal(history.omittedItems - (history.omittedItemIds?.length ?? 0), 300 - 256);
        assert.deepEqual(
          history.omittedRuns?.map((run) => run.runId),
          [runs[0]!.id],
        );
      }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect(
    "a retry carries messages added to a run after its restart handoff left items out",
    () => {
      const t1 = Thread.ref("restart-then-retry");
      return story(
        Story.runningTurn(t1, "run every step"),
        ...Array.from({ length: 300 }, (_, index) =>
          Story.emit(
            Provider.commandItem(t1, {
              id: `restart-command-${index}`,
              command: `step ${index}`,
              status: "completed",
            }),
          ),
        ),
        // The restart keeps the run, so its handoff and the later steer share one run ID.
        Story.when(Thread.restart(t1, "continue on Claude", { modelSelection: claudeModel })),
        Story.turnInterrupts(t1),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /run every step[\s\S]*continue on Claude/, { provider: claude }),
        Story.when(Thread.restart(t1, "SKIP_THE_LINTER", { modelSelection: claudeModel })),
        Story.turnInterrupts(t1, { provider: claude }),
        Story.call(claude.startTurn, { threadId: t1, text: /SKIP_THE_LINTER/ }),
        Story.fail(
          claude.startTurn,
          Provider.startError("rate limit exceeded", { refusedBeforePrompt: true }),
        ),
        Story.runs(t1, ["failed"]),
        Story.when(Thread.send(t1, "go on")),
        Story.turnStarts(t1, /SKIP_THE_LINTER[\s\S]*go on/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  it.effect(
    "a queued message steered onto another provider hands over every run in context",
    () => {
      const t1 = Thread.ref("promote-across-providers");
      return story(
        Story.when(Thread.create(t1)),
        // The handoff picks its runs from the fresh session on, so a run left unread is lost.
        ...["first", "second", "third"].flatMap((name, index) => [
          Story.when(Thread.send(t1, `${name} request`, index === 0 ? { freshContext: true } : {})),
          Story.turnStarts(t1, new RegExp(`${name} request`)),
          Story.emit(Provider.assistantMessage(t1, `${name} reply`)),
          Story.emit(Provider.turnCompleted(t1)),
        ]),
        Story.when(Thread.send(t1, "active request")),
        Story.turnStarts(t1, /active request/),
        Story.when(Thread.queue(t1, "continue on Claude", { modelSelection: claudeModel })),
        Story.when(Thread.promoteQueued(t1)),
        Story.turnInterrupts(t1),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(
          t1,
          /first reply[\s\S]*second reply[\s\S]*third reply[\s\S]*continue on Claude/,
          { provider: claude },
        ),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  const recording = ChatFileAttachment.make({
    type: "file",
    id: ChatAttachmentId.make("voice-note-12345678-1234-1234-1234-123456789abc"),
    name: "recording.wav",
    mimeType: "audio/wav",
    sizeBytes: 1,
  });

  it.effect("continues a stalled turn elsewhere once, with its queue and background task", () => {
    const t1 = Thread.ref("stall-fallback");
    const child = Thread.ref("stall-fallback-child");
    const stalled = {
      message: "No answer.",
      class: "transport_error",
      code: PROMPT_STALLED_ERROR_CODE,
    } as const;
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "write the report")),
      Story.turnStarts(t1, "write the report", { provider: codex }),
      Story.when(Thread.delegate(t1, "gather data", { as: child })),
      Story.turnStarts(child, /gather data/),
      Story.when(Thread.queue(t1, "one")),
      Story.when(Thread.queue(t1, "two")),
      Story.emit(Provider.turnFailed(t1, stalled)),
      Story.runs(t1, ["failed", "queued:held", "queued:held"]),

      Story.when(Thread.continue(t1, { modelSelection: claudeModel })),
      Story.when(Thread.continue(t1, { modelSelection: claudeModel })),
      Story.rejected("OrchestratorDispatchError", /no longer be resumed/),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(t1, /write the report/, { provider: claude }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /one$/, { provider: claude }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /two$/, { provider: claude }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "completed", "completed", "completed"]),
      Story.runs(child, ["running"]),
    );
  });

  // regression: pingdotgg/t3code#64194 the message sent after the restart ran without any history
  it.effect(
    "hands the history over once when a restart cuts off the prompt that carries it",
    () => {
      const t1 = Thread.ref("switch-cut-by-restart");
      const restarting = Story.make({
        name: "switch-cut-by-restart",
        defaultModel: codexModel,
        continueThreadsAfterServerUpdate: true,
        providers: {
          codex: { driver: "codex" },
          claude: { driver: "claudeAgent", scriptOpenSession: true },
        },
      });
      const { codex: from, claude: to } = restarting.providers;
      const rule = "the archive stays read-only";
      const once = (prompt: string) =>
        new RegExp(`^(?:(?!${rule})[^])*${rule}(?:(?!${rule})[^])*${prompt}$`, "u");
      return restarting(
        Story.runningTurn(t1, rule),
        Story.emit(Provider.turnCompleted(t1)),
        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "carry on")),
        Story.call(from.unloadThread, { threadId: t1 }),
        Story.succeed(from.unloadThread),
        Story.call(to.openSession, { threadId: t1 }),
        Story.advance("1 second"),
        Story.reconcile("startup", { abortInFlightCalls: true }),

        // The cut message waits in the queue, and a new one goes first.
        Story.when(Thread.send(t1, "first this")),
        Story.call(to.openSession, { threadId: t1 }),
        Story.succeed(to.openSession),
        Story.turnStarts(t1, once("first this"), { provider: to }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.when(Thread.resumeQueue(t1)),
        Story.turnStarts(t1, /^carry on$/u, { provider: to }),
      );
    },
  );

  it.effect("tells the next provider which steps finished and which have no clear result", () => {
    const t1 = Thread.ref("stall-unfinished-step");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "send the invoices")),
      Story.turnStarts(t1, "send the invoices", { provider: codex }),
      Story.emit(
        Provider.commandItem(t1, { id: "done", command: "send-invoice 1", status: "completed" }),
      ),
      Story.emit(
        Provider.commandItem(t1, { id: "open", command: "send-invoice 2", status: "running" }),
      ),
      Story.emit(
        Provider.turnFailed(t1, {
          message: "No answer.",
          class: "transport_error",
          code: PROMPT_STALLED_ERROR_CODE,
        }),
      ),
      Story.when(Thread.continue(t1, { modelSelection: claudeModel })),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.call(claude.startTurn, {
        threadId: t1,
        text: /command_execution, completed\][^]*send-invoice 1[^]*without a recorded result: send-invoice 2[^]*Check before you repeat it/,
      }),
      Story.succeed(claude.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("holds an unread message behind a stalled turn, then sends it once elsewhere", () => {
    const t1 = Thread.ref("stall-unread-message");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "first")),
      Story.turnStarts(t1, "first", { provider: codex }),
      Story.when(Thread.steer(t1, "and this")),
      Story.call(codex.steerTurn, { threadId: t1 }),
      Story.succeed(codex.steerTurn),
      Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
      Story.emit(
        Provider.turnFailed(t1, {
          message: "No answer.",
          class: "transport_error",
          code: PROMPT_STALLED_ERROR_CODE,
        }),
      ),
      Story.runs(t1, ["failed", "queued:held"]),
      Story.when(Thread.continue(t1, { modelSelection: claudeModel })),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(t1, /first/, { provider: claude }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /and this$/, { provider: claude }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "completed", "completed"]),
    );
  });

  it.effect("refuses to continue a stalled turn elsewhere once a newer turn has started", () => {
    const t1 = Thread.ref("stall-recovered");
    return story(
      Story.runningTurn(t1, "first"),
      Story.emit(
        Provider.turnFailed(t1, {
          message: "No answer.",
          class: "transport_error",
          code: PROMPT_STALLED_ERROR_CODE,
        }),
      ),
      Story.when(Thread.send(t1, "again")),
      Story.turnStarts(t1, /again$/),
      Story.when(Thread.continue(t1, { modelSelection: claudeModel })),
      Story.rejected("OrchestratorDispatchError", /no longer be resumed/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "completed"]),
    );
  });

  it.effect("carries an unanswered voice note to the new provider after a usage limit", () => {
    const t1 = Thread.ref("limited-voice-note");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "", { attachments: [recording] })),
      Story.turnStarts(t1, "", { provider: codex }),
      Story.emit(
        Provider.turnFailed(t1, { message: "429 Too Many Requests", class: "usage_limit" }),
      ),
      Story.runs(t1, ["failed"]),

      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "continue")),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),
      Story.call(claude.startTurn, {
        threadId: t1,
        text: /continue$/,
        attachments: ["recording.wav"],
      }),
      Story.succeed(claude.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      // The provider drops the switched prompt, so the retry still owes the recording.
      Story.emit(Provider.turnInterrupted(t1, { promptDropped: true })),

      Story.when(Thread.send(t1, "retry")),
      Story.call(claude.startTurn, {
        threadId: t1,
        text: /retry$/,
        attachments: ["recording.wav"],
      }),
      Story.succeed(claude.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),

      // Once accepted, an unrelated question no longer carries it.
      Story.when(Thread.send(t1, "unrelated question")),
      Story.call(claude.startTurn, { threadId: t1, text: /unrelated question$/, attachments: [] }),
      Story.succeed(claude.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "interrupted", "completed", "completed"]),
    );
  });

  it.effect("a merge-back with a switch does not resend a voice note a provider answered", () => {
    const parent = Thread.ref("merge-voice-parent");
    const child = Thread.ref("merge-voice-child");
    return story(
      Story.when(Thread.create(parent)),
      Story.when(Thread.send(parent, "", { attachments: [recording] })),
      Story.turnStarts(parent, "", { provider: codex }),
      Story.emit(
        Provider.turnFailed(parent, { message: "429 Too Many Requests", class: "usage_limit" }),
      ),

      Story.when(Thread.switchProvider(parent, claudeModel)),
      Story.when(Thread.send(parent, "continue")),
      Story.call(codex.unloadThread, { threadId: parent }),
      Story.succeed(codex.unloadThread),
      Story.call(claude.startTurn, { threadId: parent, attachments: ["recording.wav"] }),
      Story.succeed(claude.startTurn),
      Story.emit(Provider.turnRunning(parent)),
      Story.emit(Provider.turnCompleted(parent)),

      Story.when(Thread.fork(parent, child, { title: "Spike" })),
      Story.when(Thread.send(child, "explore")),
      Story.call(claude.forkThread, { threadId: child }),
      Story.succeed(claude.forkThread),
      Story.turnStarts(child, "explore", { provider: claude }),
      Story.emit(Provider.assistantMessage(child, "FORK_FINDINGS")),
      Story.emit(Provider.turnCompleted(child)),

      Story.when(Thread.switchProvider(parent, codexModel)),
      Story.when(Thread.send(parent, "text only")),
      Story.call(claude.unloadThread, { threadId: parent }),
      Story.succeed(claude.unloadThread),
      Story.call(codex.startTurn, { threadId: parent, attachments: [] }),
      Story.succeed(codex.startTurn),
      Story.emit(Provider.turnRunning(parent)),
      Story.emit(
        Provider.turnFailed(parent, { message: "429 Too Many Requests", class: "usage_limit" }),
      ),

      Story.when(Thread.mergeBack(child, parent)),
      Story.when(Thread.switchProvider(parent, claudeModel)),
      Story.when(Thread.send(parent, "apply the fork findings")),
      Story.call(codex.unloadThread, { threadId: parent }),
      Story.succeed(codex.unloadThread),
      Story.call(claude.startTurn, {
        threadId: parent,
        text: /FORK_FINDINGS[\s\S]*apply the fork findings$/,
        attachments: [],
      }),
      Story.succeed(claude.startTurn),
      Story.emit(Provider.turnRunning(parent)),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  it.effect(
    "finishes earlier queued turns on the current provider before handing context to a switched queued turn",
    () => {
      const t1 = Thread.ref("queued-before-switch");
      return story(
        Story.runningTurn(t1, "codex turn 1"),
        Story.when(Thread.queue(t1, "codex turn 2")),
        Story.when(Thread.queue(t1, "claude turn 3", { modelSelection: claudeModel })),
        Story.runs(t1, ["running", "queued", "queued"]),

        // Turn 1 completes -> turn 2 still runs on Codex first.
        Story.emit(Provider.assistantMessage(t1, "codex answer 1")),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "codex turn 2", { provider: codex }),
        Story.emit(Provider.assistantMessage(t1, "codex answer 2")),
        Story.emit(Provider.turnCompleted(t1)),

        // Only after Codex finishes both turns does Codex unload and hand full context to Claude.
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /codex answer 2[\s\S]*claude turn 3/, {
          provider: claude,
          model: "claude-sonnet-4-6",
        }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed", "completed"]),
      );
    },
  );

  it.effect(
    "changes the runtime mode during a run when only another provider's idle session detaches",
    () => {
      let claudeBusy = true;
      const fixedModeClaude = Story.make({
        name: "provider-switch-fixed-mode-claude",
        defaultModel: claudeModel,
        providers: {
          claude: {
            driver: "claudeAgent",
            capabilities: {
              sessions: {
                supportsRuntimeModeSwitchInSession: false,
                supportsMultipleProviderThreadsPerSession: false,
              },
            },
            hasPendingBackgroundWork: Effect.sync(() => claudeBusy),
          },
          codex: { driver: "codex" },
        },
      });
      const t1 = Thread.ref("runtime-mode-other-session");
      return fixedModeClaude(
        Story.runningTurn(t1, "claude turn 1"),
        Story.when(Thread.queue(t1, "codex turn 2", { modelSelection: codexModel })),
        // Claude's background work keeps its session bound while the queued handoff runs Codex.
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, /codex turn 2/, { provider: fixedModeClaude.providers.codex }),
        Story.projection(t1, () => {
          claudeBusy = false;
        }),
        Story.when(Thread.setRuntimeMode(t1, "approval-required")),
        Story.projection(t1, (p) => assert.equal(p.thread.runtimeMode, "approval-required")),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed"]),
      );
    },
  );

  it.effect(
    "starts a clean context boundary on freshContext and never leaks earlier runs to a later provider",
    () => {
      const t1 = Thread.ref("fresh-context-boundary");
      return story(
        Story.runningTurn(t1, "secret earlier turn"),
        Story.emit(Provider.assistantMessage(t1, "TOP_SECRET_EARLIER_CONTEXT")),
        Story.emit(Provider.turnCompleted(t1)),

        // Fresh context starts a clean boundary on Codex.
        Story.when(Thread.send(t1, "clean slate task", { freshContext: true })),
        Story.turnStarts(t1, "clean slate task", { provider: codex }),
        Story.emit(Provider.assistantMessage(t1, "Fresh answer only")),
        Story.emit(Provider.turnCompleted(t1)),

        // Switching to Claude after freshContext unloads both Codex threads and hands only post-boundary context.
        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "continue after fresh")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /Fresh answer only[\s\S]*continue after fresh/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          const handoff = p.contextHandoffs.at(-1);
          assert.isDefined(handoff);
          assert.notInclude(handoff.summaryText, "TOP_SECRET_EARLIER_CONTEXT");
          // Delivery events leave the body out; the stored record keeps it.
          assert.equal(handoff.delivery?.status, "inline");
          assert.include(handoff.summaryText, "Fresh answer only");
          assert.isNotEmpty(handoff.history?.messages ?? []);
          assert.isUndefined(handoff.bodyOmitted);
        }),
        Story.events(t1, (events) => {
          const written = events.flatMap((event) =>
            event.type === "context-handoff.updated" ? [event.payload] : [],
          );
          assert.deepEqual(
            written.map(({ delivery, history }) => [delivery?.status, history !== undefined]),
            [
              [undefined, true],
              ["pending", false],
              ["inline", false],
            ],
          );
        }),
      );
    },
  );

  it.effect(
    "applies a same-provider model change on the next turn without unloading the thread",
    () => {
      const t1 = Thread.ref("same-provider-model-change");
      const nextCodexModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4-mini",
      };
      return story(
        Story.runningTurn(t1, "first"),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.setModel(t1, nextCodexModel)),
        Story.when(Thread.send(t1, "second on mini")),
        Story.turnStarts(t1, "second on mini", { provider: codex, model: "gpt-5.4-mini" }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed"]),
      );
    },
  );

  it.effect(
    "[#62929] the first message after a fresh scheduled run on a new provider gets the conversation",
    () => {
      const t = Thread.ref("scheduled-reply");
      return story(
        Story.runningTurn(t, "plan the release"),
        Story.emit(Provider.assistantMessage(t, "CODEX_PLAN")),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.switchProvider(t, claudeModel)),
        Story.when(
          Thread.send(t, "daily check", {
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("task:daily"),
          }),
        ),
        Story.call(codex.unloadThread, { threadId: t }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t, /daily check/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "first reply")),
        Story.turnStarts(t, /CODEX_PLAN[\s\S]*first reply/, { provider: claude }),
      );
    },
  );

  it.effect(
    "[#62929] a message queued behind a fresh scheduled run on a new provider gets the conversation",
    () => {
      const t = Thread.ref("queued-reply");
      return story(
        Story.runningTurn(t, "plan the release"),
        Story.emit(Provider.assistantMessage(t, "CODEX_PLAN")),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.switchProvider(t, claudeModel)),
        Story.when(
          Thread.send(t, "daily check", {
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("task:daily"),
          }),
        ),
        Story.call(codex.unloadThread, { threadId: t }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t, /daily check/, { provider: claude }),
        Story.when(Thread.queue(t, "queued reply")),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, /CODEX_PLAN[\s\S]*queued reply/, { provider: claude }),
      );
    },
  );

  it.effect(
    "[#62929] queued messages that name their model do not follow a scheduled run queued ahead of them",
    () => {
      const t = Thread.ref("queued-behind-queued-schedule");
      return story(
        Story.runningTurn(t, "plan the release"),
        Story.when(
          Thread.queue(t, "daily check", {
            modelSelection: claudeModel,
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("task:daily"),
          }),
        ),
        Story.when(Thread.queue(t, "queued reply", { modelSelection: claudeModel })),
        Story.when(Thread.queue(t, "second reply", { modelSelection: claudeModel })),
        Story.emit(Provider.assistantMessage(t, "CODEX_PLAN")),
        Story.emit(Provider.turnCompleted(t)),
        Story.call(codex.unloadThread, { threadId: t }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t, /daily check/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, /CODEX_PLAN[\s\S]*queued reply/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, "second reply", { provider: claude }),
        Story.projection(t, (p) => {
          const runs = p.runs.toSorted((a, b) => a.ordinal - b.ordinal);
          assert.notEqual(runs[2]?.providerThreadId, runs[1]?.providerThreadId);
          assert.equal(runs[3]?.providerThreadId, runs[2]?.providerThreadId);
        }),
      );
    },
  );
});

describe("Spec: A Busy Provider Hands The Thread Over", () => {
  const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  /** Claude with background work, which keeps its session up. */
  const busyClaude = (
    handOffThread: () => Effect.Effect<HandedOffWork, ProviderAdapterProtocolError>,
  ) =>
    Story.make({
      name: "busy-claude",
      defaultModel: {
        instanceId: ProviderInstanceId.make("claude"),
        model: "claude-sonnet-4-6",
      },
      providers: {
        claude: {
          driver: "claudeAgent",
          capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
          hasPendingBackgroundWork: Effect.succeed(true),
          handOffThread,
        },
        codex: { driver: "codex" },
      },
    });
  const items = (p: OrchestrationV2ThreadProjection) =>
    p.turnItems.flatMap((item) =>
      item.type === "system_notice"
        ? [item.message]
        : item.type === "error"
          ? [item.failure.message]
          : [],
    );

  it.effect.each(["queued", "direct"] as const)(
    "a %s switch says what it stopped; a scheduled fresh session leaves Claude alone",
    (path) => {
      let handOffs = 0;
      const story = busyClaude(() =>
        Effect.sync(() => ({
          stopped: ++handOffs === 1 ? ["Read the logs"] : [],
          running: [],
        })),
      );
      const { codex } = story.providers;
      const t1 = Thread.ref(`busy-claude-${path}`);
      const daily = {
        modelSelection: codexModel,
        freshContext: true,
        scheduledTaskId: ScheduledTaskId.make("task:daily"),
      };
      const next = { modelSelection: codexModel };
      const send = (text: string, options: typeof next) =>
        path === "queued"
          ? [
              Story.when(Thread.queue(t1, text, options)),
              Story.emit(Provider.turnCompleted(t1)),
              Story.turnStarts(t1, new RegExp(`${text}$`), { provider: codex }),
            ]
          : [
              Story.emit(Provider.turnCompleted(t1)),
              Story.when(Thread.send(t1, text, options)),
              Story.turnStarts(t1, new RegExp(`${text}$`), { provider: codex }),
            ];
      return story(
        Story.runningTurn(t1, "start a long command"),
        ...send("daily job", daily),
        Story.projection(t1, () => assert.equal(handOffs, 0)),
        ...send("take over", next),
        Story.projection(t1, (p) => {
          assert.equal(handOffs, 1);
          assert.deepEqual(items(p), [
            "Stopped: Read the logs. This thread moved from Claude to Codex.",
          ]);
        }),
        Story.emit(Provider.turnCompleted(t1)),
      );
    },
  );

  it.effect("the new provider stays away from an old one that can still use tools", () => {
    let attempts = 0;
    const story = busyClaude(() =>
      Effect.suspend(() =>
        ++attempts === 1
          ? Effect.fail(
              new ProviderAdapterProtocolError({
                driver: ProviderDriverKind.make("claudeAgent"),
                detail: "Claude is still running",
              }),
            )
          : Effect.succeed({ stopped: [], running: [] }),
      ),
    );
    const t1 = Thread.ref("busy-claude-stays");
    const next = { modelSelection: codexModel };
    return story(
      Story.runningTurn(t1, "start a long command"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "take over", next)),
      Story.runs(t1, ["completed", "failed"]),
      Story.projection(t1, (p) => assert.match(items(p).join(), /Claude is still running/)),
      Story.when(Thread.send(t1, "try again", next)),
      Story.turnStarts(t1, /try again$/, { provider: story.providers.codex }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });
});

describe("Spec: A Schedule's Private Session Is Not Part Of A Switch", () => {
  const model = (instanceId: string) => ({
    modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model: "any" },
  });
  const job = (instanceId: string) => ({
    ...model(instanceId),
    freshContext: true,
    scheduledTaskId: ScheduledTaskId.make(`task:${instanceId}`),
  });

  /** Every session keeps background work, so none closes at a switch; `taken` are those that lost the thread. */
  const chat = (
    name: string,
    options: {
      readonly idle?: true;
      readonly projectDisables?: ReadonlyArray<string>;
      readonly scheduledTasks?: Readonly<Record<string, string>>;
      /** What a handover leaves running; it then stops nothing. */
      readonly leaves?: ReadonlyArray<string>;
      /** Only Claude hands a thread over, as in the real adapters. */
      readonly onlyClaudeHandsOver?: true;
      /** One idle Codex session serves every thread, so it outlives its part in this one. */
      readonly sharedCodex?: true;
      readonly reportsSteers?: true;
      /** Runs whenever a login's rights are looked up again. */
      readonly onToolsRenewed?: Effect.Effect<void>;
      readonly codex?: {
        readonly scriptOpenSession: true;
        readonly idleTimeoutMs: number;
        readonly hasPendingBackgroundWork: Effect.Effect<boolean>;
      };
    } = {},
  ) => {
    const taken = new Set<ProviderSessionId>();
    const withheld = new Set<ProviderSessionId>();
    const returned: Array<ProviderSessionId> = [];
    const busy = {
      capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
      backgroundTasksEndWithProcess: true,
      hasPendingBackgroundWork: Effect.succeed(options.idle !== true),
      handOffThread: (session: ProviderSessionId) =>
        Effect.sync(() => {
          taken.add(session);
          return options.leaves === undefined
            ? { stopped: ["Read the logs"], running: [] }
            : { stopped: [], running: options.leaves };
        }),
    } as const;
    const { handOffThread: _none, ...staying } = busy;
    const steers = options.reportsSteers ? { reportsSteerAcceptance: true } : {};
    const story = Story.make({
      name,
      defaultModel: model("codex").modelSelection,
      continueThreadsAfterServerUpdate: true,
      ...(options.scheduledTasks === undefined ? {} : { scheduledTasks: options.scheduledTasks }),
      ...(options.projectDisables === undefined
        ? {}
        : { settings: { projectDisables: options.projectDisables } }),
      onToolsWithheld: (_threadId, session, off) => {
        if (off) withheld.add(session);
        else if (withheld.delete(session)) returned.push(session);
      },
      ...(options.onToolsRenewed === undefined ? {} : { onToolsRenewed: options.onToolsRenewed }),
      providers: {
        codex: {
          driver: "codex",
          ...(options.onlyClaudeHandsOver ? staying : busy),
          ...steers,
          ...(options.sharedCodex && {
            capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: true } },
            hasPendingBackgroundWork: Effect.succeed(false),
          }),
          ...options.codex,
        },
        claude: { driver: "claudeAgent", ...busy, ...steers },
        pi: { driver: "pi", ...(options.onlyClaudeHandsOver ? staying : busy) },
      },
    });
    const { codex, claude, pi } = story.providers;
    const providers = { codex, claude, pi };
    const t = Thread.ref(name);
    const turn = (
      provider: keyof typeof providers,
      text: string,
      sent: Parameters<typeof Thread.send>[2] | "wake" = model(provider),
    ) => [
      Story.when(
        sent === "wake"
          ? Thread.wake(t, text, ProviderInstanceId.make(provider))
          : Thread.send(t, text, sent),
      ),
      Story.turnStarts(t, new RegExp(`${text}$`), { provider: providers[provider] }),
      Story.emit(Provider.turnCompleted(t)),
    ];
    const providerOf = (p: OrchestrationV2ThreadProjection, session: ProviderSessionId) =>
      p.providerThreads.find((thread) => thread.providerSessionId === session)?.providerInstanceId;
    return {
      story,
      t,
      turn,
      created: Story.when(Thread.create(t)),
      /** Asserts whose sessions are refused T3's tools at this point. */
      withoutTools: (...instances: ReadonlyArray<string>) =>
        Story.projection(t, (p) =>
          assert.deepEqual([...withheld].map((id) => String(providerOf(p, id))).toSorted(), [
            ...instances,
          ]),
        ),
      /** Asserts who got T3's tools back so far, each time it happened. */
      gotToolsBack: (...instances: ReadonlyArray<string>) =>
        Story.projection(t, (p) =>
          assert.deepEqual(
            returned.map((id) => String(providerOf(p, id))),
            [...instances],
          ),
        ),
      /**
       * Asserts which sessions lost the thread, by the run that opened each. In these stories
       * Codex has the thread at the end, so of these only the others go without T3's tools.
       */
      took: (...openedBy: ReadonlyArray<number>) =>
        Story.projection(t, (p) => {
          const opened = [...taken].flatMap((session) =>
            p.providerThreads
              .filter((thread) => thread.providerSessionId === session)
              .map((thread) => thread.firstRunOrdinal),
          );
          assert.deepEqual(opened.toSorted(), [...openedBy]);
          assert.deepEqual(
            [...withheld],
            [...taken].filter((session) => providerOf(p, session) !== "codex"),
          );
          const notices = p.turnItems.filter((item) => item.title === "Background work stopped");
          assert.equal(notices.length > 0, openedBy.length > 0);
        }),
    };
  };
  it.effect(
    "[#37000] T3's tools follow the thread back and forth, mid-turn and past a failed start",
    () => {
      const { story, t, turn, withoutTools, created } = chat("tools-follow");
      const { codex, claude, pi } = story.providers;
      return story(
        created,
        ...turn("codex", "hello"),
        withoutTools(),
        ...turn("claude", "work on this"),
        withoutTools("codex"),
        ...turn("codex", "take over"),
        withoutTools("claude"),

        Story.when(Thread.send(t, "long work", model("claude"))),
        Story.turnStarts(t, /long work$/, { provider: claude }),
        withoutTools("codex"),
        Story.when(Thread.queue(t, "stop, do this", model("codex"))),
        Story.when(Thread.promoteQueued(t)),
        Story.turnInterrupts(t),
        Story.turnStarts(t, /stop, do this$/, { provider: codex }),
        // Claude's session closed with its interrupted turn, and its login with it.
        Story.projection(t, (p) =>
          assert.deepEqual(
            p.providerSessions.map((session) => String(session.providerInstanceId)),
            ["codex"],
          ),
        ),
        withoutTools(),
        Story.emit(Provider.turnCompleted(t)),

        Story.when(Thread.send(t, "try Pi", model("pi"))),
        Story.call(pi.startTurn, { threadId: t }),
        Story.fail(pi.startTurn, Provider.startError("simulated start failure")),
        withoutTools("codex"),
        ...turn("codex", "carry on"),
        withoutTools("pi"),
      );
    },
  );

  it.effect("T3's tools follow the thread between providers that can't be told to let go", () => {
    const { story, turn, withoutTools, gotToolsBack, created } = chat("tools-untold", {
      onlyClaudeHandsOver: true,
    });
    return story(
      created,
      ...turn("pi", "hello"),
      withoutTools(),
      ...turn("codex", "take over"),
      withoutTools("pi"),
      ...turn("pi", "back to you"),
      withoutTools("codex"),
      ...turn("codex", "and again"),
      withoutTools("pi"),
      gotToolsBack("pi", "codex"),
    );
  });

  // Only this catches a session that was detached before the switch keeping its tools.
  it.effect("an idle session that serves other threads too loses its tools in this one", () => {
    const { story, t, turn, withoutTools, gotToolsBack, created } = chat("tools-shared", {
      sharedCodex: true,
    });
    const { codex } = story.providers;
    const [sent, ...started] = turn("claude", "work on this");
    return story(
      created,
      ...turn("codex", "hello"),
      withoutTools(),
      sent!,
      Story.call(codex.unloadThread, { threadId: t }),
      Story.succeed(codex.unloadThread),
      ...started,
      withoutTools("codex"),
      ...turn("codex", "take over"),
      withoutTools("claude"),
      gotToolsBack("codex"),
    );
  });

  // Only this catches a replaced session of the same provider keeping its tools.
  it.effect(
    "a session whose own provider took the thread over loses its tools, but no work",
    () => {
      const { story, t, turn, withoutTools, created } = chat("tools-steered");
      const { codex } = story.providers;
      return story(
        created,
        ...turn("codex", "hello"),
        Story.when(Thread.send(t, "daily job", job("codex"))),
        Story.turnStarts(t, /daily job$/, { provider: codex }),
        withoutTools(),
        // Whoever steers a job goes on with it, in its session.
        Story.when(Thread.steer(t, "look at this too")),
        Story.call(codex.steerTurn, { threadId: t }),
        Story.succeed(codex.steerTurn),
        Story.emit(Provider.turnCompleted(t)),
        ...turn("codex", "carry on"),
        withoutTools("codex"),
        Story.projection(t, (p) =>
          assert.isFalse(p.turnItems.some((item) => item.title === "Background work stopped")),
        ),
      );
    },
  );

  // Only this catches a start that gives tools back without asking whether it has the thread.
  it.effect(
    "a start stopped while it looks up what its session may do gives it nothing back",
    () => {
      const lookedUp = Deferred.makeUnsafe<void>();
      let slow = false;
      const { story, t, turn, withoutTools, gotToolsBack, created } = chat("tools-overtaken", {
        onToolsRenewed: Effect.gen(function* () {
          if (slow) yield* (yield* Quiescence).waiting(Deferred.await(lookedUp));
        }),
      });
      return story(
        created,
        ...turn("codex", "hello"),
        ...turn("claude", "work on this"),
        Story.projection(t, () => {
          slow = true;
        }),
        Story.when(Thread.send(t, "take over", model("codex"))),
        withoutTools("claude", "codex"),
        Story.when(Thread.stop(t)),
        Story.projection(t, () => {
          Deferred.doneUnsafe(lookedUp, Effect.void);
        }),
        ...turn("pi", "try Pi"),
        withoutTools("claude", "codex"),
        gotToolsBack(),
        ...turn("codex", "carry on"),
        withoutTools("claude", "pi"),
        gotToolsBack("codex"),
      );
    },
  );

  // A switch can't refuse tools to a start that has no login yet, so no old one may still run then.
  it.effect("a start stopped while its session opens is over when the next one begins", () => {
    const { story, t, turn, withoutTools, created } = chat("tools-opening", {
      codex: {
        scriptOpenSession: true,
        idleTimeoutMs: 60_000,
        hasPendingBackgroundWork: Effect.succeed(true),
      },
    });
    const { codex } = story.providers;
    return story(
      created,
      Story.when(Thread.send(t, "hello", model("codex"))),
      Story.call(codex.openSession, { threadId: t }),
      Story.when(Thread.stop(t)),
      ...turn("claude", "work on this"),
      // Its login ended with it, or Claude's start would have found one to refuse.
      withoutTools(),
    );
  });

  // Only this catches tools coming back after the session opened, or staying when opening was stopped.
  it.effect("a session has its tools while it reopens, and not once that failed", () => {
    let working = true;
    const { story, t, turn, withoutTools, created } = chat("tools-reopen", {
      codex: {
        scriptOpenSession: true,
        idleTimeoutMs: 60_000,
        hasPendingBackgroundWork: Effect.sync(() => working),
      },
    });
    const { codex } = story.providers;
    return story(
      created,
      Story.when(Thread.send(t, "hello", model("codex"))),
      Story.call(codex.openSession, { threadId: t }),
      Story.succeed(codex.openSession),
      Story.turnStarts(t, /hello$/, { provider: codex }),
      Story.emit(Provider.turnCompleted(t)),
      ...turn("claude", "work on this"),
      withoutTools("codex"),
      Story.projection(t, () => {
        working = false;
      }),
      Story.advance("1 hour"),

      Story.when(Thread.send(t, "carry on", model("codex"))),
      Story.call(codex.openSession, { threadId: t }),
      // Codex connects to its servers in here, so it has its tools already.
      withoutTools("claude"),
      Story.fail(codex.openSession, Provider.openSessionError("simulated open failure")),
      withoutTools("claude", "codex"),
      Story.advance("10 seconds"),
      Story.call(codex.openSession, { threadId: t }),
      withoutTools("claude"),
      Story.when(Thread.stop(t)),
      withoutTools("claude", "codex"),

      Story.when(Thread.send(t, "once more", model("codex"))),
      Story.call(codex.openSession, { threadId: t }),
      Story.succeed(codex.openSession),
      Story.turnStarts(t, /once more$/, { provider: codex }),
      withoutTools("claude"),
    );
  });

  it.effect("the next message to the conversation leaves a busy job alone", () => {
    const { story, turn, took, created } = chat("job-then-message");
    return story(
      created,
      ...turn("codex", "hello"),
      ...turn("claude", "daily job", job("claude")),
      ...turn("codex", "carry on"),
      took(),
    );
  });

  it.effect("a job's own wake leaves the busy conversation alone, and stays the job's", () => {
    const { story, turn, took, created } = chat("job-wakes");
    return story(
      created,
      ...turn("codex", "hello"),
      ...turn("claude", "daily job", job("claude")),
      ...turn("claude", "job wake", "wake"),
      took(),
      ...turn("codex", "carry on"),
      took(),
    );
  });

  it.effect("jobs on two providers leave each other alone", () => {
    const { story, turn, took, created } = chat("two-jobs");
    return story(
      created,
      ...turn("codex", "hello"),
      ...turn("claude", "daily job", job("claude")),
      ...turn("pi", "hourly job", job("pi")),
      ...turn("pi", "job wake", "wake"),
      ...turn("codex", "carry on"),
      took(),
    );
  });

  it.effect.each(["before", "after"] as const)(
    "a replaced Claude loses the thread when a job ran on Claude %s it",
    (order) => {
      const { story, turn, took, created } = chat(`job-${order}`);
      return story(
        created,
        ...turn("codex", "hello"),
        ...(order === "before" ? turn("claude", "daily job", job("claude")) : []),
        ...turn("claude", "work on this"),
        // Codex gave the conversation to Claude, and gets it back.
        ...(order === "after" ? turn("claude", "daily job", job("claude")) : []),
        ...turn("codex", "take over"),
        order === "before" ? took(1, 3) : took(1, 2),
      );
    },
  );

  it.effect.each(["job", "conversation"] as const)(
    "after a server restart it is known that Claude ran the %s",
    (kind) => {
      const { story, t, turn, took, created } = chat(`restarted-${kind}`);
      const { claude } = story.providers;
      return story(
        created,
        ...turn("codex", "hello"),
        Story.when(
          Thread.send(t, "work on this", kind === "job" ? job("claude") : model("claude")),
        ),
        Story.turnStarts(t, /work on this$/, { provider: claude }),
        Story.reconcile("startup"),
        Story.turnStarts(t, /./, { provider: claude }),
        Story.emit(Provider.turnCompleted(t)),
        ...turn("codex", "carry on"),
        kind === "job" ? took() : took(1, 2),
      );
    },
  );

  it.effect.each(["queued", "direct"] as const)(
    "a job's %s wake runs in its own session, and the chat keeps its provider",
    (path) => {
      const { story, t, turn, created } = chat(`job-up-${path}`, { idle: true });
      const { codex, claude } = story.providers;
      return story(
        created,
        ...turn("codex", "hello"),
        ...turn("claude", "daily job", job("claude")),
        ...(path === "direct"
          ? turn("codex", "carry on")
          : [
              Story.when(Thread.send(t, "carry on", model("codex"))),
              Story.turnStarts(t, /carry on$/, { provider: codex }),
            ]),
        Story.when(Thread.wake(t, "job wake", ProviderInstanceId.make("claude"))),
        ...(path === "direct" ? [] : [Story.emit(Provider.turnCompleted(t))]),
        Story.turnStarts(t, /job wake$/, { provider: claude }),
        // Queued behind it without a model: it follows the chat, not the job.
        Story.when(Thread.queue(t, "and then")),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, /and then$/, { provider: codex }),
        Story.emit(Provider.turnCompleted(t)),
        Story.projection(t, (p) => {
          assert.equal(p.thread.modelSelection.instanceId, "codex");
          const runs = p.runs.toSorted((a, b) => a.ordinal - b.ordinal);
          assert.equal(runs[3]?.providerThreadId, runs[1]?.providerThreadId);
          assert.equal(runs[4]?.providerThreadId, runs[0]?.providerThreadId);
          assert.deepEqual(
            p.providerSessions
              .map((session) => `${session.providerInstanceId}:${session.status}`)
              .toSorted(),
            ["claude:ready", "codex:ready"],
          );
        }),
      );
    },
  );

  it.effect("answering a job's question leaves the busy conversation alone", () => {
    const { story, t, turn, took, created } = chat("job-asks");
    const { claude } = story.providers;
    return story(
      created,
      ...turn("codex", "hello"),
      Story.when(Thread.send(t, "daily job", job("claude"))),
      Story.turnStarts(t, /daily job$/, { provider: claude }),
      Story.emit(askToDelete(t)),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.record(t, "WAITING_NOTE", "next")),
      Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
      Story.turnStarts(t, /^(?![\s\S]*WAITING_NOTE)[\s\S]*Yes$/, { provider: claude }),
      Story.emit(Provider.turnCompleted(t)),
      took(),
    );
  });

  for (const busy of [false, true]) {
    it.effect(`an answer reaches the job on its own provider, conversation busy: ${busy}`, () => {
      const { story, t, turn, created } = chat(`job-answer-${busy}`);
      const { claude, codex } = story.providers;
      return story(
        created,
        ...turn("codex", "hello"),
        Story.when(Thread.send(t, "daily job", job("claude"))),
        Story.turnStarts(t, /daily job$/, { provider: claude }),
        Story.emit(askToDelete(t)),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "carry on", model("codex"))),
        Story.turnStarts(t, /carry on$/, { provider: codex }),
        ...(busy ? [] : [Story.emit(Provider.turnCompleted(t))]),
        Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
        ...(busy ? [Story.emit(Provider.turnCompleted(t))] : []),
        Story.turnStarts(t, /Yes$/, { provider: claude }),
        Story.projection(t, ({ runs }) => {
          assert.equal(runs.at(-1)?.providerThreadId, runs[1]?.providerThreadId);
        }),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "next step")),
        Story.turnStarts(t, /next step$/, { provider: codex }),
      );
    });
  }

  it.effect("an answer whose session was cleared away stays with the conversation", () => {
    const { story, t, turn, created } = chat("job-answer-cleared");
    const { claude, codex } = story.providers;
    return story(
      created,
      ...turn("codex", "hello"),
      Story.when(Thread.send(t, "daily job", job("claude"))),
      Story.turnStarts(t, /daily job$/, { provider: claude }),
      Story.emit(askToDelete(t)),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "carry on", model("codex"))),
      Story.turnStarts(t, /carry on$/, { provider: codex }),
      Story.when(Thread.queue(t, "start over", { freshContext: true })),
      Story.advance("1 second"),
      Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" } })),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, /start over$/, { provider: codex }),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, /Yes$/, { provider: codex }),
    );
  });

  it.effect("a job's watch wakes the conversation once the context was cleared away", () => {
    const { story, t, turn, created } = chat("job-watch-cleared");
    const { codex } = story.providers;
    return story(
      created,
      ...turn("codex", "hello"),
      ...turn("claude", "daily job", job("claude")),
      Story.when(Thread.send(t, "carry on", model("codex"))),
      Story.turnStarts(t, /carry on$/, { provider: codex }),
      Story.when(Thread.queue(t, "start over", { freshContext: true })),
      Story.advance("1 second"),
      Story.when(
        Thread.wake(t, "watch fired", ProviderInstanceId.make("claude"), { fromWatch: true }),
      ),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, /start over$/, { provider: codex }),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, /watch fired$/, { provider: codex }),
      Story.projection(t, ({ runs, thread }) => {
        assert.equal(runs[4]?.providerThreadId, runs[3]?.providerThreadId);
        assert.equal(thread.modelSelection.instanceId, "codex");
      }),
    );
  });

  for (const busy of [false, true]) {
    it.effect(
      `a watch wakes the conversation when the job's provider is off, conversation busy: ${busy}`,
      () => {
        const { story, t, turn, created } = chat(`job-watch-off-${busy}`, {
          projectDisables: ["claude"],
        });
        const { claude, codex } = story.providers;
        const wake = (text: string, fromWatch: { readonly fromWatch?: true }) =>
          Story.when(Thread.wake(t, text, ProviderInstanceId.make("claude"), fromWatch));
        return story(
          created,
          ...turn("codex", "hello"),
          ...turn("claude", "daily job", job("claude")),
          Story.when(Thread.send(t, "carry on", model("codex"))),
          Story.turnStarts(t, /carry on$/, { provider: codex }),
          ...(busy ? [] : [Story.emit(Provider.turnCompleted(t))]),
          wake("watch fired", { fromWatch: true }),
          ...(busy ? [Story.emit(Provider.turnCompleted(t))] : []),
          Story.turnStarts(t, /watch fired$/, { provider: codex }),
          Story.projection(t, ({ runs, thread }) => {
            assert.equal(runs[3]?.providerThreadId, runs[2]?.providerThreadId);
            assert.equal(thread.modelSelection.instanceId, "codex");
          }),
          Story.emit(Provider.turnCompleted(t)),
          // What the job's own Claude reports only makes sense in its session.
          ...(busy
            ? []
            : [
                wake("own work ended", {}),
                Story.turnStarts(t, /own work ended$/, { provider: claude }),
              ]),
        );
      },
    );
  }

  /** Whose row changed last, which says nothing about who a wake is for. */
  const activeIs = (t: ThreadId, run: number) =>
    Story.projection(t, (p) =>
      assert.equal(p.thread.activeProviderThreadId, p.runs[run]?.providerThreadId),
    );

  describe.each(["codex", "claude"] as const)(
    "after a daily job on %s nobody followed up",
    (on) => {
      const wakes = {
        "its own command": { openedBy: 1 },
        "a watch": { openedBy: 1, fromWatch: true },
        "a monitor that names no session": { openedBy: 1, fromWatch: true, unnamed: true },
      } as const;
      it.effect.each(Object.keys(wakes) as Array<keyof typeof wakes>)(
        "%s wakes the conversation",
        (what) => {
          const { story, t, turn, created } = chat(`chat-wake-${on}-${what.replaceAll(" ", "-")}`);
          return story(
            created,
            ...turn("codex", "hello"),
            // A command reads only some of a thread's runs, and this one is not among them.
            ...turn("codex", "more"),
            ...turn(on, "daily job", job(on)),
            activeIs(t, 2),
            Story.when(Thread.wake(t, "it ended", ProviderInstanceId.make("codex"), wakes[what])),
            Story.turnStarts(t, /it ended$/, { provider: story.providers.codex }),
            Story.projection(t, ({ runs }) => {
              assert.equal(runs[3]?.providerThreadId, runs[0]?.providerThreadId);
            }),
          );
        },
      );

      it.effect.each(["question", "result"] as const)(
        "its delegated task's %s wakes the conversation",
        (what) => {
          const name = `chat-task-${on}-${what}`;
          const { story, t, turn, created } = chat(name);
          const { codex } = story.providers;
          const child = Thread.ref(`${name}-child`);
          return story(
            created,
            Story.when(Thread.send(t, "hello")),
            Story.turnStarts(t, /hello$/, { provider: codex }),
            Story.when(Thread.delegate(t, "review diff", { as: child })),
            Story.turnStarts(child, /review diff/),
            Story.emit(Provider.turnCompleted(t)),
            ...turn(on, "daily job", job(on)),
            ...(what === "question"
              ? [Story.emit(askToDelete(child)), Story.when(Thread.delegatedTaskAsks(t, "ask"))]
              : [
                  Story.emit(Provider.assistantMessage(child, "FOUND_BUG_42")),
                  Story.emit(Provider.turnCompleted(child)),
                ]),
            Story.turnStarts(t, /asked a question|Delegated task \[completed\]/, {
              provider: codex,
            }),
            Story.projection(t, ({ runs }) => {
              assert.equal(runs[2]?.providerThreadId, runs[0]?.providerThreadId);
            }),
          );
        },
      );
    },
  );

  /** The session of the running turn starts to work towards a goal. */
  const withGoal = (t: ThreadId): ProviderEventBuilder => {
    const report = Provider.backgroundTasks(t, []);
    return {
      ...report,
      build: (turn, ctx) =>
        Effect.map(report.build(turn, ctx), (built) => ({
          ...built,
          events: built.events.map((event) =>
            event.type === "provider_thread.updated"
              ? {
                  ...event,
                  providerThread: {
                    ...event.providerThread,
                    goal: { objective: "ship it", status: "active" as const },
                  },
                }
              : event,
          ),
        })),
    };
  };

  it.effect.each([
    { on: "codex", what: "question of its task" },
    { on: "codex", what: "result of its task" },
    { on: "codex", what: "end of a thread it launched" },
    { on: "codex", what: "news on its pull request" },
    { on: "claude", what: "question of its task" },
    { on: "claude", what: "result of its task" },
    { on: "claude", what: "end of a thread it launched" },
    { on: "claude", what: "news on its pull request" },
  ] as const)(
    "the $what is for the conversation, not for the running turn of a job on $on",
    ({ on, what }) => {
      const name = `not-into-job-${on}-${what.replaceAll(" ", "-")}`;
      const { story, t, created } = chat(name, { reportsSteers: true });
      const { codex, claude } = story.providers;
      const child = Thread.ref(`${name}-child`);
      return story(
        created,
        Story.when(Thread.send(t, "hello")),
        Story.turnStarts(t, /hello$/, { provider: codex }),
        Story.when(Thread.delegate(t, "review diff", { as: child })),
        Story.turnStarts(child, /review diff/),
        Story.when(Thread.watchPr(t, 42, { by: 1 })),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "daily job", job(on))),
        Story.turnStarts(t, /daily job$/, { provider: on === "codex" ? codex : claude }),
        ...{
          "question of its task": [
            Story.emit(askToDelete(child)),
            Story.when(Thread.delegatedTaskAsks(t, "ask")),
          ],
          "result of its task": [
            Story.emit(Provider.assistantMessage(child, "REPORT")),
            Story.emit(Provider.turnCompleted(child)),
          ],
          "end of a thread it launched": [
            Story.when(
              Thread.queue(t, "REPORT", {
                createdBy: "agent",
                creationSource: "server",
                notification: {
                  source: { kind: "system", launchedThreadId: child },
                  outcome: "completed",
                  summary: "Launched thread completed",
                },
              }),
            ),
          ],
          // Such news joins a running turn only while its session works towards a goal.
          "news on its pull request": [
            Story.emit(withGoal(t)),
            Story.when(Thread.pullRequestNews(t, 42, "REPORT")),
          ],
        }[what],
        Story.runs(t, ["completed", "running", "queued"]),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, /asked a question|Delegated task \[completed\]|REPORT/, {
          provider: codex,
        }),
        Story.projection(t, ({ runs }) => {
          assert.equal(runs[2]?.providerThreadId, runs[0]?.providerThreadId);
        }),
      );
    },
  );

  it.effect("a provider's own wake stays in its session after the conversation moved on", () => {
    const { story, t, turn, created } = chat("own-wake-moved-on", {
      onlyClaudeHandsOver: true,
    });
    const { codex } = story.providers;
    return story(
      created,
      ...turn("codex", "hello"),
      ...turn("pi", "take over"),
      activeIs(t, 1),
      Story.when(Thread.wake(t, "it ended", ProviderInstanceId.make("codex"))),
      Story.turnStarts(t, /it ended$/, { provider: codex }),
      Story.projection(t, ({ runs, thread }) => {
        assert.equal(runs[2]?.providerThreadId, runs[0]?.providerThreadId);
        assert.equal(thread.modelSelection.instanceId, "pi");
      }),
    );
  });

  for (const busy of [false, true]) {
    it.effect(`a session that handed the thread over takes no turn, new one busy: ${busy}`, () => {
      const { story, t, turn, took, created } = chat(`own-wake-handed-over-${busy}`);
      const { codex } = story.providers;
      return story(
        created,
        ...turn("claude", "hello"),
        Story.when(Thread.send(t, "take over", model("codex"))),
        Story.turnStarts(t, /take over$/, { provider: codex }),
        took(1),
        ...(busy ? [] : [Story.emit(Provider.turnCompleted(t))]),
        // Claude offers none after the handover. One it offered just before may still arrive.
        Story.when(Thread.wake(t, "it ended", ProviderInstanceId.make("claude"))),
        ...(busy ? [Story.emit(Provider.turnCompleted(t))] : []),
        Story.turnStarts(t, /it ended$/, { provider: codex }),
      );
    });
  }

  it.effect("a job that moves the thread to another worktree goes on itself", () =>
    Effect.gen(function* () {
      const worktreePath = yield* checkpointWorkspace("story-job-worktree");
      const { story, t, turn, created } = chat("job-moves-worktree", { idle: true });
      const { claude } = story.providers;
      yield* story(
        created,
        ...turn("codex", "hello"),
        Story.when(Thread.send(t, "daily job", job("claude"))),
        Story.turnStarts(t, /daily job$/, { provider: claude }),
        Story.when(
          Thread.updateMetadata(t, {
            worktreePath,
            expectedWorktreePath: null,
            continuation: "resume",
          }),
        ),
        Story.turnStarts(t, /Handoff succeeded/, { provider: claude }),
        Story.projection(t, ({ runs }) => {
          assert.equal(runs.at(-1)?.providerThreadId, runs[1]?.providerThreadId);
        }),
      );
    }),
  );

  it.effect("a job on its provider gives a session that handed the thread over no turn", () => {
    const { story, t, turn, created } = chat("handed-over-then-job");
    return story(
      created,
      ...turn("claude", "hello"),
      ...turn("codex", "take over"),
      ...turn("claude", "daily job", job("claude")),
      Story.when(Thread.wake(t, "it ended", ProviderInstanceId.make("claude"), { openedBy: 1 })),
      Story.turnStarts(t, /it ended$/, { provider: story.providers.codex }),
      Story.projection(t, ({ runs }) => {
        assert.equal(runs[3]?.providerThreadId, runs[1]?.providerThreadId);
      }),
    );
  });

  it.effect("a queued wake its job cannot take runs on the conversation's own model", () => {
    const { story, t, turn, created } = chat("job-watch-off-quiet", {
      projectDisables: ["claude"],
    });
    const { claude, codex } = story.providers;
    return story(
      created,
      ...turn("codex", "hello"),
      Story.when(Thread.send(t, "daily job", job("claude"))),
      Story.turnStarts(t, /daily job$/, { provider: claude }),
      Story.when(
        Thread.wake(t, "watch fired", ProviderInstanceId.make("claude"), { fromWatch: true }),
      ),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, /watch fired$/, { provider: codex }),
      Story.projection(t, ({ runs }) => {
        assert.equal(runs[2]?.providerThreadId, runs[0]?.providerThreadId);
      }),
    );
  });

  it.effect.each(["codex", "claude"] as const)(
    "a job cut in the middle of its turn by a restart goes on in its own session, chat on %s",
    (on) => {
      const { story, t, created } = chat(`job-cut-${on}`);
      const { claude, codex } = story.providers;
      const chatsOwn = on === "codex" ? codex : claude;
      return story(
        created,
        Story.when(Thread.send(t, "hello", model(on))),
        Story.turnStarts(t, /hello$/, { provider: chatsOwn }),
        Story.emit(Provider.backgroundTasks(t, [{ taskId: "dev", kind: "command" }])),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "daily job", job("claude"))),
        Story.turnStarts(t, /daily job$/, { provider: claude }),
        activeIs(t, 1),
        // The conversation's command ends meanwhile. Only a turn moves the thread, not this report.
        Story.emit(Provider.fromReplacedSession(Provider.backgroundTasks(t, []))),
        activeIs(t, 1),
        Story.reconcile("startup"),
        Story.turnStarts(t, /./, { provider: claude }),
        Story.projection(t, ({ runs }) => {
          assert.equal(runs.length, 3);
          assert.equal(runs[2]?.providerThreadId, runs[1]?.providerThreadId);
        }),
      );
    },
  );

  it.effect("where only jobs ever ran, a wake goes to the last of them", () => {
    const { story, t, turn, created } = chat("only-jobs");
    return story(
      created,
      ...turn("claude", "daily job", job("claude")),
      ...turn("claude", "daily job again", job("claude")),
      Story.when(
        Thread.wake(t, "it ended", ProviderInstanceId.make("claude"), {
          fromWatch: true,
          unnamed: true,
        }),
      ),
      Story.turnStarts(t, /it ended$/, { provider: story.providers.claude }),
      Story.projection(t, ({ runs }) => {
        assert.equal(runs[2]?.providerThreadId, runs[1]?.providerThreadId);
      }),
    );
  });

  it.effect.each([
    { by: "a job", run: 2, provider: "claude", after: "the conversation went on" },
    { by: "the conversation", run: 1, provider: "codex", after: "a job ran" },
  ] as const)(
    "news on a pull request that $by watches wakes it after $after",
    ({ run, provider }) => {
      const { story, t, turn, created } = chat(`pr-watch-${provider}`);
      const watches = Story.when(Thread.watchPr(t, 42, { by: run }));
      const { claude, codex } = story.providers;
      const watcher = provider === "claude" ? claude : codex;
      const news = (text: string) => [
        Story.when(Thread.pullRequestNews(t, 42, text)),
        Story.turnStarts(t, new RegExp(text), { provider: watcher }),
        Story.projection(t, ({ runs }: OrchestrationV2ThreadProjection) => {
          assert.equal(runs.at(-1)?.providerThreadId, runs[run - 1]?.providerThreadId);
        }),
        Story.emit(Provider.turnCompleted(t)),
      ];
      return story(
        created,
        ...turn("codex", "hello"),
        ...(run === 1 ? [watches] : []),
        ...turn("claude", "daily job", job("claude")),
        ...(run === 2 ? [watches, ...turn("codex", "carry on")] : []),
        ...news("checks failed"),
        // The watch keeps who started it from one wake to the next.
        ...news("checks passed"),
      );
    },
  );

  const jobDelegates = (name: string, options: { readonly steered?: true } = {}) => {
    const { story, t, turn, created } = chat(name);
    const { claude } = story.providers;
    const child = Thread.ref(`${name}-child`);
    return {
      ...story.providers,
      story,
      t,
      turn,
      child,
      delegated: [
        created,
        ...turn("codex", "hello"),
        Story.when(Thread.send(t, "daily job", job("claude"))),
        Story.turnStarts(t, /daily job$/, { provider: claude }),
        Story.when(Thread.delegate(t, "review diff", { as: child })),
        Story.turnStarts(child, /review diff/),
        ...(options.steered
          ? [
              Story.when(Thread.steer(t, "look at this too")),
              Story.call(claude.steerTurn, { threadId: t }),
              Story.succeed(claude.steerTurn),
            ]
          : []),
        Story.emit(Provider.turnCompleted(t)),
      ],
      answers: [
        Story.emit(Provider.assistantMessage(child, "FOUND_BUG_42")),
        Story.emit(Provider.turnCompleted(child)),
      ],
      onTheJobsSession: Story.projection(t, ({ runs, thread }) => {
        assert.equal(runs.at(-1)?.providerThreadId, runs[1]?.providerThreadId);
        assert.equal(thread.modelSelection.instanceId, "codex");
      }),
    };
  };

  it.effect("a job's delegated task answers the job, not the conversation", () => {
    const { story, t, turn, claude, delegated, answers, onTheJobsSession } =
      jobDelegates("job-task");
    return story(
      ...delegated,
      ...turn("codex", "carry on"),
      ...answers,
      Story.turnStarts(t, /Delegated task \[completed\]/, { provider: claude }),
      onTheJobsSession,
      Story.emit(Provider.turnCompleted(t)),
      ...turn("codex", "next step"),
    );
  });

  it.effect("a job's delegated task waits for the conversation's turn to end", () => {
    const { story, t, claude, codex, delegated, answers, onTheJobsSession } =
      jobDelegates("job-task-busy");
    return story(
      ...delegated,
      Story.when(Thread.send(t, "carry on", model("codex"))),
      Story.turnStarts(t, /carry on$/, { provider: codex }),
      ...answers,
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, /Delegated task \[completed\]/, { provider: claude }),
      onTheJobsSession,
    );
  });

  it.effect("a question from a job's delegated task reaches the job", () => {
    const { story, t, turn, child, claude, delegated, onTheJobsSession } =
      jobDelegates("job-task-asks");
    return story(
      ...delegated,
      ...turn("codex", "carry on"),
      Story.emit(askToDelete(child)),
      Story.when(Thread.delegatedTaskAsks(t, "ask")),
      Story.turnStarts(t, /asked a question/, { provider: claude }),
      onTheJobsSession,
    );
  });

  it.effect("a delegated task of a job somebody wrote to answers the conversation", () => {
    const { story, t, turn, codex, delegated, answers } = jobDelegates("job-task-adopted", {
      steered: true,
    });
    return story(
      ...delegated,
      ...turn("codex", "carry on"),
      ...answers,
      Story.turnStarts(t, /Delegated task \[completed\]/, { provider: codex }),
    );
  });

  it.effect("a job's own watch leaves the conversation its quiet notes", () => {
    const { story, t, turn, created } = chat("job-notes");
    const { codex } = story.providers;
    return story(
      created,
      ...turn("codex", "hello"),
      ...turn("codex", "daily job", job("codex")),
      Story.when(Thread.record(t, "WAITING_NOTE", "next")),
      Story.when(
        Thread.wake(t, "watch fired", ProviderInstanceId.make("codex"), {
          fromWatch: true,
        }),
      ),
      Story.turnStarts(t, /^(?![\s\S]*WAITING_NOTE)[\s\S]*watch fired$/, {
        provider: codex,
      }),
      Story.emit(Provider.turnCompleted(t)),
      Story.projection(t, ({ runs }) => {
        assert.equal(runs[2]?.providerThreadId, runs[1]?.providerThreadId);
      }),
      Story.when(Thread.send(t, "carry on", model("codex"))),
      Story.turnStarts(t, /WAITING_NOTE[\s\S]*User message:\ncarry on$/, { provider: codex }),
    );
  });

  it.effect("a watch in a job's session that somebody took over brings the quiet notes", () => {
    const { story, t, turn, created } = chat("adopted-watch-notes");
    const { claude } = story.providers;
    return story(
      created,
      ...turn("codex", "hello"),
      ...turn("claude", "daily job", job("claude")),
      Story.when(
        Thread.wake(t, "job watch", ProviderInstanceId.make("claude"), { fromWatch: true }),
      ),
      Story.turnStarts(t, /job watch$/, { provider: claude }),
      Story.when(Thread.steer(t, "look at this too")),
      Story.call(claude.steerTurn, { threadId: t }),
      Story.succeed(claude.steerTurn),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.record(t, "WAITING_NOTE", "next")),
      Story.when(
        Thread.wake(t, "watch fired", ProviderInstanceId.make("claude"), { fromWatch: true }),
      ),
      Story.turnStarts(t, /WAITING_NOTE[\s\S]*watch fired$/, { provider: claude }),
    );
  });

  it.effect("a job's watch that wakes the conversation instead brings its quiet notes", () => {
    const { story, t, turn, created } = chat("job-watch-notes", { projectDisables: ["claude"] });
    const { codex } = story.providers;
    return story(
      created,
      ...turn("codex", "hello"),
      ...turn("claude", "daily job", job("claude")),
      Story.when(Thread.send(t, "carry on", model("codex"))),
      Story.turnStarts(t, /carry on$/, { provider: codex }),
      Story.when(Thread.record(t, "WAITING_NOTE", "next")),
      Story.when(
        Thread.wake(t, "watch fired", ProviderInstanceId.make("claude"), { fromWatch: true }),
      ),
      Story.emit(Provider.turnCompleted(t)),
      Story.turnStarts(t, /WAITING_NOTE[\s\S]*T3 Code notice:\nwatch fired$/, { provider: codex }),
    );
  });

  it.effect("a job's session that somebody writes to is the conversation's", () => {
    const { story, turn, took, created } = chat("job-adopted");
    return story(
      created,
      ...turn("claude", "daily job", job("claude")),
      ...turn("claude", "explain that"),
      ...turn("codex", "take over"),
      took(1),
    );
  });

  it.effect("a job's session that somebody steers is the conversation's", () => {
    const { story, t, turn, took, created } = chat("job-steered", {
      scheduledTasks: { "task:claude": "Daily report" },
    });
    return story(
      created,
      ...turn("codex", "hello"),
      Story.when(Thread.send(t, "daily job", job("claude"))),
      Story.turnStarts(t, /daily job$/, { provider: story.providers.claude }),
      Story.when(Thread.steer(t, "look at this too")),
      Story.call(story.providers.claude.steerTurn, { threadId: t }),
      Story.succeed(story.providers.claude.steerTurn),
      Story.emit(Provider.turnCompleted(t)),
      ...turn("codex", "carry on"),
      took(2),
      Story.projection(t, (p) => {
        assert.deepEqual(
          p.turnItems.flatMap((item) =>
            item.type === "system_notice" && item.stoppedWork ? [item.stoppedWork.names] : [],
          ),
          [["Daily report", "Read the logs"]],
        );
      }),
    );
  });

  it.effect.each(["an interrupted turn", "a failed turn", "a usage limit"] as const)(
    "a model picked after %s is the one it resumes with, and stays",
    (after) => {
      const { story, t, created } = chat(`picked-after-${after.replaceAll(" ", "-")}`);
      const { codex } = story.providers;
      const picked = { instanceId: ProviderInstanceId.make("codex"), model: "picked" };
      const picks = Story.projection(t, ({ thread }) =>
        assert.deepEqual(thread.modelSelection, picked),
      );
      const limited = after === "a usage limit";
      return story(
        created,
        Story.when(Thread.send(t, "hello", model("codex"))),
        Story.turnStarts(t, /hello$/, { provider: codex, model: "any" }),
        Story.emit(
          after === "an interrupted turn"
            ? Provider.turnInterrupted(t, { promptDropped: true })
            : Provider.turnFailed(t, {
                message: "No",
                ...(limited
                  ? { class: "usage_limit", resetInMs: 60_000 }
                  : { code: PROMPT_STALLED_ERROR_CODE, promptDropped: true }),
              }),
        ),
        limited ? Story.when(Thread.resumeAfterLimit(t)) : [],
        Story.when(Thread.setModel(t, picked)),
        picks,
        limited ? Story.advance("2 minutes") : [],
        Story.when(limited ? Thread.resumeAfterLimit(t) : Thread.continue(t)),
        Story.turnStarts(t, undefined, { provider: codex, model: "picked" }),
        picks,
        Story.emit(Provider.turnCompleted(t)),
      );
    },
  );

  describe.each(["codex", "claude"] as const)("a job on %s that a person steered", (on) => {
    /** The daily job runs beside a conversation on Codex, and the person writes into it. */
    const steered = (
      c: ReturnType<typeof chat>,
      ...after: Array<ReturnType<typeof Story.emit>>
    ) => {
      const provider = on === "codex" ? c.story.providers.codex : c.story.providers.claude;
      return [
        c.created,
        ...c.turn("codex", "hello"),
        Story.when(Thread.send(c.t, "daily job", job(on))),
        Story.turnStarts(c.t, /daily job$/, { provider }),
        Story.when(Thread.steer(c.t, "PERSON: skip the archive")),
        Story.call(provider.steerTurn, { threadId: c.t }),
        Story.succeed(provider.steerTurn),
        Story.emit(Provider.assistantMessage(c.t, "RESULT: archive skipped")),
        ...after,
        Story.emit(Provider.turnCompleted(c.t)),
      ];
    };

    it.effect("is known to the conversation, once, and changes nothing else about it", () => {
      const c = chat(`steered-job-known-${on}`);
      const { story, t, turn } = c;
      const { codex } = story.providers;
      return story(
        ...steered(c),
        Story.when(Thread.send(t, "carry on", model("codex"))),
        Story.turnStarts(
          t,
          /^(?![^]*RESULT[^]*RESULT)[^]*; user; [^\n]*\nPERSON: skip the archive[^]*RESULT: archive skipped[^]*carry on$/,
          { provider: codex },
        ),
        Story.emit(Provider.turnCompleted(t)),
        // Told once.
        Story.when(Thread.send(t, "and more", model("codex"))),
        Story.turnStarts(t, /^and more$/, { provider: codex }),
        Story.emit(Provider.turnCompleted(t)),
        Story.projection(t, ({ runs }) => {
          assert.lengthOf(runs, 4);
          assert.equal(runs[2]?.providerThreadId, runs[0]?.providerThreadId);
          assert.equal(runs[3]?.providerThreadId, runs[0]?.providerThreadId);
        }),
        // Another job nobody wrote to stays out.
        ...turn(on, "next job", job(on)),
        Story.when(Thread.send(t, "still there?", model("codex"))),
        Story.turnStarts(t, /^(?!Context handoff)[^]*still there\?$/, { provider: codex }),
        Story.emit(Provider.turnCompleted(t)),
      );
    });

    it.effect("still gets its own command's end and its watch's news", () => {
      const c = chat(`steered-job-wakes-${on}`);
      const { story, t } = c;
      const provider = on === "codex" ? story.providers.codex : story.providers.claude;
      const wake = (text: string, options: Parameters<typeof Thread.wake>[3]) => [
        Story.when(Thread.wake(t, text, ProviderInstanceId.make(on), options)),
        Story.turnStarts(t, new RegExp(`${text}$`), { provider }),
        Story.emit(Provider.turnCompleted(t)),
      ];
      return story(
        ...steered(c),
        // Hearing of the job must not make its session one that the chat has taken over.
        Story.when(Thread.send(t, "carry on", model("codex"))),
        Story.turnStarts(t, /RESULT[^]*carry on$/, { provider: story.providers.codex }),
        Story.emit(Provider.turnCompleted(t)),
        ...wake("the job's command ended", { openedBy: 2 }),
        ...wake("the job's watch fired", { openedBy: 2, fromWatch: true }),
        // The conversation's own wake still goes to the conversation, on its own model.
        Story.when(
          Thread.wake(t, "the chat's command ended", ProviderInstanceId.make("codex"), {
            openedBy: 1,
          }),
        ),
        Story.turnStarts(t, /the chat's command ended$/, { provider: story.providers.codex }),
        Story.emit(Provider.turnCompleted(t)),
        Story.projection(t, ({ runs }) => {
          assert.deepEqual(
            runs.slice(2).map((run) => run.providerThreadId),
            [0, 1, 1, 0].map((index) => runs[index]?.providerThreadId),
          );
        }),
      );
    });

    it.effect("has T3's tools in every turn of its own, as the conversation has", () => {
      const c = chat(`steered-job-tools-${on}`);
      const { story, t, withoutTools } = c;
      const { codex } = story.providers;
      const provider = on === "codex" ? codex : story.providers.claude;
      const inJob = (text: string, openedBy: number) => [
        Story.when(Thread.wake(t, text, ProviderInstanceId.make(on), { openedBy })),
        Story.turnStarts(t, new RegExp(`${text}$`), { provider }),
      ];
      return story(
        ...steered(c),
        ...inJob("news one", 2),
        withoutTools(),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "carry on", model("codex"))),
        Story.turnStarts(t, /RESULT[^]*carry on$/, { provider: codex }),
        withoutTools(on),
        Story.emit(Provider.turnCompleted(t)),
        ...inJob("news two", 2),
        withoutTools(),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "and more", model("codex"))),
        Story.turnStarts(t, /and more$/, { provider: codex }),
        withoutTools(on),
        Story.emit(Provider.turnCompleted(t)),
      );
    });

    it.effect("beside it, a job nobody wrote to costs nobody their tools", () => {
      const c = chat(`lone-job-tools-${on}`);
      const { story, t, turn, withoutTools } = c;
      const provider = on === "codex" ? story.providers.codex : story.providers.claude;
      return story(
        c.created,
        ...turn("codex", "hello"),
        ...turn(on, "daily job", job(on)),
        withoutTools(),
        ...turn("codex", "carry on"),
        withoutTools(),
        Story.when(Thread.wake(t, "job news", ProviderInstanceId.make(on), { openedBy: 2 })),
        Story.turnStarts(t, /job news$/, { provider }),
        withoutTools(),
        Story.emit(Provider.turnCompleted(t)),
        ...turn("codex", "and more"),
        withoutTools(),
      );
    });

    it.effect("leaves the conversation the model it had", () => {
      const c = chat(`steered-job-model-${on}`);
      const { story, t } = c;
      return story(
        ...steered(c),
        Story.when(
          Thread.wake(t, "news for the chat", ProviderInstanceId.make("codex"), {
            openedBy: 1,
            fromWatch: true,
            unnamed: true,
          }),
        ),
        Story.turnStarts(t, /news for the chat$/, {
          provider: story.providers.codex,
          model: "any",
        }),
        Story.emit(Provider.turnCompleted(t)),
      );
    });

    it.effect("goes on after a restart in its own session, and so does the conversation", () => {
      const c = chat(`steered-job-restart-${on}`);
      const { story, t } = c;
      const provider = on === "codex" ? story.providers.codex : story.providers.claude;
      const awaits = (taskId: string) =>
        Story.emit(Provider.backgroundTasks(t, [{ taskId, kind: "command", awaited: true }]));
      return story(
        ...steered(c, awaits("job build")),
        Story.when(Thread.send(t, "carry on", model("codex"))),
        Story.turnStarts(t, /carry on$/, { provider: story.providers.codex }),
        awaits("chat build"),
        Story.emit(Provider.turnCompleted(t)),
        Story.reconcile("restart"),
        Story.turnStarts(t, /chat build/, { provider: story.providers.codex }),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, /job build/, { provider }),
        Story.emit(Provider.turnCompleted(t)),
        Story.projection(t, ({ runs }) => {
          assert.equal(runs[3]?.providerThreadId, runs[0]?.providerThreadId);
          assert.equal(runs[4]?.providerThreadId, runs[1]?.providerThreadId);
        }),
      );
    });
  });

  it.effect.each([
    { gap: "short", key: false },
    { gap: "full", key: true },
  ] as const)(
    "a new provider gets the report of a job nobody wrote to exactly once (history $gap)",
    ({ gap, key }) => {
      const { story, t, created } = chat(`job-report-${gap}`);
      const { claude, codex } = story.providers;
      const secret = `ghp_${"a1B2".repeat(9)}`;
      // Larger than what stays free once the conversation has filled the history.
      const report = `Drafts to clean up. ${"y".repeat(gap === "full" ? 3_000 : 10)}${key ? ` ${secret}` : ""} SECOND: the old exports.`;
      return story(
        created,
        Story.when(Thread.send(t, "hello", model("codex"))),
        Story.turnStarts(t, /hello$/, { provider: codex }),
        ...Array.from({ length: gap === "full" ? 80 : 1 }, (_, index) =>
          Story.emit(Provider.assistantMessage(t, `${index} ${"x".repeat(2_000)}`)),
        ),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "daily job", job("codex"))),
        Story.turnStarts(t, /daily job$/, { provider: codex }),
        Story.emit(Provider.assistantMessage(t, report)),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "yes, do the second one", model("claude"))),
        Story.turnStarts(
          t,
          /^(?![^]*SECOND[^]*SECOND)(?![^]*ghp_)[^]*SECOND: the old exports[^]*do the second one$/,
          { provider: claude },
        ),
        Story.emit(Provider.turnCompleted(t)),
      );
    },
  );

  it.effect.each(["codex", "claude"] as const)(
    "a job on %s woken by its command and its watch stays out of the conversation",
    (on) => {
      const { story, t, turn, created } = chat(`job-woken-${on}`);
      const { codex } = story.providers;
      const provider = on === "codex" ? codex : story.providers.claude;
      const wake = (text: string, options: Parameters<typeof Thread.wake>[3]) => [
        Story.when(Thread.wake(t, text, ProviderInstanceId.make(on), { openedBy: 2, ...options })),
        Story.turnStarts(t, new RegExp(`${text}$`), { provider }),
      ];
      return story(
        created,
        ...turn("codex", "hello"),
        ...turn(on, "daily job", job(on)),
        ...wake("the job's command ended", {}),
        Story.emit(Provider.assistantMessage(t, "JOB ONLY")),
        Story.emit(Provider.turnCompleted(t)),
        ...wake("the job's watch fired", { fromWatch: true }),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "carry on", model("codex"))),
        Story.turnStarts(t, /^carry on$/, { provider: codex }),
        Story.emit(Provider.turnCompleted(t)),
      );
    },
  );

  const notices = (p: OrchestrationV2ThreadProjection) =>
    p.turnItems.flatMap((item) => (item.type === "system_notice" ? [item.message] : []));

  it.effect("what goes on running is named once, in the chat and to the new provider", () => {
    const { story, t, turn, created } = chat("leaves-running", { leaves: ["npm run dev"] });
    const named = Story.projection(t, (p) => {
      assert.deepEqual(notices(p), ["Still running from Claude: npm run dev"]);
    });
    return story(
      created,
      ...turn("claude", "hello"),
      Story.when(Thread.send(t, "carry on", model("codex"))),
      Story.turnStarts(
        t,
        /hello[\s\S]*Still running in the background, started by Claude[^\n]*"npm run dev"[^\n]*\n\nUser message:\ncarry on$/,
        { provider: story.providers.codex },
      ),
      named,
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "and more", model("codex"))),
      Story.turnStarts(t, /^and more$/, { provider: story.providers.codex }),
      named,
      Story.emit(Provider.turnCompleted(t)),
    );
  });

  it.effect("the next provider still hears of it when the first start did not reach it", () => {
    const { story, t, turn, created } = chat("leaves-running-retry", { leaves: ["npm run dev"] });
    const { codex } = story.providers;
    return story(
      created,
      ...turn("claude", "hello"),
      Story.when(Thread.send(t, "carry on", model("codex"))),
      Story.turnStarts(t, /"npm run dev"/, { provider: codex }),
      Story.emit(Provider.turnInterrupted(t, { promptDropped: true })),
      Story.when(Thread.send(t, "try again", model("codex"))),
      Story.turnStarts(t, /"npm run dev"[\s\S]*try again$/, { provider: codex }),
      Story.emit(Provider.turnCompleted(t)),
    );
  });

  it.effect(
    "a secret in a name goes to neither the chat nor the next provider, not even in part",
    () => {
      // The names are cut after 80 characters, in the middle of these keys.
      const key = `ghp_${"a1B2".repeat(9)}`;
      const named = (what: string) => `${what.padEnd(70, ".")} ${key}`;
      const { story, t, turn, created } = chat("secret-names", {
        leaves: [named("Run the importer")],
        scheduledTasks: { "task:claude": named("Daily report") },
      });
      const { claude, codex } = story.providers;
      return story(
        created,
        ...turn("codex", "hello"),
        Story.when(Thread.send(t, "daily job", job("claude"))),
        Story.turnStarts(t, /daily job$/, { provider: claude }),
        Story.when(Thread.steer(t, "look at this too")),
        Story.call(claude.steerTurn, { threadId: t }),
        Story.succeed(claude.steerTurn),
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "carry on", model("codex"))),
        Story.turnStarts(t, /^(?![^]*ghp_)[^]*Run the importer[^]*carry on$/, { provider: codex }),
        Story.projection(t, (p) => {
          assert.lengthOf(notices(p), 2);
          const shown = p.turnItems.filter((item) => item.type === "system_notice");
          assert.notInclude(JSON.stringify(shown), "ghp_");
          assert.match(notices(p).join(), /Daily report[^]*Run the importer/);
        }),
        Story.emit(Provider.turnCompleted(t)),
      );
    },
  );

  it.effect("a secret far down a long line stays out, and long names end at a whole word", () => {
    const key = `ghp_${"a1B2".repeat(9)}`;
    const long =
      "Copy the customer database of acme-web from eu-west-2 to the standby machine in eu-north-1";
    const { story, t, turn, created } = chat("secret-far-down", {
      leaves: [long, long, "npm run dev\nnpm run seed", `Upload the report ${key}`],
    });
    return story(
      created,
      ...turn("claude", "hello"),
      ...turn("codex", "carry on"),
      Story.projection(t, (p) => {
        const [notice = ""] = notices(p);
        const cut = "Copy the customer database of acme-web from eu-west-2 to the standby machine…";
        assert.equal(
          notice,
          `Still running from Claude: ${cut}, ${cut}, npm run dev…, Upload the report [secret removed; ask for it again if you need it]`,
        );
        assert.isAbove(notice.indexOf("[secret removed"), 200);
        assert.notInclude(JSON.stringify(p.turnItems), "ghp_");
      }),
    );
  });

  it.effect("a job that is cut off is named also when only its command goes on", () => {
    const { story, t, turn, created } = chat("job-leaves-running", {
      leaves: ["npm run build"],
      scheduledTasks: { "task:claude": "Daily report" },
    });
    const { claude } = story.providers;
    return story(
      created,
      ...turn("codex", "hello"),
      Story.when(Thread.send(t, "daily job", job("claude"))),
      Story.turnStarts(t, /daily job$/, { provider: claude }),
      Story.when(Thread.steer(t, "look at this too")),
      Story.call(claude.steerTurn, { threadId: t }),
      Story.succeed(claude.steerTurn),
      Story.emit(Provider.turnCompleted(t)),
      ...turn("codex", "carry on"),
      Story.projection(t, (p) => {
        assert.deepEqual(notices(p), [
          "Stopped: Daily report. This thread moved from Claude to Codex.",
          "Still running from Claude: npm run build",
        ]);
      }),
    );
  });

  describe.each([
    ["a crash", "startup"],
    ["a restart", "restart"],
  ] as const)("after %s", (_, trigger) => {
    /** A turn that ends while its own awaited command still runs. */
    const waits = (
      { story, t }: Pick<ReturnType<typeof chat>, "story" | "t">,
      provider: "codex" | "claude",
      text: string,
      sent: Parameters<typeof Thread.send>[2],
    ) => [
      Story.when(Thread.send(t, text, sent)),
      Story.turnStarts(t, new RegExp(`${text}$`), {
        provider: provider === "codex" ? story.providers.codex : story.providers.claude,
      }),
      Story.emit(
        Provider.backgroundTasks(t, [{ taskId: `${text} build`, kind: "command", awaited: true }]),
      ),
      Story.emit(Provider.turnCompleted(t)),
    ];
    /** The last run went on in the session that run `opened` opened. */
    const wentOnIn = (t: ThreadId, opened: number) =>
      Story.projection(t, ({ runs }) => {
        assert.equal(runs.at(-1)?.providerThreadId, runs[opened]?.providerThreadId);
      });

    it.effect.each(["claude", "codex"] as const)(
      "a job on %s goes on in its own session although somebody wrote since",
      (on) => {
        const c = chat(`${trigger}-job-${on}`);
        const { story, t, turn, created } = c;
        return story(
          created,
          ...turn("codex", "hello"),
          ...waits(c, on, "daily job", job(on)),
          ...turn("codex", "carry on"),
          Story.reconcile(trigger),
          Story.turnStarts(t, /daily job build/, {
            provider: on === "codex" ? story.providers.codex : story.providers.claude,
          }),
          wentOnIn(t, 1),
          Story.emit(Provider.turnCompleted(t)),
        );
      },
    );

    it.effect("the conversation goes on although a job ran since", () => {
      const c = chat(`${trigger}-chat`);
      const { story, t, turn, created } = c;
      return story(
        created,
        ...waits(c, "codex", "hello", model("codex")),
        ...turn("claude", "daily job", job("claude")),
        Story.reconcile(trigger),
        Story.turnStarts(t, /hello build/, { provider: story.providers.codex }),
        wentOnIn(t, 0),
        Story.emit(Provider.turnCompleted(t)),
      );
    });

    it.effect("a job and the conversation both go on, one after the other", () => {
      const c = chat(`${trigger}-both`);
      const { story, t, created } = c;
      return story(
        created,
        ...waits(c, "claude", "daily job", job("claude")),
        ...waits(c, "codex", "carry on", model("codex")),
        Story.reconcile(trigger),
        Story.turnStarts(t, /carry on build/, { provider: story.providers.codex }),
        Story.emit(Provider.turnCompleted(t)),
        Story.turnStarts(t, /daily job build/, { provider: story.providers.claude }),
        wentOnIn(t, 0),
        Story.emit(Provider.turnCompleted(t)),
      );
    });

    it.effect("a model picked without a message waits for the next message", () => {
      const c = chat(`${trigger}-picked-model`);
      const { story, t, created } = c;
      const { codex } = story.providers;
      const picked = { instanceId: ProviderInstanceId.make("codex"), model: "picked" };
      const picks = Story.projection(t, ({ thread }) =>
        assert.deepEqual(thread.modelSelection, picked),
      );
      return story(
        created,
        ...waits(c, "codex", "hello", model("codex")),
        Story.when(Thread.setModel(t, picked)),
        picks,
        Story.reconcile(trigger),
        Story.turnStarts(t, /hello build/, { provider: codex, model: "any" }),
        picks,
        Story.emit(Provider.turnCompleted(t)),
        Story.when(Thread.send(t, "next")),
        Story.turnStarts(t, /next$/, { provider: codex, model: "picked" }),
        Story.emit(Provider.turnCompleted(t)),
      );
    });

    it.effect("another provider cannot be picked while there is work to go on with", () => {
      const c = chat(`${trigger}-picked-provider`);
      const { story, t, created } = c;
      return story(
        created,
        ...waits(c, "codex", "hello", model("codex")),
        Story.when(Thread.switchProvider(t, model("claude").modelSelection)),
        Story.rejected("OrchestratorDispatchError", /still running background agents or commands/),
        Story.reconcile(trigger),
        Story.turnStarts(t, /hello build/, { provider: story.providers.codex }),
        Story.emit(Provider.turnCompleted(t)),
      );
    });

    it.effect("a conversation that went on elsewhere is not taken up again after a job", () => {
      const c = chat(`${trigger}-chat-moved`, { onlyClaudeHandsOver: true });
      const { story, t, turn, created } = c;
      return story(
        created,
        ...waits(c, "codex", "hello", model("codex")),
        ...turn("pi", "carry on"),
        ...turn("claude", "daily job", job("claude")),
        Story.reconcile(trigger),
        Story.runs(t, ["completed", "completed", "completed"]),
      );
    });
  });
});

describe("Spec: Who Answered Is Handed Over As Recorded", () => {
  const story = Story.make({
    name: "answers-handed-over",
    defaultModel: { instanceId: ProviderInstanceId.make("codex"), model: "any" },
    providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
  });
  const { codex, claude } = story.providers;
  const asker = ThreadId.make("thread:answering-agent");
  const agent = { createdBy: "agent", creationSource: "mcp" } as const;
  const byPerson = "user decided, for that action at that time only";
  const byAgent = "another agent or T3 Code, not the user";
  const unknown = "answer to a question; who gave it was not recorded";
  const responders = [
    { who: "web", by: { createdBy: "user", creationSource: "web" }, label: byPerson },
    { who: "mobile", by: { createdBy: "user", creationSource: "mobile" }, label: byPerson },
    { who: "an agent's thread", by: { ...agent, answeredBy: { threadId: asker } }, label: byAgent },
    { who: "a client without a thread", by: agent, label: byAgent },
    { who: "a row from before", by: {}, label: unknown },
  ] as const;
  it.effect.each(
    responders.flatMap((responder) => [
      { ...responder, sent: "as a message" as const },
      { ...responder, sent: "into the turn" as const },
    ]),
  )("an answer from $who, sent $sent", ({ who, by, label, sent }) => {
    const t = Thread.ref(`answer-${who.replaceAll(/\W+/gu, "-")}-${sent.replaceAll(" ", "-")}`);
    const line = new RegExp(
      `\\[Earlier: [^\\]]*; ${label}[^\\]]*\\]\\n(?:\\[T3 Code:[^\\]]*\\]\\n\\n)?(?:Question: )?Delete these\\?`,
      "gu",
    );
    /** Once, under its label, and never as the user's decision when it is not one. */
    const labelled = Object.assign(/go on$/u, {
      test: (text: string) =>
        (text.match(line)?.length ?? 0) === 1 &&
        text.split("Delete these?").length === 2 &&
        text.includes(byPerson) === (label === byPerson),
    });
    return story(
      Story.when(Thread.create(t)),
      Story.when(Thread.send(t, "clean up")),
      Story.turnStarts(t, /clean up$/, { provider: codex }),
      ...(sent === "as a message"
        ? [
            Story.emit(askToDelete(t)),
            Story.emit(Provider.turnCompleted(t)),
            Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" }, ...by })),
            Story.turnStarts(t, /Delete these\?\nYes$/, { provider: codex }),
          ]
        : [
            Story.emit(askToDelete(t, "ask", "Delete these?", "live")),
            Story.when(Thread.respond(t, "ask", { answers: { q: "Yes" }, ...by })),
            Story.call(codex.respondToRuntimeRequest, { threadId: t }),
            Story.succeed(codex.respondToRuntimeRequest),
            // The provider reports the card again from its own copy, which names nobody.
            Story.emit(askToDelete(t, "ask", "Delete these?", "card")),
          ]),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(
        Thread.send(t, "go on", {
          modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "any" },
        }),
      ),
      Story.call(codex.unloadThread, { threadId: t }),
      Story.succeed(codex.unloadThread),
      Story.turnStarts(t, labelled, { provider: claude }),
    );
  });

  it.effect("a handoff that was never sent does not bring back a run rewound since", () => {
    const t = Thread.ref("unsent-then-rewound");
    const cut = Story.make({
      name: "unsent-then-rewound",
      defaultModel: { instanceId: ProviderInstanceId.make("codex"), model: "any" },
      continueThreadsAfterServerUpdate: true,
      providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
    });
    const { codex: own, claude: other } = cut.providers;
    const on = (id: string) => ({
      modelSelection: { instanceId: ProviderInstanceId.make(id), model: "any" },
    });
    return cut(
      Story.when(Thread.create(t)),
      Story.when(Thread.send(t, "KEPT_PLAN")),
      Story.turnStarts(t, /KEPT_PLAN$/, { provider: own }),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "REWOUND_PLAN", on("claude"))),
      Story.call(own.unloadThread, { threadId: t }),
      Story.succeed(own.unloadThread),
      Story.turnStarts(t, /REWOUND_PLAN$/, { provider: other }),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "back", on("codex"))),
      Story.call(other.unloadThread, { threadId: t }),
      Story.succeed(other.unloadThread),
      Story.call(own.startTurn, { threadId: t, text: /REWOUND_PLAN[^]*back$/ }),
      Story.advance("1 second"),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.when(Thread.rollback(t, 1, { restoreFiles: false })),
      Story.call(own.rollbackThread, { threadId: t }),
      Story.succeed(own.rollbackThread),
      Story.when(Thread.send(t, "after the rewind", on("codex"))),
      Story.turnStarts(t, /^(?![^]*REWOUND_PLAN)[^]*after the rewind$/u, { provider: own }),
    );
  });
});

describe("Spec: Only A Turn Moves The Conversation", () => {
  const model = (instanceId: string) => ({
    modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model: "any" },
  });
  const dev = [{ taskId: "dev", kind: "command" }] as const;
  const chat = (name: string, options: { readonly quiet?: boolean } = {}) => {
    const stays = {
      capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
      ...(options.quiet
        ? { idleTimeoutMs: 60_000 }
        : {
            backgroundTasksEndWithProcess: true as const,
            hasPendingBackgroundWork: Effect.succeed(true),
          }),
    } as const;
    const story = Story.make({
      name,
      defaultModel: model("codex").modelSelection,
      providers: {
        codex: { driver: "codex", ...stays },
        pi: { driver: "pi", ...stays },
      },
    });
    const t = Thread.ref(name);
    const { codex, pi } = story.providers;
    /** A turn that ends while a command of its session still runs. */
    const turn = (
      provider: "codex" | "pi",
      text: string,
      ends: "" | "compacted" = "",
      leaves: Parameters<typeof Provider.backgroundTasks>[1] = provider === "codex" ? dev : [],
    ) => [
      Story.when(Thread.send(t, text, model(provider))),
      Story.turnStarts(t, new RegExp(`${text}$`), { provider: provider === "codex" ? codex : pi }),
      ...(leaves.length === 0 ? [] : [Story.emit(Provider.backgroundTasks(t, leaves))]),
      ...(ends === "compacted"
        ? [
            Story.emit(
              Provider.turnItem(t, {
                id: `compaction-${text}`,
                type: "compaction",
                driver: ProviderDriverKind.make(provider),
                status: "completed",
              }),
            ),
          ]
        : []),
      Story.emit(Provider.assistantMessage(t, `ANSWER_${text}`)),
      Story.emit(Provider.turnCompleted(t)),
    ];
    return { story, t, turn, codex, pi, created: Story.when(Thread.create(t)) };
  };
  it.effect.each(["starts at once", "waited in the queue"] as const)(
    "a session that ran without what it missed gets exactly that with the next message, which %s",
    (path) => {
      const queued = path === "waited in the queue";
      const { story, t, turn, codex, created } = chat(`net-${queued}`);
      return story(
        created,
        ...turn("codex", "one"),
        ...turn("pi", "two"),
        ...turn("pi", "three"),
        // Its own command ends, and it takes a turn without a word of what happened since.
        Story.when(Thread.wake(t, "it ended", ProviderInstanceId.make("codex"))),
        Story.turnStarts(t, /^(?![\s\S]*ANSWER_)[\s\S]*it ended$/, { provider: codex }),
        ...(queued ? [Story.when(Thread.queue(t, "back", model("codex")))] : []),
        Story.emit(Provider.turnCompleted(t)),
        ...(queued ? [] : [Story.when(Thread.send(t, "back", model("codex")))]),
        Story.turnStarts(
          t,
          /^(?![\s\S]*ANSWER_one)[\s\S]*ANSWER_two[\s\S]*ANSWER_three[\s\S]*back$/,
          { provider: codex },
        ),
        Story.projection(t, ({ runs }) => {
          assert.equal(runs[4]?.providerThreadId, runs[0]?.providerThreadId);
        }),
        Story.emit(Provider.turnCompleted(t)),
        // Once.
        Story.when(Thread.send(t, "and on", model("codex"))),
        Story.turnStarts(t, /^(?![\s\S]*ANSWER_)[\s\S]*and on$/, { provider: codex }),
      );
    },
  );

  it.effect(
    "a compaction that moves a session to a new native id leaves the chat where it is",
    () => {
      const { story, t, turn, codex, created } = chat("pointer-compacted-copy");
      const report = Provider.backgroundTasks(t, dev);
      return story(
        created,
        ...turn("codex", "one"),
        ...turn("pi", "two"),
        Story.when(Thread.send(t, "back", model("codex"))),
        Story.turnStarts(t, /ANSWER_two[\s\S]*back$/, { provider: codex }),
        Story.emit(Provider.backgroundTasks(t, [...dev, { taskId: "watch", kind: "monitor" }])),
        Story.emit(Provider.turnCompleted(t)),
        // No run starts: the session's own row gets the id of its compacted copy.
        Story.emit({
          ...report,
          build: (turnOf, ctx) =>
            Effect.map(report.build(turnOf, ctx), (built) => ({
              ...built,
              events: built.events.map((event) =>
                event.type === "provider_thread.updated" &&
                event.providerThread.nativeThreadRef !== null
                  ? {
                      ...event,
                      providerThread: {
                        ...event.providerThread,
                        nativeThreadRef: {
                          ...event.providerThread.nativeThreadRef,
                          nativeId: "compacted-copy",
                        },
                      },
                    }
                  : event,
              ),
            })),
        }),
        Story.when(Thread.send(t, "and on")),
        Story.call(codex.startTurn, { threadId: t, text: /^(?![\s\S]*ANSWER_)[\s\S]*and on$/ }),
        Story.succeed(codex.startTurn),
        Story.projection(t, (p) => {
          assert.equal(p.runs[3]?.providerThreadId, p.runs[0]?.providerThreadId);
          const row = p.providerThreads.find(({ id }) => id === p.runs[3]?.providerThreadId);
          assert.equal(row?.nativeThreadRef?.nativeId, "compacted-copy");
        }),
      );
    },
  );

  it.effect("a restart before the prompt goes out does not count what was left out twice", () => {
    const t = Thread.ref("net-cut-by-restart");
    const restarting = Story.make({
      name: "net-cut-by-restart",
      defaultModel: model("codex").modelSelection,
      continueThreadsAfterServerUpdate: true,
      providers: {
        codex: {
          driver: "codex",
          capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
        },
        pi: {
          driver: "pi",
          capabilities: { sessions: { supportsMultipleProviderThreadsPerSession: false } },
        },
      },
    });
    const { codex, pi } = restarting.providers;
    const replies = 40;
    /** Every reply is either in the block or in its count, and none is in it twice. */
    const complete = Object.assign(/first this$/u, {
      test: (text: string) => {
        const kept = Array.from(text.matchAll(/REPLY_(\d+)_/gu), ([, n]) => n);
        const left = Number(/LEFT OUT: (\d+) assistant texts/u.exec(text)?.[1] ?? 0);
        return (
          text.endsWith("first this") &&
          left > 0 &&
          new Set(kept).size === kept.length &&
          kept.length + left === replies
        );
      },
    });
    return restarting(
      Story.when(Thread.create(t)),
      Story.when(Thread.send(t, "one")),
      Story.turnStarts(t, /one$/, { provider: codex }),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "two", model("pi"))),
      Story.turnStarts(t, /two$/, { provider: pi }),
      ...Array.from({ length: replies }, (_, n) =>
        Story.emit(Provider.assistantMessage(t, `REPLY_${n}_ ${"x".repeat(3_000)}`)),
      ),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "back", model("codex"))),
      Story.call(codex.startTurn, { threadId: t, text: /back$/ }),
      Story.advance("1 second"),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      Story.when(Thread.send(t, "first this", model("codex"))),
      Story.turnStarts(t, complete, { provider: codex }),
    );
  });

  it.effect("a picture nobody answered goes along although the session answered since", () => {
    const { story, t, turn, codex, pi, created } = chat("net-picture-gap");
    const picture = ChatFileAttachment.make({
      type: "file",
      id: ChatAttachmentId.make("missed-picture"),
      name: "picture.png",
      mimeType: "image/png",
      sizeBytes: 10,
    });
    return story(
      created,
      ...turn("codex", "one"),
      Story.when(Thread.send(t, "look", { ...model("pi"), attachments: [picture] })),
      Story.turnStarts(t, /look$/, { provider: pi }),
      Story.emit(Provider.turnFailed(t, { message: "429", class: "usage_limit" })),
      Story.when(Thread.wake(t, "it ended", ProviderInstanceId.make("codex"))),
      Story.turnStarts(t, /it ended$/, { provider: codex }),
      Story.emit(Provider.turnCompleted(t)),
      Story.when(Thread.send(t, "again", model("pi"))),
      Story.turnStarts(t, /again$/, { provider: pi }),
      Story.emit(Provider.turnFailed(t, { message: "429", class: "usage_limit" })),
      Story.when(Thread.send(t, "back", model("codex"))),
      Story.call(codex.startTurn, { threadId: t, text: /back$/, attachments: ["picture.png"] }),
      Story.succeed(codex.startTurn),
    );
  });

  const none = /^(?![\s\S]*ANSWER_)[\s\S]*again$/;
  it.effect.each([
    { after: "its turn was stopped", arrives: none },
    { after: "a restart cut its turn", arrives: none },
    { after: "its turn never started", arrives: /ANSWER_two[\s\S]*again$/ },
  ] as const)(
    "what a session missed comes again only if the model never got it: after $after",
    ({ after, arrives }) => {
      const { story, t, turn, codex, created } = chat(`once-${after.replaceAll(" ", "-")}`);
      const starts = Story.call(codex.startTurn, { threadId: t, text: /ANSWER_two[\s\S]*back$/ });
      return story(
        created,
        ...turn("codex", "one"),
        ...turn("pi", "two"),
        Story.when(Thread.send(t, "back", model("codex"))),
        ...(after === "its turn never started"
          ? [starts, Story.fail(codex.startTurn, Provider.startError("It did not answer."))]
          : [
              Story.turnStarts(t, /ANSWER_two[\s\S]*back$/, { provider: codex }),
              ...(after === "its turn was stopped"
                ? [Story.emit(Provider.turnInterrupted(t))]
                : [
                    Story.reconcile("startup"),
                    Story.turnStarts(t, /^(?![\s\S]*ANSWER_)/, { provider: codex }),
                    Story.emit(Provider.turnCompleted(t)),
                  ]),
            ]),
        Story.when(Thread.send(t, "again", model("codex"))),
        Story.turnStarts(t, arrives, { provider: codex }),
      );
    },
  );

  it.effect.each([{ kind: "fork" }, { kind: "side chat" }] as const)(
    "a $kind does not get the history it inherits a second time",
    ({ kind }) => {
      const { story, t, turn, codex, created } = chat(`net-${kind.replace(" ", "-")}`);
      const copy = Thread.ref(`net-${kind.replace(" ", "-")}-copy`);
      return story(
        created,
        ...turn("codex", "one"),
        ...turn("pi", "two"),
        ...turn("codex", "three"),
        Story.when(Thread.fork(t, copy, { sideChat: kind === "side chat" })),
        Story.when(Thread.send(copy, "go")),
        Story.call(codex.forkThread, { threadId: copy }),
        Story.succeed(codex.forkThread),
        Story.turnStarts(copy, /^(?![\s\S]*ANSWER_two[\s\S]*ANSWER_two)[\s\S]*go$/, {
          provider: codex,
        }),
        Story.emit(Provider.turnCompleted(copy)),
        Story.when(Thread.send(copy, "and on")),
        Story.turnStarts(copy, /^(?![\s\S]*ANSWER_)[\s\S]*and on$/, { provider: codex }),
      );
    },
  );

  it.effect.each(["a late report", "a restart after a quiet night"] as const)(
    "an older session of the same provider does not get the next message after %s",
    (why) => {
      const late = why === "a late report";
      const { story, t, turn, codex, created } = chat(`pointer-same-${late}`, { quiet: !late });
      return story(
        created,
        ...turn("codex", "one"),
        // Compacted past, the first session is not taken up again, so coming back opens a second.
        ...turn("pi", "two", "compacted"),
        ...turn("codex", "three", "", []),
        Story.projection(t, ({ runs }) => {
          assert.notEqual(runs[2]?.providerThreadId, runs[0]?.providerThreadId);
        }),
        ...(late
          ? [Story.emit(Provider.fromReplacedSession(Provider.backgroundTasks(t, []), 2))]
          : // Every session is closed by now, and only the first one's list is left to clean up.
            [Story.advance("5 minutes"), Story.reconcile("startup")]),
        Story.when(Thread.send(t, "four")),
        Story.turnStarts(t, /^(?![\s\S]*ANSWER_)[\s\S]*four$/, { provider: codex }),
        Story.projection(t, ({ runs }) => {
          assert.equal(runs[3]?.providerThreadId, runs[2]?.providerThreadId);
        }),
      );
    },
  );

  const reports = {
    "a late report": (t: ThreadId) =>
      Story.emit(Provider.fromReplacedSession(Provider.backgroundTasks(t, []))),
    "a restart": () => Story.reconcile("startup"),
  } as const;

  describe.each(Object.keys(reports) as Array<keyof typeof reports>)(
    "%s of an old session",
    (why) => {
      const slug = why.replaceAll(" ", "-");

      it.effect("on another provider leaves the next message where the conversation is", () => {
        const { story, t, turn, pi, created } = chat(`pointer-other-${slug}`);
        return story(
          created,
          ...turn("codex", "one"),
          ...turn("pi", "two"),
          reports[why](t),
          Story.when(Thread.send(t, "three")),
          Story.turnStarts(t, /^(?![\s\S]*ANSWER_)[\s\S]*three$/, { provider: pi }),
          Story.projection(t, ({ runs }) => {
            assert.equal(runs[2]?.providerThreadId, runs[1]?.providerThreadId);
          }),
        );
      });

      it.effect("does not hide what it missed when a person goes back to it", () => {
        const { story, t, turn, codex, created } = chat(`pointer-back-${slug}`);
        return story(
          created,
          ...turn("codex", "one"),
          ...turn("pi", "two"),
          reports[why](t),
          Story.when(Thread.send(t, "three", model("codex"))),
          Story.turnStarts(t, /ANSWER_two[\s\S]*three$/, { provider: codex }),
        );
      });
    },
  );
});

describe("Spec: Turn Lifecycle, Runtime Requests & Provider Switch", () => {
  const story = Story.make({
    name: "turn-lifecycle",
    providers: {
      codex: { driver: "codex" },
      claude: { driver: "claudeAgent" },
    },
  });
  const { codex, claude } = story.providers;

  it.effect("routes the next turn to the new provider after provider.switch", () => {
    const t1 = Thread.ref("provider-switch");
    const claudeModel = {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-sonnet-4-6",
    };
    return story(
      Story.runningTurn(t1, "start on codex"),
      Story.emit(Provider.assistantMessage(t1, "Codex reply")),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed"]),

      // Switch thread to Claude: old Codex thread unloads, then the next turn routes to Claude.
      Story.when(Thread.switchProvider(t1, claudeModel)),
      Story.when(Thread.send(t1, "continue on claude")),
      Story.call(codex.unloadThread, { threadId: t1 }),
      Story.succeed(codex.unloadThread),

      // Specifically assert Claude (and NOT Codex) receives the new turn with handoff context.
      Story.turnStarts(t1, /continue on claude/, { provider: claude, model: "claude-sonnet-4-6" }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed"]),
    );
  });
});

/**
 * High-consequence regression guards migrated from legacy ProviderSwitch & ThreadFork suites.
 */
describe("Regressions: Provider Switch & Fork Recovery", () => {
  const codexModel = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  };
  const claudeModel = {
    instanceId: ProviderInstanceId.make("claude"),
    model: "claude-sonnet-4-6",
  };

  const story = Story.make({
    name: "provider-switch-fork-regressions",
    defaultModel: codexModel,
    providers: {
      codex: { driver: "codex" },
      claude: { driver: "claudeAgent" },
    },
  });
  const { codex, claude } = story.providers;

  it.effect(
    "[PR #40670] preserves handoff context on the next turn when the first switched turn fails",
    () => {
      const t1 = Thread.ref("failed-first-handoff");
      return story(
        Story.runningTurn(t1, "analyze bug"),
        Story.emit(Provider.assistantMessage(t1, "ROOT_CAUSE_XYZ")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "fix xyz")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),

        // First Claude turn fails before the provider accepts the prompt.
        Story.call(claude.startTurn, { threadId: t1, text: /ROOT_CAUSE_XYZ[\s\S]*fix xyz/ }),
        Story.fail(
          claude.startTurn,
          Provider.startError("rate limit exceeded", { refusedBeforePrompt: true }),
        ),
        Story.runs(t1, ["completed", "failed"]),

        // Retry on Claude still receives the Codex handoff context.
        Story.when(Thread.send(t1, "retry fix xyz")),
        Story.turnStarts(t1, /ROOT_CAUSE_XYZ[\s\S]*retry fix xyz/, { provider: claude }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "failed", "completed"]),
      );
    },
  );

  it.effect(
    "[#22748] does not corrupt an active run when provider.switch is sent while a turn is running",
    () => {
      const t1 = Thread.ref("switch-while-running");
      return story(
        Story.runningTurn(t1, "still working on codex"),

        // Switching while a run is active is rejected rather than corrupting the live session.
        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.rejected("OrchestratorProviderSelectionBusyError"),

        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed"]),
      );
    },
  );

  it.effect(
    "[#58695] a provider another one compacted past starts a new session from the full handoff",
    () => {
      const t1 = Thread.ref("switch-back-after-compaction");
      return story(
        Story.runningTurn(t1, "read the big file"),
        Story.emit(Provider.assistantMessage(t1, "CODEX_FIRST_ANSWER")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "continue on claude")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /CODEX_FIRST_ANSWER[\s\S]*continue on claude/, { provider: claude }),
        Story.emit(
          Provider.turnItem(t1, {
            id: "compaction-claude",
            type: "compaction",
            driver: ProviderDriverKind.make("claudeAgent"),
            status: "completed",
          }),
        ),
        Story.emit(Provider.assistantMessage(t1, "CLAUDE_AFTER_COMPACTION")),
        Story.emit(Provider.turnCompleted(t1)),

        // Codex's own session still holds what Claude compacted away, so it is not resumed.
        Story.when(Thread.switchProvider(t1, codexModel)),
        Story.when(Thread.send(t1, "back on codex")),
        Story.call(claude.unloadThread, { threadId: t1 }),
        Story.succeed(claude.unloadThread),
        Story.turnStarts(
          t1,
          /CODEX_FIRST_ANSWER[\s\S]*CLAUDE_AFTER_COMPACTION[\s\S]*back on codex/,
          {
            provider: codex,
          },
        ),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          const runs = p.runs.toSorted((left, right) => left.ordinal - right.ordinal);
          assert.notEqual(runs[2]?.providerThreadId, runs[0]?.providerThreadId);
          assert.equal(p.contextHandoffs.at(-1)?.strategy, "full_thread_summary");
        }),
      );
    },
  );

  it.effect(
    "[#58695] a compaction inside a fresh-session schedule run leaves the other provider's session resumable",
    () => {
      const t1 = Thread.ref("scheduled-compaction-switch-back");
      return story(
        Story.runningTurn(t1, "read the big file"),
        Story.emit(Provider.assistantMessage(t1, "CODEX_FIRST_ANSWER")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "continue on claude")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /CODEX_FIRST_ANSWER[\s\S]*continue on claude/, { provider: claude }),
        Story.emit(Provider.assistantMessage(t1, "CLAUDE_ANSWER")),
        Story.emit(Provider.turnCompleted(t1)),

        // The schedule's side conversation compacts; neither ordinary session did.
        Story.when(
          Thread.send(t1, "Check the build", {
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("task:build"),
          }),
        ),
        Story.turnStarts(t1, /Check the build/, { provider: claude }),
        Story.emit(
          Provider.turnItem(t1, {
            id: "compaction-scheduled",
            type: "compaction",
            driver: ProviderDriverKind.make("claudeAgent"),
            status: "completed",
          }),
        ),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.switchProvider(t1, codexModel)),
        Story.when(Thread.send(t1, "back on codex")),
        Story.call(claude.unloadThread, { threadId: t1 }),
        Story.succeed(claude.unloadThread),
        Story.call(claude.unloadThread, { threadId: t1 }),
        Story.succeed(claude.unloadThread),
        Story.turnStarts(t1, /back on codex/, { provider: codex }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          const runs = p.runs.toSorted((left, right) => left.ordinal - right.ordinal);
          assert.equal(runs[3]?.providerThreadId, runs[0]?.providerThreadId);
        }),
      );
    },
  );

  it.effect(
    "[#58695] queued turns reserved before and after another provider's compaction share one new session",
    () => {
      const t1 = Thread.ref("queued-across-compaction");
      return story(
        Story.runningTurn(t1, "first on codex"),
        Story.emit(Provider.assistantMessage(t1, "CODEX_FIRST_ANSWER")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.switchProvider(t1, claudeModel)),
        Story.when(Thread.send(t1, "long claude turn")),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(t1, /long claude turn/, { provider: claude }),

        // Reserved on Codex's old session, then Claude compacts, then a second Codex turn queues.
        Story.when(Thread.queue(t1, "remember code 7319", { modelSelection: codexModel })),
        Story.emit(
          Provider.turnItem(t1, {
            id: "compaction-claude",
            type: "compaction",
            driver: ProviderDriverKind.make("claudeAgent"),
            status: "completed",
          }),
        ),
        Story.when(Thread.queue(t1, "what was the code", { modelSelection: codexModel })),
        Story.emit(Provider.assistantMessage(t1, "CLAUDE_AFTER_COMPACTION")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.call(claude.unloadThread, { threadId: t1 }),
        Story.succeed(claude.unloadThread),
        Story.turnStarts(
          t1,
          /CODEX_FIRST_ANSWER[\s\S]*CLAUDE_AFTER_COMPACTION[\s\S]*remember code 7319/,
          {
            provider: codex,
          },
        ),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "what was the code", { provider: codex }),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          const runs = p.runs.toSorted((left, right) => left.ordinal - right.ordinal);
          assert.notEqual(runs[2]?.providerThreadId, runs[0]?.providerThreadId);
          assert.equal(runs[3]?.providerThreadId, runs[2]?.providerThreadId);
          assert.lengthOf(
            p.contextHandoffs.filter((handoff) => handoff.targetRunId === runs[3]?.id),
            0,
          );
        }),
      );
    },
  );

  it.effect(
    "preserves inherited parent history and side-chat context across provider switches, parent rewinds, dropped prompts, forks, and /clear",
    () => {
      const parent = Thread.ref("side-chat-switch-parent");
      const side = Thread.ref("side-chat-switch-child");
      const promoted = Thread.ref("side-chat-switch-promoted");
      return story(
        Story.runningTurn(parent, "gather constraints"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_DECISION_ALPHA")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.send(parent, "second parent step")),
        Story.turnStarts(parent, "second parent step"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_TURN_TWO")),
        Story.emit(Provider.turnCompleted(parent)),

        // Side chat forks natively on Codex and keeps parent rows out of its own timeline.
        Story.when(Thread.fork(parent, side, { sideChat: true })),
        Story.when(Thread.send(side, "check side detail")),
        Story.call(codex.forkThread, { threadId: side }),
        Story.succeed(codex.forkThread),
        Story.turnStarts(
          side,
          /You are in a side chat beside the main thread\.[\s\S]*check side detail/,
        ),
        Story.emit(Provider.assistantMessage(side, "SIDE_ANSWER_BETA")),
        Story.emit(Provider.turnCompleted(side)),
        Story.projection(side, (p) => {
          assert.isFalse(p.visibleTurnItems.some((row) => row.visibility === "inherited"));
        }),

        // Rewinding the parent after the side chat forked must not drop the inherited parent run.
        Story.when(Thread.rollback(parent, 1, { restoreFiles: false })),
        Story.call(codex.rollbackThread, { threadId: parent }),
        Story.succeed(codex.rollbackThread),

        // A scheduled fresh-session run must not act as a /clear boundary or block side-chat
        // handoff redelivery when the side chat later switches providers.
        Story.when(
          Thread.send(side, "scheduled side check", {
            freshContext: true,
            scheduledTaskId: ScheduledTaskId.make("task:side-check"),
          }),
        ),
        Story.turnStarts(side, /scheduled side check/),
        Story.emit(Provider.assistantMessage(side, "SCHEDULED_SIDE_OK")),
        Story.emit(Provider.turnCompleted(side)),

        // Switching the side chat to Claude defers side-chat framing across a leading slash command
        // and hands over parent history, side chat turns, and framing on the first real prompt.
        Story.when(Thread.switchProvider(side, claudeModel)),
        Story.when(Thread.send(side, "/status")),
        Story.call(codex.unloadThread, { threadId: side }),
        Story.succeed(codex.unloadThread),
        Story.call(codex.unloadThread, { threadId: side }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(side, "/status", { provider: claude }),
        Story.emit(Provider.turnCompleted(side)),
        Story.projection(side, (p) => {
          const manual = p.contextHandoffs.find((h) => h.strategy === "manual_context");
          assert.isDefined(manual);
          assert.isUndefined(manual!.delivery);
        }),

        Story.when(Thread.send(side, "follow up on claude")),
        Story.turnStarts(
          side,
          /PARENT_DECISION_ALPHA[\s\S]*PARENT_TURN_TWO[\s\S]*SIDE_ANSWER_BETA[\s\S]*You are in a side chat beside the main thread\.[\s\S]*follow up on claude/,
          { provider: claude },
        ),
        // Dropping the switched prompt restores the side-chat context as pending for the next turn.
        Story.emit(Provider.turnInterrupted(side, { promptDropped: true })),
        Story.projection(side, (p) => {
          const manual = p.contextHandoffs.find((h) => h.strategy === "manual_context");
          assert.isDefined(manual);
          assert.isUndefined(manual!.delivery);
        }),

        Story.when(Thread.send(side, "retry on claude")),
        Story.turnStarts(
          side,
          /PARENT_DECISION_ALPHA[\s\S]*PARENT_TURN_TWO[\s\S]*SIDE_ANSWER_BETA[\s\S]*You are in a side chat beside the main thread\.[\s\S]*retry on claude/,
          { provider: claude },
        ),
        Story.emit(Provider.turnCompleted(side)),

        // Forking the side chat into a regular thread on another provider also keeps parent history.
        Story.when(Thread.fork(side, promoted, { title: "Promoted side chat" })),
        Story.when(Thread.switchProvider(promoted, codexModel)),
        Story.when(Thread.send(promoted, "continue as main thread")),
        Story.turnStarts(
          promoted,
          /PARENT_DECISION_ALPHA[\s\S]*PARENT_TURN_TWO[\s\S]*SIDE_ANSWER_BETA[\s\S]*continue as main thread/,
          { provider: codex },
        ),
        Story.emit(Provider.turnCompleted(promoted)),

        // /clear retires the active side-chat handoff so fresh context starts cleanly.
        Story.when(Thread.send(side, "fresh start", { freshContext: true })),
        Story.turnStarts(side, "fresh start", { provider: claude }),
        Story.emit(Provider.turnCompleted(side)),
        Story.projection(side, (p) => {
          const manual = p.contextHandoffs.find((h) => h.strategy === "manual_context");
          assert.equal(manual?.status, "superseded");
        }),
      );
    },
  );

  it.effect(
    "preserves inherited parent history when a natively forked side chat rewinds all local turns before switching providers",
    () => {
      const parent = Thread.ref("side-chat-rewind-switch-parent");
      const side = Thread.ref("side-chat-rewind-switch-child");
      return story(
        Story.runningTurn(parent, "gather constraints"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_DECISION_ALPHA")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, side, { sideChat: true })),
        Story.when(Thread.send(side, "first side question")),
        Story.call(codex.forkThread, { threadId: side }),
        Story.succeed(codex.forkThread),
        Story.turnStarts(
          side,
          /You are in a side chat beside the main thread\.[\s\S]*first side question/,
        ),
        Story.emit(Provider.assistantMessage(side, "SIDE_ANSWER_ROLLED_BACK")),
        Story.emit(Provider.turnCompleted(side)),

        // Rewinding the first side-chat message leaves zero non-rolled-back local runs.
        Story.when(Thread.rollback(side, 0, { restoreFiles: false })),
        Story.call(codex.rollbackThread, { threadId: side }),
        Story.succeed(codex.rollbackThread),

        // Switching providers before re-sending must still hand over parent history and side-chat
        // framing without replaying the rolled-back local turn.
        Story.when(Thread.switchProvider(side, claudeModel)),
        Story.when(Thread.send(side, "edited first question on claude")),
        Story.call(codex.unloadThread, { threadId: side }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(
          side,
          /^(?![\s\S]*SIDE_ANSWER_ROLLED_BACK)[\s\S]*PARENT_DECISION_ALPHA[\s\S]*You are in a side chat beside the main thread\.[\s\S]*edited first question on claude/,
          { provider: claude },
        ),
        Story.emit(Provider.turnCompleted(side)),
      );
    },
  );

  it.effect(
    "preserves inherited parent history when a queued explicit-model provider switch starts after rewinding all local side-chat turns",
    () => {
      const parent = Thread.ref("side-chat-queued-rewind-parent");
      const side = Thread.ref("side-chat-queued-rewind-child");
      return story(
        Story.runningTurn(parent, "gather constraints"),
        Story.emit(Provider.assistantMessage(parent, "PARENT_DECISION_ALPHA")),
        Story.emit(Provider.turnCompleted(parent)),

        Story.when(Thread.fork(parent, side, { sideChat: true })),
        Story.when(Thread.send(side, "first side question")),
        Story.call(codex.forkThread, { threadId: side }),
        Story.succeed(codex.forkThread),
        Story.turnStarts(
          side,
          /You are in a side chat beside the main thread\.[\s\S]*first side question/,
        ),

        // Queue a follow-up with an explicit Claude model selection while Codex is still running.
        Story.when(
          Thread.queue(side, "queued explicit claude question", { modelSelection: claudeModel }),
        ),

        // Stop Codex (holding the queue) and rewind all local turns, leaving the explicit-model
        // queued run intact.
        Story.when(Thread.stop(side)),
        Story.call(codex.interruptTurn, { threadId: side }),
        Story.succeed(codex.interruptTurn),
        Story.emit(Provider.turnInterrupted(side)),
        Story.when(Thread.rollback(side, 0, { restoreFiles: false })),
        Story.call(codex.rollbackThread, { threadId: side }),
        Story.succeed(codex.rollbackThread),

        // Starting the held explicit-model queued run must still hand over inherited parent history
        // and side-chat framing.
        Story.when(Thread.startQueued(side)),
        Story.call(codex.unloadThread, { threadId: side }),
        Story.succeed(codex.unloadThread),
        Story.turnStarts(
          side,
          /PARENT_DECISION_ALPHA[\s\S]*You are in a side chat beside the main thread\.[\s\S]*queued explicit claude question/,
          { provider: claude },
        ),
        Story.emit(Provider.turnCompleted(side)),
      );
    },
  );

  it.effect(
    "[#65641] a grouped command runs bare and leaves history and files for the next prompt",
    () => {
      const command = Thread.ref("grouped-command-handoff");
      const path = Thread.ref("path-prompt-handoff");
      const removed = Thread.ref("removed-command-handoff");
      const withFile = Thread.ref("grouped-command-with-file");
      const steered = Thread.ref("grouped-command-with-startup-steer");
      const dropped = Thread.ref("dropped-file-before-command");
      const switched = Thread.ref("dropped-file-before-switch");
      const withCommands = Story.make({
        name: "provider-switch-grouped-commands",
        defaultModel: codexModel,
        providers: {
          codex: { driver: "opencode", commands: ["git/hello"] },
          claude: { driver: "claudeAgent", commands: ["git/hello"], scriptEnsureThread: true },
        },
      });
      // `git/removed` is still in T3 Code's cached list, but the provider no longer has it.
      const cachedCommands = Effect.provideServiceEffect(
        ProviderRegistry.ProviderRegistry,
        Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
          ...registry,
          getProviders: Effect.succeed(
            [codexModel, claudeModel].map(({ instanceId }) => ({
              instanceId,
              driver: ProviderDriverKind.make("opencode"),
              enabled: true,
              installed: true,
              version: null,
              status: "ready" as const,
              auth: { status: "authenticated" as const },
              checkedAt: "2026-12-25T00:00:00.000Z",
              models: [],
              slashCommands: [{ name: "git/hello" }, { name: "git/removed" }],
              skills: [],
            })),
          ),
        })).pipe(Effect.provide(ProviderRegistry.layerEmpty)),
      );
      const switchToClaude = (
        thread: ThreadId,
        text: string,
        options: {
          readonly attachments?: ReadonlyArray<typeof recording>;
          readonly steer?: string;
        } = {},
      ) => [
        Story.when(Thread.switchProvider(thread, claudeModel)),
        Story.when(
          Thread.send(
            thread,
            text,
            options.attachments === undefined ? {} : { attachments: options.attachments },
          ),
        ),
        Story.call(codex.unloadThread, { threadId: thread }),
        Story.succeed(codex.unloadThread),
        Story.call(claude.ensureThread, { threadId: thread }),
        ...(options.steer === undefined ? [] : [Story.when(Thread.steer(thread, options.steer))]),
        Story.succeed(claude.ensureThread),
      ];
      const turn = (
        thread: ThreadId,
        provider: typeof codex,
        prompt: { readonly text?: string | RegExp; readonly attachments?: ReadonlyArray<string> },
      ) =>
        [
          Story.call(provider.startTurn, { threadId: thread, ...prompt }),
          Story.succeed(provider.startTurn),
          Story.emit(Provider.turnRunning(thread)),
          Story.emit(Provider.turnCompleted(thread)),
        ] as const;
      const reviewed = (thread: ThreadId) =>
        [
          Story.runningTurn(thread, "Review the release plan"),
          Story.emit(Provider.assistantMessage(thread, "Ship the cache fix first.")),
          Story.emit(Provider.turnCompleted(thread)),
        ] as const;
      const droppedRecording = (thread: ThreadId) =>
        [
          Story.when(Thread.create(thread)),
          Story.when(Thread.send(thread, "", { attachments: [recording] })),
          Story.turnStarts(thread, ""),
          Story.emit(Provider.turnInterrupted(thread, { promptDropped: true })),
          Story.when(Thread.send(thread, "/git/hello WORLD")),
          ...turn(thread, codex, { text: "/git/hello WORLD", attachments: [] }),
        ] as const;
      return withCommands(
        ...reviewed(command),
        ...switchToClaude(command, "/git/hello WORLD"),
        ...turn(command, claude, { text: "/git/hello WORLD" }),
        Story.when(Thread.send(command, "What changed?")),
        ...turn(command, claude, { text: /Ship the cache fix first\.[\s\S]*What changed\?$/ }),
        Story.when(Thread.send(command, "Thanks")),
        ...turn(command, claude, { text: "Thanks" }),

        // None of these can run as a command without losing something, so each takes the history.
        ...reviewed(path),
        ...switchToClaude(path, "/etc/hosts looks wrong"),
        ...turn(path, claude, {
          text: /Ship the cache fix first\.[\s\S]*\/etc\/hosts looks wrong$/,
        }),
        Story.when(Thread.send(path, "Thanks")),
        ...turn(path, claude, { text: "Thanks" }),
        ...reviewed(removed),
        ...switchToClaude(removed, "/git/removed WORLD"),
        ...turn(removed, claude, {
          text: /Ship the cache fix first\.[\s\S]*\/git\/removed WORLD$/,
        }),
        Story.when(Thread.send(removed, "Thanks")),
        ...turn(removed, claude, { text: "Thanks" }),
        ...reviewed(withFile),
        ...switchToClaude(withFile, "/git/hello WORLD", { attachments: [recording] }),
        ...turn(withFile, claude, {
          text: /Ship the cache fix first\.[\s\S]*\/git\/hello WORLD$/,
          attachments: ["recording.wav"],
        }),
        ...reviewed(steered),
        ...switchToClaude(steered, "/git/hello WORLD", { steer: "Also check the new files" }),
        ...turn(steered, claude, {
          text: /Ship the cache fix first\.[\s\S]*\/git\/hello WORLD\s+Also check the new files$/,
        }),

        ...droppedRecording(dropped),
        Story.when(Thread.send(dropped, "continue")),
        ...turn(dropped, codex, { attachments: ["recording.wav"] }),
        Story.when(Thread.send(dropped, "Thanks")),
        ...turn(dropped, codex, { text: "Thanks", attachments: [] }),

        ...droppedRecording(switched),
        ...switchToClaude(switched, "continue"),
        ...turn(switched, claude, { attachments: ["recording.wav"] }),
      ).pipe(cachedCommands);
    },
  );
});
