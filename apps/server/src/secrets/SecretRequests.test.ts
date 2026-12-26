import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  SecretRef,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { SecretProviderKind } from "@t3tools/contracts/settings";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { defineSecretProviderDriver } from "@t3tools/secret-provider-core/server/driver";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { defineSecretProvider } from "@t3tools/secret-provider-core/shared/definition";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretRequests from "./SecretRequests.ts";

const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const threadId = ThreadId.make("thread-orchestrator");
const turnItemId = TurnItemId.make("turn-item:secret-request:1");
const projectId = ProjectId.make("project-1");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const providerSessionId = ProviderSessionId.make("session-1");
const providerThreadId = ProviderThreadId.make("provider-thread-1");
const runId = RunId.make("run-1");
const rootNodeId = NodeId.make("node-root");
const attemptId = RunAttemptId.make("attempt-1");
const providerTurnId = ProviderTurnId.make("provider-turn-1");

const stubAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("SecretRequests.test does not open provider sessions"),
};

const FAKE_KIND = SecretProviderKind.make("fake");
const vault = SecretProviderId.make("vault");
/** Reads `fake://` references from `values` while unlocked, as a password manager would. */
const fakeVault = () => {
  const state = { unlocked: true, values: new Map([["fake://github/token", "ghp_from_vault"]]) };
  const secretDriver = defineSecretProviderDriver({
    kind: FAKE_KIND,
    definition: defineSecretProvider({
      kind: FAKE_KIND,
      label: "Fake",
      configSchema: Schema.Struct({}),
      isReference: (reference) => reference.startsWith("fake://"),
      referencePlaceholder: "fake://item",
      invalidReferenceMessage: "Use fake://item.",
    }),
    read: (_config, references) =>
      Effect.sync(() =>
        references.map((reference) => (state.unlocked ? state.values.get(reference) : undefined)),
      ),
  });
  return {
    state,
    layer: SecretResolver.layer({
      drivers: [secretDriver],
      secretProviders: Effect.succeed({ [vault]: { kind: FAKE_KIND, label: "Vault", config: {} } }),
    }).pipe(Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
  };
};

const readStoredEntries = (fs: FileSystem.FileSystem, path: Path.Path, secretsDir: string) =>
  Effect.gen(function* () {
    if (!(yield* fs.exists(secretsDir))) return [];
    const entries = yield* fs.readDirectory(secretsDir);
    const out: Array<readonly [string, string]> = [];
    for (const file of entries) {
      if (!file.endsWith(".bin") || file === "secret-request-salt.bin") continue;
      const bytes = yield* fs.readFile(path.join(secretsDir, file));
      out.push([file.slice(0, -".bin".length), new TextDecoder().decode(bytes)]);
    }
    return out;
  });

const withService = <A, E>(
  body: (input: {
    readonly service: SecretRequests.SecretRequests["Service"];
    readonly storedValues: Effect.Effect<ReadonlyArray<string>>;
    readonly storedNames: Effect.Effect<ReadonlyArray<string>>;
    readonly dispatched: Array<OrchestrationV2ServerCommand>;
    readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
    /** Moves the clock and waits for the last sweep that is due by then. */
    readonly advance: (by: Duration.Input) => Effect.Effect<void>;
  }) => Effect.Effect<A, E>,
  options: {
    readonly threadId?: ThreadId;
    readonly delivery?: "file";
    readonly fields?: ReadonlyArray<{
      readonly name: string;
      readonly label: string;
      readonly optional?: boolean;
    }>;
    readonly directory?: string;
    readonly runStatus?: "running" | "completed";
    readonly failedRecords?: number;
    readonly resolver?: Layer.Layer<SecretResolver.SecretResolver>;
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const secretsDir =
      options.directory ?? (yield* fs.makeTempDirectoryScoped({ prefix: "secret-store-test-" }));
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    let failedRecords = options.failedRecords ?? 0;
    const requestThreadId = options.threadId ?? threadId;
    const swept = yield* Queue.unbounded<void>();
    let begun = 0;
    const outer = yield* Effect.tracer;
    const tracer = Tracer.make({
      span: (spanOptions) => {
        const span = outer.span(spanOptions);
        if (span.name === "SecretRequests.sweepExpired") begun += 1;
        const end = span.end.bind(span);
        span.end = (...ended) => {
          end(...ended);
          if (span.name === "SecretRequests.sweepFiles") Queue.offerUnsafe(swept, undefined);
        };
        return span;
      },
    });

    const layerServerConfig = Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, secretsDir })),
    ).pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "secret-requests-test-" })),
    );

    const layerDb = SqlitePersistence.layerMemory;
    const layerSettings = ServerSettings.layerTest();
    const layerProjection = ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provide(layerDb),
    );
    const layerCore = ProviderReplayHarness.layerWithRegistry(
      { name: "secret-requests" },
      ProviderAdapterRegistry.layerFromAdapters([stubAdapter]),
      { databaseLayer: layerDb, runEffectWorker: false },
    );
    const layerRealThreads = ThreadManagementService.layer.pipe(
      Layer.provideMerge(layerCore),
      Layer.provide(
        LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerCore), Layer.provide(layerDb)),
      ),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDb))),
      Layer.provideMerge(layerSettings),
    );
    const layerThreads = Layer.effect(
      ThreadManagementService.ThreadManagementService,
      Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          dispatch: (command) => {
            if (command.type === "secret_request.record" && failedRecords > 0) {
              failedRecords -= 1;
              return Effect.fail(
                new Orchestrator.OrchestratorCommandRejectedError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: new Error("orchestrator unavailable"),
                }),
              );
            }
            dispatched.push(command);
            return real.dispatch(command);
          },
        }),
      ),
    ).pipe(Layer.provide(layerRealThreads));

    const layerSecretStore = ServerSecretStore.layer.pipe(
      Layer.provide(layerServerConfig),
      Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerDeps = Layer.mergeAll(
      NodeCrypto.layer,
      NodeServices.layer,
      options.resolver ?? fakeVault().layer,
      layerSecretStore,
      layerCore,
      layerProjection,
      layerThreads,
    );
    const layerAll = SecretRequests.layer.pipe(Layer.provideMerge(layerDeps));

    return yield* Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const runStatus = options.runStatus ?? "running";
      yield* projections.apply({
        id: EventId.make("seed:thread"),
        type: "thread.created",
        threadId: requestThreadId,
        occurredAt: now,
        payload: {
          id: requestThreadId,
          projectId,
          title: "Secret request thread",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
          activeProviderThreadId: providerThreadId,
          lineage: {
            rootThreadId: requestThreadId,
            parentThreadId: null,
            relationshipToParent: null,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:provider-session"),
        type: "provider-session.attached",
        threadId: requestThreadId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: "/repo",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:provider-thread"),
        type: "provider-thread.updated",
        threadId: requestThreadId,
        occurredAt: now,
        payload: {
          id: providerThreadId,
          driver,
          providerInstanceId: instanceId,
          providerSessionId,
          appThreadId: requestThreadId,
          ownerNodeId: null,
          nativeThreadRef: { driver, nativeId: "native-1", strength: "strong" },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:run"),
        type: "run.created",
        threadId: requestThreadId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId: requestThreadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("message-1"),
          rootNodeId,
          activeAttemptId: attemptId,
          status: runStatus,
          requestedAt: now,
          startedAt: now,
          completedAt: runStatus === "completed" ? now : null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:node"),
        type: "node.updated",
        threadId: requestThreadId,
        occurredAt: now,
        payload: {
          id: rootNodeId,
          threadId: requestThreadId,
          runId,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: runStatus,
          countsForRun: true,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: runStatus === "completed" ? now : null,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:attempt"),
        type: "run-attempt.created",
        threadId: requestThreadId,
        occurredAt: now,
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId,
          providerInstanceId: instanceId,
          providerThreadId,
          providerTurnId,
          reason: "initial",
          status: runStatus,
          startedAt: now,
          completedAt: runStatus === "completed" ? now : null,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:turn"),
        type: "provider-turn.updated",
        threadId: requestThreadId,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId: rootNodeId,
          runAttemptId: attemptId,
          nativeTurnRef: { driver, nativeId: "turn-1", strength: "strong" },
          ordinal: 1,
          status: runStatus,
          startedAt: now,
          completedAt: runStatus === "completed" ? now : null,
        },
      });
      yield* projections.apply({
        id: EventId.make("seed:secret-request"),
        type: "turn-item.updated",
        threadId: requestThreadId,
        runId,
        nodeId: rootNodeId,
        occurredAt: now,
        payload: {
          id: turnItemId,
          threadId: requestThreadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "secret_request",
          label: "GitHub token",
          reason: "Used as GH_TOKEN.",
          url: "https://github.com/settings/tokens",
          ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
          ...(options.fields === undefined ? {} : { fields: options.fields }),
          secretStatus: "pending",
        },
      });

      const service = yield* SecretRequests.SecretRequests;
      const storedValues = readStoredEntries(fs, path, secretsDir).pipe(
        Effect.map((entries) => entries.map(([, value]) => value)),
        Effect.orDie,
      );
      const storedNames = readStoredEntries(fs, path, secretsDir).pipe(
        Effect.map((entries) => entries.map(([name]) => name)),
        Effect.orDie,
      );
      // Not just one: a sweep that ends while the clock still moves lets the next one begin.
      const settled = Effect.suspend(() => {
        const running = begun;
        begun = 0;
        return Queue.takeN(swept, running);
      });
      yield* settled;
      // A sweep reads the clock when it is due, so the last minute goes by itself.
      const minute = TestClock.adjust("1 minute").pipe(Effect.andThen(settled));
      const advance = Effect.fnUntraced(function* (by: Duration.Input) {
        const rest = Duration.toMinutes(by) - 1;
        if (rest > 0) yield* TestClock.adjust(`${rest} minutes`).pipe(Effect.andThen(settled));
        yield* minute;
      });
      return yield* body({ service, storedValues, storedNames, dispatched, projections, advance });
    }).pipe(Effect.provide(layerAll), Effect.withTracer(tracer));
  }).pipe(Effect.provide(NodeServices.layer));

const singleFile = (saved: { readonly file: string } | { readonly files: unknown }) =>
  "file" in saved ? saved.file : assert.fail("expected a single file");

const firstSecretRecord = (dispatched: ReadonlyArray<OrchestrationV2ServerCommand>) => {
  const [first] = dispatched;
  if (first?.type !== "secret_request.record") {
    return assert.fail("expected a secret_request.record command");
  }
  return first;
};

it.effect("a saved answer becomes a one-use ref, and the thread only learns it was saved", () =>
  withService(({ service, storedValues, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      assert.equal(dispatched.length, 1);
      const record = firstSecretRecord(dispatched);
      assert.include(record, {
        type: "secret_request.record",
        secretStatus: "saved",
        url: "https://github.com/settings/tokens",
      });
      assert.notInclude(Object.values(record).map(String), "ghp_secret");

      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      assert.isFalse((yield* storedValues).some((value) => value.includes("ghp_secret")));
      const again = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
      assert.include(again.message, "already used");
    }),
  ),
);

it.effect("a secret provider reference is read once and saved like a typed value", () =>
  withService(({ service, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: {
          type: "reference",
          reference: { provider: vault, reference: "fake://github/token" },
        },
      });
      assert.include(firstSecretRecord(dispatched), { secretStatus: "saved" });
      assert.notInclude(JSON.stringify(dispatched), "fake://");
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_from_vault");
    }),
  ),
);

it.effect(
  "an unreadable reference leaves the request pending, and a retry after unlocking works",
  () => {
    const { state, layer } = fakeVault();
    state.unlocked = false;
    return withService(
      ({ service, storedValues, dispatched }) =>
        Effect.gen(function* () {
          const reference = { provider: vault, reference: "fake://github/token" };
          const locked = yield* service
            .answer({ threadId, turnItemId, answer: { type: "reference", reference } })
            .pipe(Effect.flip);
          assert.equal(locked.reason, "reference_unreadable");
          assert.include(locked.message, '"Vault"');
          assert.deepEqual(dispatched, []);
          assert.deepEqual(yield* storedValues, []);

          state.unlocked = true;
          yield* service.answer({ threadId, turnItemId, answer: { type: "reference", reference } });
          const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
          assert.equal(yield* service.consume({ ref, projectId }), "ghp_from_vault");
        }),
      { resolver: layer },
    );
  },
);

it.effect(
  "a pasted secret can be read through a reference, and a locked provider writes nothing",
  () => {
    const { state, layer } = fakeVault();
    state.unlocked = false;
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
      yield* withService(
        ({ service }) =>
          Effect.gen(function* () {
            const input = {
              threadId,
              requestNamespace: "composer",
              runId,
              requestKey: "key-1",
              reference: { provider: vault, reference: "fake://github/token" },
            };
            const locked = yield* service.savePasted(input).pipe(Effect.flip);
            assert.equal(locked.reason, "reference_unreadable");
            assert.isFalse(yield* fs.exists(`${directory}/files`));

            state.unlocked = true;
            const { file } = yield* service.savePasted(input);
            assert.equal(yield* fs.readFileString(file), "ghp_from_vault");
          }),
        { directory, resolver: layer },
      );
    }).pipe(Effect.provide(NodeServices.layer));
  },
);

it.effect("a ref only works in the project it was entered for", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
      const elsewhere = yield* service
        .consume({ ref, projectId: ProjectId.make("project-other") })
        .pipe(Effect.flip);
      assert.include(elsewhere.message, "does not exist");
      assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
    }),
  ),
);

it.effect("declining stores nothing, and a request is answered once", () =>
  withService(({ service, storedValues, dispatched }) =>
    Effect.gen(function* () {
      yield* service.answer({ threadId, turnItemId, answer: { type: "decline" } });
      assert.deepEqual(yield* storedValues, []);
      assert.isTrue(Option.isNone(yield* service.savedRef({ threadId, turnItemId })));
      const late = yield* service
        .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
        .pipe(Effect.flip);
      assert.include(late.message, "already answered");
      assert.equal(dispatched.length, 1);
      assert.deepEqual(yield* storedValues, []);
    }),
  ),
);

it.effect("traces and counts a saved answer without ever recording the value", () =>
  Effect.gen(function* () {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const counted = Metric.snapshot.pipe(
      Effect.map((snapshots) => {
        const found = snapshots.find(
          (snapshot) =>
            snapshot.id === "t3_secret_refs_consumed_total" &&
            snapshot.attributes?.result === "used",
        );
        return found?.type === "Counter" ? Number(found.state.count) : 0;
      }),
    );
    const before = yield* counted;
    yield* withService(({ service }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        const ref = Option.getOrThrow(yield* service.savedRef({ threadId, turnItemId }));
        yield* service.consume({ ref, projectId });
      }),
    ).pipe(Effect.withTracer(tracer));
    assert.equal((yield* counted) - before, 1);
    const recorded = spans.flatMap((span) => [
      span.name,
      ...Array.from(span.attributes.values(), String),
    ]);
    assert.include(recorded, "SecretRequests.answer");
    assert.include(recorded, "SecretRequests.consume");
    assert.isFalse(recorded.some((value) => value.includes("ghp_secret")));
  }),
);

it.effect("works in threads with long ids, such as a delegated subagent's", () => {
  const delegatedThreadId = ThreadId.make(
    `thread:delegated-task:command%3Amcp%3A${"a".repeat(36)}%3Adelegate-task%3Arelease-notes-v0.2.0-${"b".repeat(40)}`,
  );
  return withService(
    ({ service, storedNames }) =>
      Effect.gen(function* () {
        yield* service.answer({
          threadId: delegatedThreadId,
          turnItemId,
          answer: { type: "save", secret: "ghp_secret" },
        });
        assert.isTrue((yield* storedNames).every((name) => name.length < 100));
        const ref = Option.getOrThrow(
          yield* service.savedRef({ threadId: delegatedThreadId, turnItemId }),
        );
        assert.equal(yield* service.consume({ ref, projectId }), "ghp_secret");
      }),
    { threadId: delegatedThreadId },
  );
});

it.effect("refuses an answer once the agent that asked has stopped", () =>
  withService(
    ({ service, storedValues, dispatched }) =>
      Effect.gen(function* () {
        const late = yield* service
          .answer({ threadId, turnItemId, answer: { type: "save", secret: "ghp_secret" } })
          .pipe(Effect.flip);
        assert.include(late.message, "has stopped");
        assert.deepEqual(yield* storedValues, []);
        assert.equal(dispatched.length, 0);
      }),
    { runStatus: "completed" },
  ),
);

const SECRET_LIFE_MS = 15 * 60 * 1000;
const EXPIRES_AT = DateTime.formatIso(DateTime.makeUnsafe(SECRET_LIFE_MS));

type Projections = ProjectionStore.ProjectionStoreV2["Service"];
const applyRun = (
  projections: Projections,
  run: {
    readonly id?: RunId;
    readonly ordinal?: number;
    readonly status: "queued" | "running" | "completed" | "interrupted";
    readonly userMessageId?: MessageId;
    readonly startedAt?: DateTime.Utc;
    readonly continues?: RunId;
  },
) =>
  projections.apply({
    id: EventId.make(`run:${run.id ?? runId}:${run.status}`),
    type: run.id === undefined ? "run.updated" : "run.created",
    threadId,
    occurredAt: now,
    payload: {
      id: run.id ?? runId,
      threadId,
      ordinal: run.ordinal ?? 1,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId,
      userMessageId: run.userMessageId ?? MessageId.make("message-1"),
      rootNodeId,
      activeAttemptId: attemptId,
      status: run.status,
      requestedAt: now,
      startedAt: run.status === "queued" ? null : (run.startedAt ?? now),
      completedAt: run.status === "completed" || run.status === "interrupted" ? now : null,
      checkpointId: null,
      contextHandoffId: null,
      ...(run.continues === undefined ? {} : { restartContinuationOfRunId: run.continues }),
    },
  });
const applyMessage = (projections: Projections, text: string, inRun: RunId) =>
  projections.apply({
    id: EventId.make(`message:${inRun}`),
    type: "message.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: MessageId.make(`message:${inRun}`),
      threadId,
      runId: inRun,
      nodeId: null,
      role: "user",
      text,
      attachments: [],
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      createdAt: now,
      updatedAt: now,
    },
  });

it.effect("a file request moves its value to an owner-only file, once", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const file = yield* withService(
      ({ service, storedValues, dispatched }) =>
        Effect.gen(function* () {
          yield* service.answer({
            threadId,
            turnItemId,
            answer: { type: "save", secret: "cf_token'$(id)" },
          });
          assert.include(firstSecretRecord(dispatched), {
            secretStatus: "saved",
            delivery: "file",
          });
          const saved = yield* service.saveToFile({ threadId, turnItemId });
          const file = singleFile(saved);
          assert.equal(saved.expiresAt, EXPIRES_AT);
          assert.equal(yield* fs.readFileString(file), "cf_token'$(id)");
          assert.deepEqual(yield* storedValues, []);
          if ((yield* HostProcess.Platform) !== "win32") {
            assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
            assert.equal((yield* fs.stat(path.dirname(file))).mode & 0o777, 0o700);
          }
          // A retried request_secret gets the same file; the value is never a ref again.
          assert.deepEqual(yield* service.saveToFile({ threadId, turnItemId }), saved);
          const ref = SecretRef.make(`secret-ref:${path.basename(file)}`);
          const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
          assert.equal(reused.reason, "ref_unavailable");
          return file;
        }),
      { delivery: "file", directory },
    );

    // Its life goes on across a restart, and nothing but the salt outlives it.
    yield* TestClock.setTime(SECRET_LIFE_MS - 1);
    yield* withService(() => Effect.void, { directory });
    assert.isTrue(yield* fs.exists(file));
    yield* TestClock.setTime(SECRET_LIFE_MS);
    yield* withService(() => Effect.void, { directory });
    assert.deepEqual(yield* fs.readDirectory(path.dirname(file)), []);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("deletes a secret file that an older version left behind", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const files = path.join(directory, "files");
    yield* fs.makeDirectory(files);
    const write = Effect.fnUntraced(function* (name: string, writtenAt: number) {
      const file = path.join(files, name);
      yield* fs.writeFileString(file, "made-up");
      yield* fs.utimes(file, writtenAt / 1_000, writtenAt / 1_000);
      return file;
    });
    const old = yield* write("a".repeat(32), 0);
    const recent = yield* write("b".repeat(32), 60_000);
    yield* TestClock.setTime(SECRET_LIFE_MS);
    yield* withService(() => Effect.void, { directory });
    assert.isFalse(yield* fs.exists(old));
    assert.isTrue(yield* fs.exists(recent));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a secret file that cannot be deleted does not keep the others", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const at = (digit: string) => path.join(directory, "files", digit.repeat(32));
    // A folder under such a name can't be deleted as a file.
    yield* fs.makeDirectory(path.join(at("b"), "in-the-way"), { recursive: true });
    for (const digit of ["a", "c"]) yield* fs.writeFileString(at(digit), "made-up");
    for (const digit of ["a", "b", "c"]) yield* fs.utimes(at(digit), 0, 0);
    yield* TestClock.setTime(SECRET_LIFE_MS);
    yield* withService(() => Effect.void, { directory });
    assert.isFalse(yield* fs.exists(at("a")));
    assert.isTrue(yield* fs.exists(at("b")));
    assert.isFalse(yield* fs.exists(at("c")));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a secret file goes within a minute of its end, and a retry says that it expired", () =>
  withService(
    ({ service, storedValues, advance }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const save = { type: "save", secret: "made-up" } as const;
        yield* service.answer({ threadId, turnItemId, answer: save });
        const file = singleFile(yield* service.saveToFile({ threadId, turnItemId }));
        yield* advance("14 minutes");
        assert.isTrue(yield* fs.exists(file));
        yield* advance("2 minutes");
        assert.isFalse(yield* fs.exists(file));
        assert.deepEqual(yield* storedValues, []);
        const late = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
        assert.equal(late.reason, "file_expired");
        assert.include(late.message, "expired");
        assert.include(late.message, "Ask again");
      }).pipe(Effect.provide(NodeServices.layer)),
    { delivery: "file" },
  ),
);

it.effect("a one-use ref that nothing used expires as soon", () =>
  withService(({ service, storedValues, advance }) =>
    Effect.gen(function* () {
      const save = { type: "save", secret: "made-up" } as const;
      yield* service.answer({ threadId, turnItemId, answer: save });
      assert.lengthOf(yield* storedValues, 1);
      yield* advance("16 minutes");
      assert.deepEqual(yield* storedValues, []);
    }),
  ),
);

it.effect.each(["ends", "is carried on after a restart"] as const)(
  "a secret file goes with the work it was for, when the run that asked %s",
  (then) =>
    withService(({ service, projections, advance }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { file } = yield* service.savePasted({
          threadId,
          requestNamespace: "session-a",
          requestKey: "key-1",
          runId,
          value: "made-up",
        });
        yield* advance("2 minutes");
        assert.isTrue(yield* fs.exists(file));
        const next = RunId.make("run-2");
        if (then === "is carried on after a restart") {
          yield* applyRun(projections, { status: "interrupted" });
          yield* applyRun(projections, {
            id: next,
            ordinal: 2,
            status: "running",
            continues: runId,
          });
          yield* advance("2 minutes");
          assert.isTrue(yield* fs.exists(file));
          yield* applyRun(projections, { id: next, ordinal: 2, status: "completed" });
        } else {
          yield* applyRun(projections, { status: "completed" });
          // Another turn has no claim on it.
          yield* applyRun(projections, { id: next, ordinal: 2, status: "running" });
        }
        yield* advance("1 minute");
        assert.isFalse(yield* fs.exists(file));
      }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
    ),
);

it.effect.each(["a delegated child", "a background command"] as const)(
  "keeps a secret file for %s that outlives the run, for its 15 minutes and no longer",
  (holder) =>
    withService(({ service, projections, advance }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const saved = yield* service.savePasted({
          threadId,
          requestNamespace: "session-a",
          requestKey: "key-1",
          runId,
          value: "made-up",
        });
        if (holder === "a delegated child") {
          yield* projections.apply({
            id: EventId.make("child"),
            type: "subagent.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: NodeId.make("node-child"),
              threadId,
              runId,
              parentNodeId: rootNodeId,
              origin: "app_owned",
              createdBy: "agent",
              driver,
              providerInstanceId: instanceId,
              providerThreadId: null,
              childThreadId: ThreadId.make("thread-child"),
              nativeTaskRef: null,
              prompt: "Deploy.",
              title: null,
              model: null,
              status: "running",
              result: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
            },
          });
        } else {
          const [providerThread] = (yield* projections.getThreadProjection(threadId))
            .providerThreads;
          yield* projections.apply({
            id: EventId.make("background"),
            type: "provider-thread.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...providerThread!,
              pendingBackgroundTasks: [{ taskId: "bash-1", kind: "command" }],
            },
          });
        }
        yield* applyRun(projections, { status: "completed" });
        yield* advance("14 minutes");
        assert.isTrue(yield* fs.exists(saved.file));
        yield* advance("1 minute");
        assert.isFalse(yield* fs.exists(saved.file));
      }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
    ),
);

it.effect("a composer secret waits for its message, then lives 15 minutes from the start", () =>
  withService(({ service, projections, advance }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const save = (requestKey: string) =>
        service.savePasted({
          threadId,
          requestNamespace: "composer",
          requestKey,
          runId: null,
          value: "made-up",
        });
      const sent = yield* save("sent");
      const steered = yield* save("steered");
      const draft = yield* save("draft");
      const queued = RunId.make("run-2");
      yield* applyRun(projections, {
        id: queued,
        ordinal: 2,
        status: "queued",
        userMessageId: MessageId.make(`message:${queued}`),
      });
      yield* applyMessage(projections, `Use KEY (saved in \`${sent.file}\`).`, queued);
      yield* advance("3 hours");
      assert.isTrue(yield* fs.exists(sent.file));

      yield* applyRun(projections, {
        id: queued,
        ordinal: 2,
        status: "running",
        userMessageId: MessageId.make(`message:${queued}`),
        startedAt: yield* DateTime.now,
      });
      yield* advance("1 minute");
      yield* advance("14 minutes");
      assert.isTrue(yield* fs.exists(sent.file));
      yield* advance("1 minute");
      assert.isFalse(yield* fs.exists(sent.file));

      // A message can join a run that began hours ago.
      yield* applyMessage(projections, `And KEY (saved in \`${steered.file}\`).`, runId);
      yield* advance("10 minutes");
      assert.isTrue(yield* fs.exists(steered.file));
      yield* applyRun(projections, { status: "completed" });
      yield* advance("1 minute");
      assert.isFalse(yield* fs.exists(steered.file));

      yield* advance("20 hours");
      assert.isTrue(yield* fs.exists(draft.file));
      yield* advance("1 hour");
      assert.isFalse(yield* fs.exists(draft.file));
    }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
  ),
);

it.effect("a fields request keeps each value apart and delivers one file per field", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    yield* withService(
      ({ service, storedValues, dispatched }) =>
        Effect.gen(function* () {
          const answer = (values: Record<string, string>) =>
            service.answer({ threadId, turnItemId, answer: { type: "save", values } });
          // An older client answers with one secret; a partial answer is just as wrong.
          for (const wrong of [
            service.answer({ threadId, turnItemId, answer: { type: "save", secret: "pw" } }),
            answer({ email: "qa@acme.dev" }),
            answer({ email: "qa@acme.dev", password: "pw", extra: "x" }),
          ]) {
            assert.equal((yield* wrong.pipe(Effect.flip)).reason, "fields_mismatch");
          }
          assert.deepEqual(yield* storedValues, []);
          // A failed record removes every field's value, not just the first.
          const failed = yield* answer({ email: "qa@acme.dev", password: "pw" }).pipe(Effect.flip);
          assert.equal(failed.reason, "record_failed");
          assert.deepEqual(yield* storedValues, []);

          yield* answer({ email: "qa@acme.dev", password: "hunter2" });
          const record = firstSecretRecord(dispatched);
          assert.include(record, { secretStatus: "saved", delivery: "file" });
          assert.deepEqual(record.fields, [
            { name: "email", label: "Email" },
            { name: "password", label: "Password" },
            { name: "host", label: "Host", optional: true },
          ]);
          assert.notInclude(JSON.stringify(dispatched), "hunter2");
          const saved = yield* service.saveToFile({ threadId, turnItemId });
          assert.isTrue("files" in saved);
          const files = "files" in saved ? saved.files : {};
          assert.deepEqual(Object.keys(files), ["email", "password"]);
          assert.equal(yield* fs.readFileString(files.email ?? ""), "qa@acme.dev");
          assert.equal(yield* fs.readFileString(files.password ?? ""), "hunter2");
          assert.deepEqual(yield* storedValues, []);
        }),
      {
        delivery: "file",
        directory,
        failedRecords: 1,
        fields: [
          { name: "email", label: "Email" },
          { name: "password", label: "Password" },
          // Left empty: no value is stored and `files` leaves it out.
          { name: "host", label: "Host", optional: true },
        ],
      },
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("a secret the card promised to keep from the agent is never written to a file", () =>
  withService(({ service, storedValues }) =>
    Effect.gen(function* () {
      yield* service.answer({
        threadId,
        turnItemId,
        answer: { type: "save", secret: "ghp_secret" },
      });
      const refused = yield* service.saveToFile({ threadId, turnItemId }).pipe(Effect.flip);
      assert.equal(refused.reason, "not_a_file_request");
      assert.isTrue((yield* storedValues).some((value) => value.includes("ghp_secret")));
    }),
  ),
);

it.effect("a pasted secret goes straight to an owner-only file, with no card", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "secret-files-test-" });
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const pasted = "4829'$(id) 16";
    const file = yield* withService(
      ({ service, storedValues, dispatched }) =>
        Effect.gen(function* () {
          const saved = yield* service.savePasted({
            threadId,
            requestNamespace: "session-a",
            requestKey: "key-1",
            runId,
            value: pasted,
          });
          const { file } = saved;
          assert.equal(saved.expiresAt, EXPIRES_AT);
          assert.equal(path.dirname(file), path.join(directory, "files"));
          assert.match(path.basename(file), /^[0-9a-f]{32}$/);
          assert.equal(yield* fs.readFileString(file), pasted);
          if ((yield* HostProcess.Platform) !== "win32") {
            assert.equal((yield* fs.stat(file)).mode & 0o777, 0o600);
            assert.equal((yield* fs.stat(path.dirname(file))).mode & 0o777, 0o700);
          }
          // No card and no stored copy: the thread never hears of it.
          assert.deepEqual(dispatched, []);
          assert.deepEqual(yield* storedValues, []);
          // A retry with the same key gets the same file, unchanged even if the value differs.
          assert.deepEqual(
            yield* service.savePasted({
              threadId,
              requestNamespace: "session-a",
              requestKey: "key-1",
              runId,
              value: "other",
            }),
            saved,
          );
          assert.equal(yield* fs.readFileString(file), pasted);
          // Another key, or the same key from another provider session, gets its own file.
          const { file: other } = yield* service.savePasted({
            threadId,
            requestNamespace: "session-a",
            requestKey: "key-2",
            runId,
            value: "x",
          });
          assert.notEqual(other, file);
          const { file: otherSession } = yield* service.savePasted({
            threadId,
            requestNamespace: "session-b",
            requestKey: "key-1",
            runId,
            value: "y",
          });
          assert.notEqual(otherSession, file);
          assert.equal(yield* fs.readFileString(file), pasted);
          // Its name is not a ref to the value.
          const ref = SecretRef.make(`secret-ref:${path.basename(file)}`);
          const reused = yield* service.consume({ ref, projectId }).pipe(Effect.flip);
          assert.equal(reused.reason, "ref_unavailable");
          return file;
        }).pipe(Effect.withTracer(tracer)),
      { directory },
    );
    const recorded = spans.flatMap((span) => [
      span.name,
      ...Array.from(span.attributes.values(), String),
    ]);
    assert.include(recorded, "SecretRequests.savePasted");
    assert.isFalse(recorded.some((value) => value.includes("4829")));

    yield* TestClock.setTime(SECRET_LIFE_MS);
    yield* withService(() => Effect.void, { directory });
    assert.isFalse(yield* fs.exists(file));
  }).pipe(Effect.provide(NodeServices.layer)),
);
