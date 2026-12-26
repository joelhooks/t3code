// oxlint-disable effecttsgo/node-builtin-import -- signs with node:crypto, as the phone does
// Every story talks to the stand-in checker over a real socket. Nothing runs as root, or at all.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RootRequestAnswerInput, RootRequestStatus } from "@t3tools/contracts/rootRequest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { idleThreadProjection, liveThreadShell } from "../src/mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../src/orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as RootChecker from "../src/rootRequests/RootChecker.ts";
import * as RootRequests from "../src/rootRequests/RootRequests.ts";
import * as McpToolkitSupport from "../testkit/McpToolkitSupport.ts";
import { makeProviderSession, makeProviderThread } from "../testkit/PersistenceFixtures.ts";
import {
  standInDone,
  startStandInRootChecker,
  type StandInOptions,
} from "../testkit/StandInRootChecker.ts";

type Threads = ThreadManagementService.ThreadManagementService["Service"];
type Card = Extract<OrchestrationV2TurnItem, { readonly type: "root_request" }>;

const threadId = ThreadId.make("thread:root");
const runId = RunId.make("run:root");
const rootNodeId = NodeId.make("node:root");
const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const providerSessionId = ProviderSessionId.make("session:root");
const providerThreadId = ProviderThreadId.make("provider-thread:root");
const providerTurnId = ProviderTurnId.make("provider-turn:root");
const attemptId = RunAttemptId.make("attempt:root");
const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const seed = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make("seed:thread"),
      type: "thread.created",
      threadId,
      occurredAt: at,
      payload: {
        ...idleThreadProjection(liveThreadShell(threadId)).thread,
        title: "The example\u0007 is stuck",
        activeProviderThreadId: providerThreadId,
      },
    },
    {
      id: EventId.make("seed:session"),
      type: "provider-session.attached",
      threadId,
      occurredAt: at,
      payload: makeProviderSession(providerSessionId, at, {
        driver,
        providerInstanceId,
        cwd: "/repo",
        model: "gpt-5",
        capabilities: CodexProviderCapabilities,
      }),
    },
    {
      id: EventId.make("seed:provider-thread"),
      type: "provider-thread.updated",
      threadId,
      occurredAt: at,
      payload: makeProviderThread(threadId, providerThreadId, at, {
        driver,
        providerInstanceId,
        providerSessionId,
        nativeThreadRef: { driver, nativeId: "native:root", strength: "strong" },
      }),
    },
    {
      id: EventId.make("seed:run"),
      type: "run.created",
      threadId,
      runId,
      occurredAt: at,
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
        providerThreadId,
        userMessageId: MessageId.make("message:root"),
        rootNodeId,
        activeAttemptId: attemptId,
        status: "running",
        requestedAt: at,
        startedAt: at,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
    {
      id: EventId.make("seed:node"),
      type: "node.updated",
      threadId,
      occurredAt: at,
      payload: {
        id: rootNodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "running",
        countsForRun: true,
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: at,
        completedAt: null,
      },
    },
    {
      id: EventId.make("seed:attempt"),
      type: "run-attempt.created",
      threadId,
      occurredAt: at,
      payload: {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId,
        providerInstanceId,
        providerThreadId,
        providerTurnId,
        reason: "initial",
        status: "running",
        startedAt: at,
        completedAt: null,
      },
    },
    {
      id: EventId.make("seed:turn"),
      type: "provider-turn.updated",
      threadId,
      occurredAt: at,
      payload: {
        id: providerTurnId,
        providerThreadId,
        nodeId: rootNodeId,
        runAttemptId: attemptId,
        nativeTurnRef: { driver, nativeId: "turn:root", strength: "strong" },
        ordinal: 1,
        status: "running",
        startedAt: at,
        completedAt: null,
      },
    },
  ];
  yield* eventSink.write({ events });
});

const phone = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const publicKey = phone.publicKey
  .export({ type: "spki", format: "der" })
  .subarray(-65)
  .toString("base64");
/** What the phone answers after a touch: a signature over exactly the bytes on the card. */
const touch = (card: Card): RootRequestAnswerInput["answer"] => ({
  type: "approve",
  signature: NodeCrypto.sign(
    "sha256",
    Buffer.from(card.request!, "base64"),
    phone.privateKey,
  ).toString("base64"),
});

const ask = {
  program: "/usr/bin/systemctl",
  args: ["restart", "example.service"],
  reason: "It stopped answering.",
};

/** One T3 server beside a stand-in checker. A second one over the same folder is a restart. */
const server = Effect.fnUntraced(function* <A, E, R>(
  folder: string,
  body: Effect.Effect<A, E, R>,
  wrapThreads: (real: Threads) => Effect.Effect<Threads> = Effect.succeed,
) {
  const path = yield* Path.Path;
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    name: "root-requests",
    prefix: "t3-root-requests-",
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
      McpToolkitSupport.makeScriptedProviderAdapter({
        instanceId: providerInstanceId,
        driver,
        model: "gpt-5",
        cwd: "/repo",
        capabilities: CodexProviderCapabilities,
        turns: [],
      }),
    ]),
    databaseLayer: SqlitePersistence.layerFromPath(path.join(folder, "state.sqlite")).pipe(
      Layer.provide(NodeServices.layer),
    ),
  });
  return yield* body.pipe(
    Effect.provide(
      RootRequests.layer.pipe(
        Layer.provide(
          Layer.effect(
            RootChecker.RootChecker,
            RootChecker.make(path.join(folder, "checker.sock")),
          ),
        ),
        Layer.provide(
          Layer.effect(
            ThreadManagementService.ThreadManagementService,
            Effect.flatMap(ThreadManagementService.ThreadManagementService, wrapThreads),
          ),
        ),
        Layer.provideMerge(layerBase),
      ),
    ),
    Effect.scoped,
  );
});

/** The card once it says `status`, from the events T3 Code stored. */
const cardWhen = Effect.fn("cardWhen")(function* (
  status: RootRequestStatus,
  matches: (card: Card) => boolean = () => true,
) {
  const eventSink = yield* EventSink.EventSinkV2;
  const card = yield* eventSink.stream({ threadId, eventType: "turn-item.updated" }).pipe(
    Stream.map(({ event }) => (event.type === "turn-item.updated" ? event.payload : undefined)),
    Stream.filter(
      (item): item is Card =>
        item?.type === "root_request" && item.rootStatus === status && matches(item),
    ),
    Stream.runHead,
  );
  return Option.getOrThrow(card);
});

const messages = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const records = yield* threads.getThreadRecords(threadId, ["messages"]);
  return records.messages.map(({ text }) => text);
});

const request = (options: { readonly waitFor?: Duration.Input } = {}) =>
  Effect.flatMap(RootRequests.RootRequests, (service) =>
    service.request({ ...ask, threadId, providerInstanceId, waitFor: options.waitFor ?? "1 hour" }),
  );
const answer = (card: Card, reply: RootRequestAnswerInput["answer"]) =>
  Effect.flatMap(RootRequests.RootRequests, (service) =>
    service.answer({ threadId, turnItemId: card.id, answer: reply }),
  );

const machine = Effect.fnUntraced(function* (options: StandInOptions = {}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-root-" });
  const checker = yield* Effect.acquireRelease(
    Effect.sync(() =>
      startStandInRootChecker(path.join(folder, "checker.sock"), { publicKey, ...options }),
    ),
    (running) => Effect.sync(running.close),
  );
  return { folder, checker };
});

/** One server with a running turn, and the checker it asks. */
const story = Effect.fnUntraced(function* <A, E, R>(
  body: (checker: ReturnType<typeof startStandInRootChecker>) => Effect.Effect<A, E, R>,
  options: StandInOptions = {},
  wrapThreads?: (real: Threads) => Effect.Effect<Threads>,
) {
  const { folder, checker } = yield* machine(options);
  return yield* server(folder, seed.pipe(Effect.andThen(body(checker))), wrapThreads);
}, Effect.provide(NodeServices.layer));

/**
 * Holds the look at the card that follows recording an approval until the regular look for a
 * closed card has happened too, so the second one always falls into that gap.
 */
const holdReadBack = Effect.fnUntraced(function* (real: Threads) {
  const lookedInGap = yield* Deferred.make<void>();
  let looks: number | undefined;
  return ThreadManagementService.ThreadManagementService.of({
    ...real,
    dispatch: Effect.fnUntraced(function* (command) {
      const result = yield* real.dispatch(command);
      if (command.type === "root_request.record" && command.card.rootStatus === "approved")
        looks ??= 0;
      return result;
    }),
    getThreadRecords: Effect.fnUntraced(function* (id, fields, filter) {
      const records = yield* real.getThreadRecords(id, fields, filter);
      if (looks === undefined || filter?.turnItemTypes?.[0] !== "root_request") return records;
      looks += 1;
      if (looks === 1) yield* Deferred.await(lookedInGap);
      // Long enough for what follows that look to act on it.
      else
        yield* Deferred.succeed(lookedInGap, undefined).pipe(
          Effect.delay("100 millis"),
          Effect.forkDetach,
        );
      return records;
    }),
  });
});

describe("Spec: a root command approved on the phone", () => {
  it.live("never says that nothing ran while an approval is being recorded", () =>
    story(
      (checker) =>
        Effect.gen(function* () {
          const call = yield* Effect.forkChild(request());
          const card = yield* cardWhen("pending");
          yield* answer(card, touch(card));
          assert.include(yield* Fiber.join(call), { status: "done", exitCode: 0 });
          yield* cardWhen("done");
          assert.lengthOf(checker.approved, 1);
        }),
      {},
      holdReadBack,
    ),
  );

  it.live("runs once after a touch, and the agent gets its output and exit code", () =>
    story(
      (checker) =>
        Effect.gen(function* () {
          const call = yield* Effect.forkChild(request());
          const card = yield* cardWhen("pending");
          assert.include(card, { status: "waiting", ...ask });
          const bytes = Buffer.from(card.request!, "base64").toString();
          assert.include(bytes, "thread 20\nThe example is stuck\n");

          // The alert says that something waits, and nothing about what.
          const threads = yield* ThreadManagementService.ThreadManagementService;
          const shell = yield* threads.getThreadShell(threadId);
          assert.include(shell?.pendingRuntimeRequest, { kind: "user_input", userOnly: true });
          assert.deepEqual(Object.keys(shell?.pendingRuntimeRequest ?? {}).toSorted(), [
            "blocking",
            "createdAt",
            "id",
            "kind",
            "userOnly",
          ]);
          assert.equal(card.title, "Approve a command");

          const signed = touch(card);
          yield* answer(card, signed);
          // The phone lost the reply and sends it again; it still counts once.
          yield* answer(card, signed).pipe(Effect.ignore);
          assert.deepEqual(yield* Fiber.join(call), {
            status: "done",
            exitCode: 3,
            output: "failed\n",
            note: "The first 7 bytes of the output are missing; this is its end.",
          });
          assert.deepEqual(checker.approved, ["/usr/bin/systemctl restart example.service"]);
          const done = yield* cardWhen("done");
          assert.include(done, { status: "completed", exitCode: 3 });
          assert.isUndefined(done.request);
          assert.deepEqual(yield* messages, []);
        }),
      { run: () => standInDone("failed\n", { exit: "3", cut: "7" }) },
    ),
  );

  it.live("tells the agent when the command ran into the time limit", () =>
    story(
      () =>
        Effect.gen(function* () {
          const call = yield* Effect.forkChild(request());
          const card = yield* cardWhen("pending");
          yield* answer(card, touch(card));
          const result = yield* Fiber.join(call);
          assert.include(result, { status: "done", exitCode: null, signal: 9 });
          assert.match(result.note ?? "", /systemctl status example\.service.*Don't ask again/);
        }),
      { run: () => standInDone("", { exit: "", signal: "9", "timed-out": "yes" }) },
    ),
  );

  it.live("runs nothing after a no", () =>
    story((checker) =>
      Effect.gen(function* () {
        const call = yield* Effect.forkChild(request());
        const card = yield* cardWhen("pending");
        yield* answer(card, { type: "decline" });
        assert.deepEqual(yield* Fiber.join(call), {
          status: "declined",
          note: "The user said no.",
        });
        yield* cardWhen("declined");
        const late = yield* answer(card, touch(card)).pipe(Effect.flip);
        assert.include(["ended", "already_answered"], late.reason);
        assert.deepEqual(checker.approved, []);
      }),
    ),
  );

  it.live("runs nothing when nobody answers in time", () =>
    story((checker) =>
      Effect.gen(function* () {
        const call = yield* Effect.forkChild(request());
        const card = yield* cardWhen("pending");
        checker.expire();
        assert.include(yield* Fiber.join(call), { status: "closed" });
        assert.isUndefined((yield* cardWhen("closed")).request);
        assert.equal((yield* answer(card, touch(card)).pipe(Effect.flip)).reason, "ended");
        assert.deepEqual(checker.approved, []);
      }),
    ),
  );

  it.live("never calls a signature a success by itself", () =>
    story((checker) =>
      Effect.gen(function* () {
        const call = yield* Effect.forkChild(request());
        const card = yield* cardWhen("pending");
        const request_ = Buffer.from(card.request!, "base64");
        request_[request_.length - 2]! ^= 1;
        yield* answer(card, touch({ ...card, request: request_.toString("base64") }));
        assert.include(yield* Fiber.join(call), { status: "refused" });
        assert.include(yield* cardWhen("refused"), { status: "failed" });
        assert.deepEqual(checker.approved, []);
      }),
    ),
  );

  it.live("refuses without a card what the checker refuses, and a second request", () =>
    story(() =>
      Effect.gen(function* () {
        const service = yield* RootRequests.RootRequests;
        const other = yield* service.request({
          ...ask,
          program: "/usr/bin/bash",
          threadId,
          providerInstanceId,
          waitFor: "1 hour",
        });
        assert.deepEqual(other, {
          status: "refused",
          note: "/usr/bin/bash is not on the list.",
        });

        const first = yield* Effect.forkChild(request());
        const card = yield* cardWhen("pending");
        const second = yield* request();
        assert.include(second, { status: "refused" });
        assert.match(second.note ?? "", /Another request is waiting/);
        yield* answer(card, touch(card));
        assert.include(yield* Fiber.join(first), { status: "done", exitCode: 0 });
      }),
    ),
  );

  it.live("ends the request when the connection breaks before the touch", () =>
    story((checker) =>
      Effect.gen(function* () {
        const call = yield* Effect.forkChild(request());
        const card = yield* cardWhen("pending");
        checker.cut();
        const result = yield* Fiber.join(call);
        assert.include(result, { status: "closed" });
        assert.match(result.note ?? "", /Nothing ran/);
        yield* cardWhen("closed");
        assert.equal((yield* answer(card, touch(card)).pipe(Effect.flip)).reason, "ended");
      }),
    ),
  );

  it.live("says it may have run when the connection breaks after the touch", () =>
    story(
      (checker) =>
        Effect.gen(function* () {
          const call = yield* Effect.forkChild(request());
          const card = yield* cardWhen("pending");
          yield* answer(card, touch(card));
          yield* checker.started;
          checker.cut();
          const result = yield* Fiber.join(call);
          assert.include(result, { status: "unknown" });
          assert.match(result.note ?? "", /log has the result.*Don't ask/);
          assert.include(yield* cardWhen("unknown"), { status: "failed" });
        }),
      { run: () => null },
    ),
  );

  it.live("closes the card when the user stops the agent, and then no touch counts", () =>
    story((checker) =>
      Effect.gen(function* () {
        const call = yield* Effect.forkChild(request());
        const card = yield* cardWhen("pending");
        const threads = yield* ThreadManagementService.ThreadManagementService;
        yield* threads.interruptThread({
          commandId: CommandId.make("command:stop"),
          projectId: ProjectId.make("project:mcp-test"),
          threadId,
        });
        yield* cardWhen("closed");
        assert.equal((yield* answer(card, touch(card)).pipe(Effect.flip)).reason, "ended");
        assert.include(yield* Fiber.join(call), { status: "closed" });
        assert.deepEqual(checker.approved, []);
      }),
    ),
  );

  it.live("starts no new turn over a card that Stop closed", () =>
    story((checker) =>
      Effect.gen(function* () {
        assert.include(yield* request({ waitFor: "1 millis" }), { status: "waiting" });
        const threads = yield* ThreadManagementService.ThreadManagementService;
        yield* threads.interruptThread({
          commandId: CommandId.make("command:stop"),
          projectId: ProjectId.make("project:mcp-test"),
          threadId,
        });
        yield* checker.left;
        assert.deepEqual(yield* messages, []);
      }),
    ),
  );

  it.live("brings the result as a message when the agent can't wait that long", () =>
    story((checker) =>
      Effect.gen(function* () {
        const result = yield* request({ waitFor: "1 millis" });
        assert.include(result, { status: "waiting" });
        const card = yield* cardWhen("pending", ({ followUp }) => followUp === true);
        yield* answer(card, touch(card));
        yield* cardWhen("done");
        assert.lengthOf(checker.approved, 1);
        const [message, ...rest] = yield* messages;
        assert.deepEqual(rest, []);
        assert.match(message ?? "", /exit code 0[^]*made-up output/);
      }),
    ),
  );

  it.live("keeps the request alive when the agent's call is cut off", () =>
    story(() =>
      Effect.gen(function* () {
        const call = yield* Effect.forkChild(request());
        yield* cardWhen("pending");
        yield* Fiber.interrupt(call);
        const card = yield* cardWhen("pending", ({ followUp }) => followUp === true);
        yield* answer(card, touch(card));
        yield* cardWhen("done");
        assert.lengthOf(yield* messages, 1);
      }),
    ),
  );

  it.live("a restart ends a waiting request, and the card offers no touch", () =>
    Effect.gen(function* () {
      const { folder, checker } = yield* machine();
      const card = yield* server(
        folder,
        Effect.gen(function* () {
          yield* seed;
          yield* Effect.forkChild(request());
          return yield* cardWhen("pending");
        }),
      );
      yield* server(
        folder,
        Effect.gen(function* () {
          const ended = yield* cardWhen("closed");
          assert.isUndefined(ended.request);
          assert.match(ended.why ?? "", /restarted.*Nothing ran/);
          assert.equal((yield* answer(card, touch(card)).pipe(Effect.flip)).reason, "ended");
        }),
      );
      assert.deepEqual(checker.approved, []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("a restart after the touch says that the command may have run", () =>
    Effect.gen(function* () {
      const { folder, checker } = yield* machine({ run: () => null });
      yield* server(
        folder,
        Effect.gen(function* () {
          yield* seed;
          yield* Effect.forkChild(request());
          const card = yield* cardWhen("pending");
          yield* answer(card, touch(card));
          yield* checker.started;
        }),
      );
      yield* server(
        folder,
        Effect.gen(function* () {
          yield* cardWhen("unknown");
          assert.match((yield* messages).join(), /may have run/);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("setup names the machine only once a phone is set up", () =>
    Effect.gen(function* () {
      const { folder } = yield* machine();
      const fingerprint = NodeCrypto.createHash("sha256")
        .update(Buffer.from(publicKey, "base64"))
        .digest("hex");
      yield* server(
        folder,
        Effect.gen(function* () {
          const service = yield* RootRequests.RootRequests;
          assert.deepEqual(yield* service.setup, {
            identity: { machineId: "ab".repeat(32), machine: "stand-in", fingerprint },
          });
          const { keyFile } = yield* service.savePhoneKey({ publicKey });
          const fileSystem = yield* FileSystem.FileSystem;
          assert.equal(yield* fileSystem.readFileString(keyFile), `${publicKey}\n`);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
