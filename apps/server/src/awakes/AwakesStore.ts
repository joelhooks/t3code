import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { StoredWatch } from "./watchState.ts";

export class AwakesStoreError extends Schema.TaggedError<AwakesStoreError>()("AwakesStoreError", {
  operation: Schema.Literals(["open", "load", "save", "remove"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Watch storage failed to ${this.operation}.`;
  }
}

/**
 * How far a wake's prompt got in one attempt: not sent, on its way, or seen to be with the agent.
 * Each attempt has its own, so a later one never hides what is known of the run before it.
 */
const WakePrompt = Schema.Struct({
  messageId: Schema.String,
  attemptId: Schema.String,
  state: Schema.Literals(["unsent", "sending", "taken"]),
  at: Schema.Number,
});
export type WakePrompt = typeof WakePrompt.Type;

/** A thread whose wakes wait for a person, since when, and which destinations were told. */
const WakeAlert = Schema.Struct({
  threadId: ThreadId,
  since: Schema.Number,
  sentTo: Schema.Array(Schema.String),
});
export type WakeAlert = typeof WakeAlert.Type;

/**
 * Watches live in their own `awakes.sqlite` beside the server's database, so they need no entry in
 * its migration sequence.
 */
export class AwakesStore extends Context.Service<
  AwakesStore,
  {
    /** Skips rows this version cannot read, leaving them in place. */
    readonly load: Effect.Effect<ReadonlyArray<StoredWatch>, AwakesStoreError>;
    readonly save: (watch: StoredWatch) => Effect.Effect<void, AwakesStoreError>;
    readonly remove: (ids: ReadonlyArray<string>) => Effect.Effect<void, AwakesStoreError>;
    readonly loadPrompts: (
      messageIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<WakePrompt>, AwakesStoreError>;
    readonly savePrompt: (prompt: WakePrompt) => Effect.Effect<void, AwakesStoreError>;
    readonly removePrompt: (
      prompt: Pick<WakePrompt, "messageId" | "attemptId">,
    ) => Effect.Effect<void, AwakesStoreError>;
    /** Forgets prompts last noted before `before`, except those of messages still owed. */
    readonly prunePrompts: (
      before: number,
      owed: ReadonlySet<string>,
    ) => Effect.Effect<void, AwakesStoreError>;
    readonly loadAlerts: Effect.Effect<ReadonlyArray<WakeAlert>, AwakesStoreError>;
    readonly saveAlert: (alert: WakeAlert) => Effect.Effect<void, AwakesStoreError>;
    readonly removeAlert: (threadId: ThreadId) => Effect.Effect<void, AwakesStoreError>;
  }
>()("t3/awakes/AwakesStore") {}

const StoredWatchJson = Schema.fromJsonString(StoredWatch);
const decodeWatch = Schema.decodeUnknownEffect(StoredWatchJson);
const encodeWatch = Schema.encodeEffect(StoredWatchJson);
const decodePrompts = Schema.decodeUnknownEffect(Schema.Array(WakePrompt));
const WakeAlertJson = Schema.fromJsonString(WakeAlert);
const decodeAlert = Schema.decodeUnknownEffect(WakeAlertJson);
const encodeAlert = Schema.encodeEffect(WakeAlertJson);

const failedTo = (operation: AwakesStoreError["operation"]) =>
  Effect.mapError((cause: unknown) => new AwakesStoreError({ operation, cause }));

/** A write may wait behind another one. Once begun it is saved, also if its turn ends or the server stops. */
const finished = Effect.uninterruptible;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const scope = yield* Scope.Scope;

  // A damaged file must cost only this feature, never the server's start. Opened on first use, as
  // most servers have no watches.
  // Each save waits for the disk, on a thread of its own: a slow one must not stop the server.
  const database = yield* Layer.buildWithScope(
    NodeSqliteClient.layer({
      filename: path.join(config.stateDir, "awakes.sqlite"),
      writerWorker: true,
    }),
    scope,
  ).pipe(
    Effect.map(Context.get(SqlClient.SqlClient)),
    Effect.tap(
      Effect.fnUntraced(function* (sql) {
        yield* sql`PRAGMA busy_timeout = 5000;`;
        yield* sql`PRAGMA journal_mode = WAL;`;
        // NORMAL can lose the last saves in a power cut, which would undo a cancel.
        yield* sql`PRAGMA synchronous = FULL;`;
        yield* sql`
          CREATE TABLE IF NOT EXISTS awakes_watches (
            watch_id TEXT PRIMARY KEY,
            watch_json TEXT NOT NULL
          )
        `;
        yield* sql`
          CREATE TABLE IF NOT EXISTS awakes_alerts (
            thread_id TEXT PRIMARY KEY,
            alert_json TEXT NOT NULL
          )
        `;
        const createPrompts = sql`
          CREATE TABLE IF NOT EXISTS awakes_prompts (
            message_id TEXT NOT NULL,
            attempt_id TEXT NOT NULL,
            state TEXT NOT NULL,
            at INTEGER NOT NULL,
            PRIMARY KEY (message_id, attempt_id)
          )
        `;
        yield* createPrompts;
        const keys = yield* sql`SELECT name FROM pragma_table_info('awakes_prompts') WHERE pk > 0`;
        // The first version kept one attempt for each message, and no later note fits its key.
        if (keys.length === 1) {
          yield* sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`ALTER TABLE awakes_prompts RENAME TO awakes_prompts_by_message`;
              yield* createPrompts;
              yield* sql`
                INSERT INTO awakes_prompts SELECT message_id, attempt_id, state, at
                FROM awakes_prompts_by_message
              `;
              yield* sql`DROP TABLE awakes_prompts_by_message`;
            }),
          );
        }
      }),
    ),
    failedTo("open"),
    Effect.tapError((error) => Effect.logError("Watches are unavailable", { cause: error })),
    Effect.cached,
  );

  const load = Effect.gen(function* () {
    const sql = yield* database;
    const rows = yield* sql<{ readonly id: string; readonly json: string }>`
      SELECT watch_id AS "id", watch_json AS "json" FROM awakes_watches
    `.pipe(failedTo("load"));
    const watches = yield* Effect.forEach(rows, ({ id, json }) =>
      decodeWatch(json).pipe(
        Effect.map((watch) => [watch]),
        Effect.catch((cause) =>
          Effect.logWarning("Skipping an unreadable watch", { watchId: id, cause }).pipe(
            Effect.as([]),
          ),
        ),
      ),
    );
    return watches.flat();
  }).pipe(Effect.withSpan("AwakesStore.load"));

  const save = Effect.fn("AwakesStore.save")(function* (watch: StoredWatch) {
    const sql = yield* database;
    const json = yield* encodeWatch(watch).pipe(failedTo("save"));
    yield* sql`
      INSERT INTO awakes_watches (watch_id, watch_json) VALUES (${watch.id}, ${json})
      ON CONFLICT (watch_id) DO UPDATE SET watch_json = excluded.watch_json
    `.pipe(failedTo("save"));
  }, finished);

  const remove = Effect.fn("AwakesStore.remove")(function* (ids: ReadonlyArray<string>) {
    if (ids.length === 0) return;
    const sql = yield* database;
    yield* sql`DELETE FROM awakes_watches WHERE watch_id IN ${sql.in(ids)}`.pipe(
      failedTo("remove"),
    );
  }, finished);

  const loadPrompts = Effect.fn("AwakesStore.loadPrompts")(function* (
    messageIds: ReadonlyArray<string>,
  ) {
    const sql = yield* database;
    return yield* sql`
      SELECT message_id AS "messageId", attempt_id AS "attemptId", state, at FROM awakes_prompts
      WHERE message_id IN ${sql.in(messageIds)}
    `.pipe(Effect.flatMap(decodePrompts), failedTo("load"));
  });

  const savePrompt = Effect.fn("AwakesStore.savePrompt")(function* (prompt: WakePrompt) {
    const sql = yield* database;
    yield* sql`
      INSERT INTO awakes_prompts (message_id, attempt_id, state, at)
      VALUES (${prompt.messageId}, ${prompt.attemptId}, ${prompt.state}, ${prompt.at})
      ON CONFLICT (message_id, attempt_id) DO UPDATE SET state = excluded.state, at = excluded.at
    `.pipe(failedTo("save"));
  }, finished);

  const removePrompt = Effect.fn("AwakesStore.removePrompt")(function* ({
    messageId,
    attemptId,
  }: Pick<WakePrompt, "messageId" | "attemptId">) {
    const sql = yield* database;
    yield* sql`
      DELETE FROM awakes_prompts WHERE message_id = ${messageId} AND attempt_id = ${attemptId}
    `.pipe(failedTo("remove"));
  }, finished);

  const prunePrompts = Effect.fn("AwakesStore.prunePrompts")(function* (
    before: number,
    owed: ReadonlySet<string>,
  ) {
    const sql = yield* database;
    const old = yield* sql`
      SELECT message_id AS "messageId", attempt_id AS "attemptId", state, at FROM awakes_prompts
      WHERE at < ${before}
    `.pipe(Effect.flatMap(decodePrompts), failedTo("load"));
    for (const prompt of old) if (!owed.has(prompt.messageId)) yield* removePrompt(prompt);
  }, finished);

  const loadAlerts = Effect.gen(function* () {
    const sql = yield* database;
    const rows = yield* sql<{ readonly json: string }>`
      SELECT alert_json AS "json" FROM awakes_alerts
    `;
    return yield* Effect.forEach(rows, ({ json }) => decodeAlert(json));
  }).pipe(failedTo("load"), Effect.withSpan("AwakesStore.loadAlerts"));

  const saveAlert = Effect.fn("AwakesStore.saveAlert")(function* (alert: WakeAlert) {
    const sql = yield* database;
    const json = yield* encodeAlert(alert).pipe(failedTo("save"));
    yield* sql`
      INSERT INTO awakes_alerts (thread_id, alert_json) VALUES (${alert.threadId}, ${json})
      ON CONFLICT (thread_id) DO UPDATE SET alert_json = excluded.alert_json
    `.pipe(failedTo("save"));
  }, finished);

  const removeAlert = Effect.fn("AwakesStore.removeAlert")(function* (threadId: ThreadId) {
    const sql = yield* database;
    yield* sql`DELETE FROM awakes_alerts WHERE thread_id = ${threadId}`.pipe(failedTo("remove"));
  }, finished);

  return AwakesStore.of({
    loadAlerts,
    saveAlert,
    removeAlert,
    load,
    save,
    remove,
    loadPrompts,
    savePrompt,
    removePrompt,
    prunePrompts,
  });
});

export const layer = Layer.effect(AwakesStore, make);
