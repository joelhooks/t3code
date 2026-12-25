import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const threadId = ThreadId.make("thread");
const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");

/** The database file and the agents, which outlive a server. Each `server` call is one lifetime. */
const makeWorldWith = Effect.fnUntraced(function* (
  settings: { readonly responseStreamingMode?: "turn" | "paragraph" } = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-last-output-" });
  const databasePath = path.join(home, "statev2.sqlite");
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  const prompts = yield* Queue.unbounded<McpToolkitSupport.ScriptedStartedTurn>();
  /** Items that the server took from the agent and handed to its turn. */
  const delivered = yield* Queue.unbounded<string>();
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver,
    model: "gpt-5",
    cwd: home,
    capabilities: CodexProviderCapabilities,
    turns,
  });
  const layerAdapters = ProviderAdapterRegistry.layerFromAdapters([
    {
      ...adapter,
      openSession: (input) =>
        adapter.openSession(input).pipe(
          Effect.map((session) => ({
            ...session,
            onTurnItemDelivered: ({ id }) => void Queue.offerUnsafe(delivered, id),
            startTurn: (turn) =>
              session
                .startTurn(turn)
                .pipe(
                  Effect.andThen(Effect.suspend(() => Queue.offer(prompts, turns.at(-1)!))),
                  Effect.asVoid,
                ),
          })),
        ),
    },
  ]);
  /** The effect worker of the running server, which the server itself halts before it stops. */
  const worker: { current: Fiber.Fiber<void> | undefined } = { current: undefined };
  const server = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      yield* recovery.recover;
      worker.current = yield* Effect.forkScoped(EffectWorker.runDaemon, { startImmediately: true });
      return yield* effect;
    }).pipe(
      Effect.scoped,
      Effect.provide(
        McpToolkitSupport.makeMcpTestBaseLayer({
          stateDir: path.join(home, "userdata"),
          adapterRegistry: layerAdapters,
          databaseLayer: SqlitePersistence.layerFromPath(databasePath).pipe(
            Layer.provide(NodeServices.layer),
          ),
          settings: { continueThreadsAfterServerUpdate: true, ...settings },
        }).pipe(Layer.fresh),
      ),
    );
  /** As the server's own finalizer does it. */
  const stop = Effect.gen(function* () {
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    if (worker.current !== undefined) yield* Fiber.interrupt(worker.current);
    yield* sessions.writeLastOutput;
    yield* recovery.prepareForShutdown.pipe(Effect.ensuring(sessions.shutdown));
    yield* recovery.reconcile("shutdown");
  });
  return { home, prompts, delivered, server, stop };
});
const makeWorld = makeWorldWith();

/** Follows whatever a test sends, and tells that it has arrived. */
const LAST = 999;

/** A turn that the agent works on, and what the agent can send for it. */
const startTurn = Effect.fnUntraced(function* (world: Effect.Success<typeof makeWorld>) {
  const shell = {
    ...McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null }),
    worktreePath: world.home,
  };
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make("created"),
        type: "thread.created",
        threadId,
        occurredAt: shell.createdAt,
        payload: McpToolAccessTestkit.idleThreadProjection(shell).thread,
      },
    ],
  });
  const threads = yield* ThreadManagementService.ThreadManagementService;
  yield* threads.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("ask"),
    threadId,
    messageId: MessageId.make("ask"),
    text: "What is the result?",
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "user",
    creationSource: "web",
  });
  const { turn, events } = yield* Queue.take(world.prompts);
  const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
  const now = yield* DateTime.now;
  yield* Queue.offer(events, {
    type: "provider_thread.updated",
    driver,
    providerThread: { ...turn.providerThread, status: "active", updatedAt: now },
  });
  /** Waits until the turn has saved it, and with it all that the agent sent before. */
  const saved = (matches: (event: OrchestrationV2DomainEvent) => boolean) =>
    threads.streamStoredEventsFrom({ threadId, afterSequence: 0 }).pipe(
      Stream.filter(({ event }) => matches(event)),
      Stream.runHead,
    );
  yield* saved(
    (event) => event.type === "provider-thread.updated" && event.payload.status === "active",
  );
  const answer = (number: number): ReadonlyArray<ProviderAdapter.ProviderAdapterEvent> => {
    const messageId = MessageId.make(`answer:${number}`);
    const text = `Part ${number}.`;
    const scope = { threadId, runId: turn.runId, nodeId: turn.rootNodeId };
    return [
      {
        type: "message.updated",
        driver,
        message: {
          ...scope,
          id: messageId,
          role: "assistant",
          text,
          attachments: [],
          streaming: false,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: now,
          updatedAt: now,
        },
      },
      {
        type: "turn_item.updated",
        driver,
        turnItem: {
          ...scope,
          id: TurnItemId.make(`item:${messageId}`),
          providerThreadId: turn.providerThread.id,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: turn.runOrdinal * 100 + number,
          type: "assistant_message",
          status: "completed",
          title: null,
          messageId,
          text,
          streaming: false,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
    ];
  };
  const ending = {
    type: "turn.terminal",
    driver,
    providerThreadId: turn.providerThread.id,
    providerTurnId,
    runOrdinal: turn.runOrdinal,
    threadDisposition: "reusable",
  } as const;
  /** Sends it, and waits until the server has all of it. */
  const send = Effect.fnUntraced(function* (
    ...sent: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>
  ) {
    const [last] = answer(LAST).slice(-1);
    yield* Queue.offerAll(events, [...sent, last!]);
    yield* Stream.fromQueue(world.delivered).pipe(
      Stream.takeUntil((id) => id === `item:answer:${LAST}`),
      Stream.runDrain,
    );
  });
  const begun = (
    text: string,
    events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
  ): ReadonlyArray<ProviderAdapter.ProviderAdapterEvent> =>
    events.map((event) => {
      if (event.type === "message.updated") {
        return { ...event, message: { ...event.message, text, streaming: true } };
      }
      if (event.type !== "turn_item.updated" || event.turnItem.type !== "assistant_message") {
        return event;
      }
      const { turnItem } = event;
      return {
        ...event,
        turnItem: { ...turnItem, text, streaming: true, status: "running", completedAt: null },
      };
    });
  const command = (
    status: "running" | "interrupted" | "completed",
    number = 0,
  ): ProviderAdapter.ProviderAdapterEvent => ({
    type: "turn_item.updated",
    driver,
    turnItem: {
      threadId,
      runId: turn.runId,
      nodeId: turn.rootNodeId,
      id: TurnItemId.make(`item:command:${number}`),
      providerThreadId: turn.providerThread.id,
      providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: turn.runOrdinal * 100,
      type: "command_execution",
      status,
      title: null,
      input: "make release",
      startedAt: now,
      completedAt: status === "running" ? null : now,
      updatedAt: now,
    },
  });
  return {
    send,
    savedAnswer: (number: number) =>
      saved(
        (event) =>
          event.type === "turn-item.updated" && event.payload.id === `item:answer:${number}`,
      ),
    begun,
    command,
    idle: {
      type: "provider_thread.updated",
      driver,
      providerThread: { ...turn.providerThread, status: "idle", updatedAt: now },
    },
    answers: (count: number) => Array.from({ length: count }, (_, index) => answer(index)).flat(),
    completed: { ...ending, status: "completed", failure: null },
    interrupted: { ...ending, status: "interrupted", failure: null },
  } as const;
});

const chat = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const { runs, turnItems, providerTurns } = yield* threads.getThreadRecords(threadId, [
    "runs",
    "turnItems",
    "providerTurns",
  ]);
  const texts = turnItems.flatMap((item) =>
    item.type === "assistant_message" && item.id !== `item:answer:${LAST}`
      ? [{ text: item.text, streaming: item.streaming }]
      : [],
  );
  return {
    runs: runs.map(({ status }) => status),
    providerTurns: providerTurns.map(({ status }) => status),
    answers: texts.length,
    texts,
    commands: turnItems.flatMap((item) => (item.type === "command_execution" ? [item.status] : [])),
    notices: turnItems.flatMap((item) => (item.type === "system_notice" ? [item.title] : [])),
  };
});

/** Runs `use` while the server's writes get nowhere, as on a disk that does not answer. */
const whileDiskHangs = Effect.fnUntraced(function* <A, E, R>(use: Effect.Effect<A, E, R>) {
  const sql = yield* SqlClient.SqlClient;
  const hangs = yield* Deferred.make<void>();
  const answers = yield* Deferred.make<void>();
  const write = yield* sql
    .withTransaction(Effect.andThen(Deferred.succeed(hangs, undefined), Deferred.await(answers)))
    .pipe(Effect.forkChild);
  yield* Deferred.await(hangs);
  const result = yield* use;
  yield* Deferred.succeed(answers, undefined);
  yield* Fiber.join(write);
  return result;
});

describe("the last output before the server stops", () => {
  it.effect("is in the chat after the restart, and a completed turn does not go on", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* world.server(
        Effect.gen(function* () {
          const agent = yield* startTurn(world);
          const stopping = yield* whileDiskHangs(
            Effect.gen(function* () {
              yield* agent.send(...agent.answers(30), agent.completed);
              return yield* Effect.forkDetach(world.stop, { startImmediately: true });
            }),
          );
          yield* Fiber.join(stopping);
        }),
      );
      yield* world.server(
        Effect.gen(function* () {
          expect(yield* chat).toMatchObject({ runs: ["completed"], answers: 30, notices: [] });
        }),
      );
      expect(yield* Queue.size(world.prompts)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["turn", "paragraph"] as const)(
    "keeps the text of a turn that was cut, a half paragraph too, and goes on with it (%s)",
    (responseStreamingMode) =>
      Effect.gen(function* () {
        const world = yield* makeWorldWith({ responseStreamingMode });
        yield* world.server(
          Effect.gen(function* () {
            const agent = yield* startTurn(world);
            const stopping = yield* whileDiskHangs(
              Effect.gen(function* () {
                const answers = agent.answers(31);
                yield* agent.send(
                  ...answers.slice(0, -2),
                  ...agent.begun("Half a", answers.slice(-2)),
                );
                return yield* Effect.forkDetach(world.stop, { startImmediately: true });
              }),
            );
            yield* Fiber.join(stopping);
          }),
        );
        yield* world.server(
          Effect.gen(function* () {
            const { turn } = yield* Queue.take(world.prompts);
            expect(turn.message.text).toContain("Continue where you left off.");
            const { runs, answers, texts } = yield* chat;
            expect(runs).toEqual(["cancelled", "running"]);
            expect(answers).toBe(31);
            expect(texts).toContainEqual({ text: "Half a", streaming: false });
            expect(texts.filter(({ streaming }) => streaming)).toEqual([]);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves nothing open that is only saved once the time is over", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* world.server(
        Effect.gen(function* () {
          const agent = yield* startTurn(world);
          const answers = agent.answers(32);
          yield* agent.send(...agent.begun("Half a", answers.slice(60, 62)));
          yield* agent.savedAnswer(LAST);
          const stopping = yield* whileDiskHangs(
            Effect.gen(function* () {
              yield* agent.send(
                ...answers.slice(0, 60),
                // Each is a write of its own, so the last one comes after the stop is prepared.
                ...Array.from({ length: 60 }, (_, number) => agent.command("completed", number)),
                agent.command("running", 60),
                ...agent.begun("A paragraph.\n\n", answers.slice(62)),
              );
              const stopping = yield* Effect.forkDetach(world.stop, { startImmediately: true });
              yield* TestClock.adjust("1 second");
              return stopping;
            }),
          );
          yield* Fiber.join(stopping);
          yield* agent.savedAnswer(31);
          yield* agent.savedAnswer(30);
        }),
      );
      yield* world.server(
        Effect.gen(function* () {
          const { turn } = yield* Queue.take(world.prompts);
          expect(turn.message.text).toContain("Continue where you left off.");
          const { runs, answers, texts, commands } = yield* chat;
          expect(runs).toEqual(["cancelled", "running"]);
          expect(answers).toBe(32);
          expect(texts).toContainEqual({ text: "Half a", streaming: false });
          expect(texts).toContainEqual({ text: "A paragraph.\n\n", streaming: false });
          expect(commands).not.toContain("running");
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("goes on with a turn whose agent reports that the stop ended it", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* world.server(
        Effect.gen(function* () {
          const agent = yield* startTurn(world);
          yield* agent.send(agent.command("running"));
          const stopping = yield* whileDiskHangs(
            Effect.gen(function* () {
              yield* agent.send(
                ...agent.answers(100),
                agent.command("interrupted"),
                agent.idle,
                agent.interrupted,
              );
              return yield* Effect.forkDetach(world.stop, { startImmediately: true });
            }),
          );
          yield* Fiber.join(stopping);
        }),
      );
      yield* world.server(
        Effect.gen(function* () {
          const { turn } = yield* Queue.take(world.prompts);
          expect(turn.message.text).toContain("Continue where you left off.");
          expect(yield* chat).toMatchObject({
            runs: ["cancelled", "running"],
            answers: 100,
            // The restart found it running, and closed it.
            commands: ["cancelled"],
          });
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("saves a completion before the text once time runs short, and says so", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* world.server(
        Effect.gen(function* () {
          const agent = yield* startTurn(world);
          const stopping = yield* whileDiskHangs(
            Effect.gen(function* () {
              const answers = agent.answers(400);
              yield* agent.send(...agent.begun("P", answers.slice(-2)));
              yield* agent.send(...answers, agent.completed);
              const stopping = yield* Effect.forkDetach(world.stop, { startImmediately: true });
              yield* TestClock.adjust("700 millis");
              return stopping;
            }),
          );
          yield* Fiber.join(stopping);
          const { runs, answers, texts, notices } = yield* chat;
          expect(runs).toEqual(["completed"]);
          expect(answers).toBeLessThan(400);
          expect(texts).toContainEqual({ text: "Part 399.", streaming: false });
          expect(notices).toEqual(["Answer incomplete"]);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("does not hold up the stop for longer than its limit", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* world.server(
        Effect.gen(function* () {
          const agent = yield* startTurn(world);
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          yield* whileDiskHangs(
            Effect.gen(function* () {
              yield* agent.send(...agent.answers(3), agent.completed);
              const writing = yield* Effect.forkDetach(sessions.writeLastOutput, {
                startImmediately: true,
              });
              yield* TestClock.adjust("999 millis");
              expect(writing.pollUnsafe()).toBeUndefined();
              yield* TestClock.adjust("1 millis");
              yield* Fiber.join(writing);
            }),
          );
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
