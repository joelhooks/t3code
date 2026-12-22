import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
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
  }
>()("t3/awakes/AwakesStore") {}

const StoredWatchJson = Schema.fromJsonString(StoredWatch);
const decodeWatch = Schema.decodeUnknownEffect(StoredWatchJson);
const encodeWatch = Schema.encodeEffect(StoredWatchJson);

const failedTo = (operation: AwakesStoreError["operation"]) =>
  Effect.mapError((cause: unknown) => new AwakesStoreError({ operation, cause }));

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;

  // A damaged file must cost only this feature, never the server's start.
  const opened = yield* Layer.build(
    NodeSqliteClient.layer({ filename: path.join(config.stateDir, "awakes.sqlite") }),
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
      }),
    ),
    failedTo("open"),
    Effect.tapError((error) => Effect.logError("Watches are unavailable", { cause: error })),
    Effect.result,
  );
  const database = Effect.fromResult(opened);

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
  });

  const remove = Effect.fn("AwakesStore.remove")(function* (ids: ReadonlyArray<string>) {
    if (ids.length === 0) return;
    const sql = yield* database;
    yield* sql`DELETE FROM awakes_watches WHERE watch_id IN ${sql.in(ids)}`.pipe(
      failedTo("remove"),
    );
  });

  return AwakesStore.of({ load, save, remove });
});

export const layer = Layer.effect(AwakesStore, make);
