import { assert, it } from "@effect/vitest";
import { RunId, ThreadId, TurnItemId, MessageId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerTest = TurnItemPositionStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

function makeNotesPersistenceLayer() {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerEventStore = EventStore.layer.pipe(Layer.provideMerge(layerDatabase));
  const layerProjectionStore = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(layerDatabase),
  );
  const layerStores = Layer.mergeAll(layerDatabase, layerEventStore, layerProjectionStore);
  const layerEventSink = EventSink.layer.pipe(Layer.provide(layerStores));
  return Layer.mergeAll(layerStores, layerEventSink).pipe(
    Layer.provide(NodeCrypto.layerSecureRandom),
  );
}

const setupNotes = Effect.fn("setupNotes")(function* (status: "running" | "completed") {
  const sink = yield* EventSink.EventSinkV2;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make("thread:notes");
  const first = makeRun(threadId, RunId.make("first"), now, { status });
  const second = makeRun(threadId, RunId.make("second"), now, { ordinal: 2, status: "queued" });
  const message = (text: string, run?: typeof first, steer = false) =>
    turnItemUpdatedEvent(text, {
      id: TurnItemId.make(text),
      threadId,
      runId: run?.id ?? null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "user_message",
      createdBy: "agent",
      creationSource: "mcp",
      messageId: steer ? MessageId.make(text) : (run?.userMessageId ?? MessageId.make(text)),
      inputIntent: steer ? "steer" : run?.status === "queued" ? "queued_turn" : "turn_start",
      text,
      attachments: [],
      ...(run ? {} : { delivery: { wake: "next" } }),
    });
  const created = threadCreatedEvent("created", makeThread(threadId, now));
  let memory = ProjectionStore.emptyProjection(created);
  const write = Effect.fn("write")(function* (
    ...events: ReadonlyArray<OrchestrationV2DomainEvent>
  ) {
    for (const { event } of yield* sink.write({ events })) {
      memory = ProjectionStore.applyToProjection(memory, event);
    }
  });
  yield* write(created);
  return { first, second, now, write, threadId, store, message, getProjection: () => memory };
});

it.effect("keeps a note before a later steer when a queued run is cancelled before starting", () =>
  Effect.gen(function* () {
    const { first, second, now, write, threadId, store, message, getProjection } =
      yield* setupNotes("running");
    yield* write(runEvent("run1", "run.created", first), message("one", first));
    yield* write(runEvent("run2", "run.created", second), message("two", second));
    yield* write(
      runEvent("cancel", "run.updated", { ...second, status: "cancelled", completedAt: now }),
    );
    assert.equal(yield* store.getNextTurnItemOrdinal(threadId, "thread_tail"), 1_000_002);
    yield* write(message("note"));
    yield* write(message("steer", first, true));
    const window = yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 10 });
    for (const projection of [window.projection, getProjection()]) {
      assert.deepEqual(
        projection.visibleTurnItems.map(({ item }) => [item.id, item.ordinal]),
        [
          ["one", 1_000_001],
          ["note", 1_000_002],
          ["steer", 1_000_003],
        ],
      );
    }
  }).pipe(Effect.provide(makeNotesPersistenceLayer())),
);

it.effect(
  "keeps quiet notes between the completed turn and queued input across reads and updates",
  () =>
    Effect.gen(function* () {
      const { first, second, now, write, threadId, store, message, getProjection } =
        yield* setupNotes("completed");
      yield* write(message("before"));
      yield* write(runEvent("run1", "run.created", first), message("one", first));
      yield* write(runEvent("run2", "run.created", second), message("two", second));
      assert.equal(yield* store.getNextTurnItemOrdinal(threadId, "thread_tail"), 1_000_002);
      yield* write(message("z"), message("a"));
      const context = yield* store.getTurnStartContext(threadId, second.id);
      assert.deepEqual(
        context.pendingContextMessages.map((item) => item.text),
        ["before", "z", "a"],
      );
      yield* write(
        runEvent("start", "run.updated", { ...second, status: "running", startedAt: now }),
      );
      yield* write(
        runEvent("stop", "run.updated", {
          ...second,
          status: "cancelled",
          startedAt: now,
          completedAt: now,
        }),
      );
      assert.equal(yield* store.getNextTurnItemOrdinal(threadId, "thread_tail"), 2_000_002);
      yield* write(message("after"), turnItemUpdatedEvent("update", message("z").payload));
      const expected = [
        ["before", 1],
        ["one", 1_000_001],
        ["z", 1_000_002],
        ["a", 1_000_003],
        ["two", 2_000_001],
        ["after", 2_000_002],
      ];
      const window = yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 10 });
      const page = yield* store.getTimelinePage(threadId, { view: "messages", limit: 10 });
      for (const rows of [
        window.projection.visibleTurnItems,
        page.items,
        getProjection().visibleTurnItems,
      ]) {
        assert.deepEqual(
          rows.map(({ item }) => [item.id, item.ordinal]),
          expected,
        );
      }
      yield* write(
        runEvent("rollback", "run.updated", { ...second, status: "rolled_back", completedAt: now }),
      );
      yield* write(message("after rollback"));
      const tail = yield* store.getTimelinePage(threadId, {
        view: "messages",
        limit: 2,
        beforePosition: Infinity,
      });
      assert.deepEqual(
        tail.items.map(({ item }) => item.id),
        ["after", "after rollback"],
      );
    }).pipe(Effect.provide(makeNotesPersistenceLayer())),
);

it.effect("reuses an item's position without attempting another allocation insert", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const input = {
      threadId: ThreadId.make("thread:position-reuse"),
      turnItemId: TurnItemId.make("item:streaming"),
      runId: null,
    };
    const first = yield* positions.allocate(input);
    assert.equal(first, 1);

    // BEFORE INSERT runs even when ON CONFLICT would discard the allocation.
    yield* sql`
      CREATE TEMP TRIGGER reject_redundant_position_insert
      BEFORE INSERT ON orchestration_v2_turn_item_positions
      WHEN EXISTS (
        SELECT 1 FROM orchestration_v2_turn_item_positions
        WHERE thread_id = NEW.thread_id AND turn_item_id = NEW.turn_item_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'Existing item positions must be reused');
      END
    `;

    const next = yield* positions.allocate({
      ...input,
      turnItemId: TurnItemId.make("item:next"),
    });
    assert.equal(next, first + 1);
    assert.equal(yield* positions.allocate(input), first);
    assert.equal(
      yield* positions.allocate({
        ...input,
        runId: RunId.make("run:moved"),
        runOrdinal: 2,
      }),
      2_000_001,
    );
    assert.equal(
      yield* positions.allocate({ ...input, threadId: ThreadId.make("thread:other") }),
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);
