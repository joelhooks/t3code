// oxlint-disable effecttsgo/node-builtin-import -- synchronous compression of one cache entry at a time.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import type { UsageProviderKind } from "@t3tools/contracts/usage";
import type { TranscriptUsageFormat, UsageRecord } from "@t3tools/provider-core/server/usage";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { isDamagedDatabase } from "../persistence/Sqlite.ts";
import {
  decodeScanCache,
  makeScanCacheWriter,
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";

const SavedScan = Schema.Struct({
  /** Row ids in cache order, which decides which copy of a repeated request counts. */
  order: Schema.Array(Schema.Int),
  sources: Schema.optional(Schema.Unknown),
  coveredSince: Schema.optional(Schema.Unknown),
});
type ScanExtra = Omit<typeof SavedScan.Type, "order">;
const SavedScanJson = Schema.fromJsonString(SavedScan);
const decodeSavedScan = Schema.decodeUnknownEffect(SavedScanJson);
const encodeSavedScan = Schema.encodeEffect(SavedScanJson);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

// The checksum turns a damaged row into a decode error instead of other numbers.
const COMPRESSION = {
  params: {
    [NodeZlib.constants.ZSTD_c_compressionLevel]: 1,
    [NodeZlib.constants.ZSTD_c_checksumFlag]: 1,
  },
};

const encodeEntry = (path: string, entry: CachedFile) =>
  Option.liftThrowable(() =>
    NodeZlib.zstdCompressSync(
      [...makeScanCacheWriter()(new Map([[path, entry]]), {})].join(""),
      COMPRESSION,
    ),
  )();

/**
 * The scan cache as one compressed row per transcript, so neither side ever holds the whole cache as
 * text and a save writes only what changed. The file always holds one server's complete scan: a
 * server that finds another's revision there replaces everything instead of mixing the two.
 */
export const makeScanStore = Effect.fn("UsageScanStore.make")(function* (
  filePath: string,
  formats: ReadonlyMap<UsageProviderKind, TranscriptUsageFormat<unknown>>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  let saved:
    | {
        readonly revision: string;
        readonly ids: ReadonlyMap<string, number>;
        readonly entries: WeakSet<CachedFile>;
      }
    | undefined;

  // Opened per use, so a damaged file can be removed, also on Windows.
  const open = (options: { readonly readonly: boolean }) =>
    Layer.build(
      NodeSqliteClient.layer({ filename: filePath, ...options, writerWorker: !options.readonly }),
    ).pipe(Effect.map(Context.get(SqlClient.SqlClient)));

  const readRevision = (sql: SqlClient.SqlClient) =>
    sql<{ readonly revision: string }>`SELECT revision FROM scan`.pipe(
      Effect.map((rows) => rows[0]?.revision),
    );

  // Any other failure leaves the last complete scan in place.
  const removeIfDamaged = (error: unknown) =>
    SqlError.isSqlError(error) && isDamagedDatabase(error)
      ? Effect.forEach(["", "-wal", "-shm"], (suffix) =>
          fileSystem.remove(`${filePath}${suffix}`).pipe(Effect.ignore),
        )
      : Effect.void;

  const exists = fileSystem.exists(filePath).pipe(Effect.orElseSucceed(() => false));

  /** The revision on disk, which another server may have written since. */
  const revision = exists.pipe(
    Effect.flatMap((found) =>
      found ? open({ readonly: true }).pipe(Effect.flatMap(readRevision)) : Effect.undefined,
    ),
    Effect.scoped,
    Effect.catchCause(() => Effect.undefined),
    Effect.withTracerEnabled(false),
  );

  const readScan = Effect.fnUntraced(function* (pool: Map<string, UsageRecord>) {
    const sql = yield* open({ readonly: true });
    // One read transaction, so a save by another server cannot change rows between reads.
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [scan] = yield* sql<{ readonly revision: string; readonly value: string }>`
          SELECT revision, value FROM scan
        `;
        if (scan === undefined) return undefined;
        const { order, ...extra } = yield* decodeSavedScan(scan.value);
        const files: ScanCache = new Map();
        const ids = new Map<string, number>();
        const entries = new WeakSet<CachedFile>();
        for (const id of order) {
          const [row] = yield* sql<{ readonly entry: Uint8Array }>`
            SELECT entry FROM files WHERE id = ${id}
          `;
          const decoded = Option.liftThrowable(() =>
            NodeZlib.zstdDecompressSync(row!.entry).toString("utf8"),
          )().pipe(Option.flatMap(decodeJson), Option.getOrNull);
          for (const [path, entry] of decodeScanCache(decoded, formats, pool)) {
            files.set(path, entry);
            ids.set(path, id);
            entries.add(entry);
          }
          // Decoding a long transcript takes milliseconds; let other work run between them.
          yield* Effect.yieldNow;
        }
        const complete = files.size === order.length;
        // With rows this server cannot read, the next save starts over instead of leaving them behind.
        saved = complete ? { revision: scan.revision, ids, entries } : undefined;
        return { files, extra, complete };
      }),
    );
  }, Effect.scoped);

  /**
   * Undefined when nothing usable is saved. A damaged file is removed and costs a full scan. Rows
   * stand alone on disk; `pool` makes Claude's forked transcripts share their records again.
   */
  const load = (pool: Map<string, UsageRecord>) =>
    exists.pipe(
      Effect.flatMap((found) => (found ? readScan(pool) : Effect.undefined)),
      Effect.catch((error) =>
        Effect.logWarning("Usage cache unreadable; scanning again", { cause: error }).pipe(
          Effect.andThen(removeIfDamaged(error)),
          Effect.as(undefined),
        ),
      ),
      Effect.withTracerEnabled(false),
    );

  const save = Effect.fn("UsageScanStore.save")(
    function* (cache: ScanCache, extra: ScanExtra) {
      // Snapshot now: other scans change the cache while this one is written.
      const current = new Map(cache);
      // SQLite would create it readable by others. Appending nothing leaves an existing file alone.
      yield* fileSystem.writeFileString(filePath, "", { flag: "a", mode: 0o600 });
      const sql = yield* open({ readonly: false });
      yield* sql`PRAGMA journal_mode = WAL`;
      // A power cut can lose the last save, never leave half of one.
      yield* sql`PRAGMA synchronous = NORMAL`;
      const revision = NodeCrypto.randomUUID();
      const next = yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`CREATE TABLE IF NOT EXISTS files (id INTEGER PRIMARY KEY, entry BLOB NOT NULL)`;
          yield* sql`
            CREATE TABLE IF NOT EXISTS scan (revision TEXT PRIMARY KEY, value TEXT NOT NULL)
          `;
          const base =
            saved !== undefined && saved.revision === (yield* readRevision(sql))
              ? saved
              : undefined;
          if (base === undefined) yield* sql`DELETE FROM files`;
          const ids = new Map<string, number>();
          const entries = new WeakSet<CachedFile>();
          let nextId = 1;
          for (const id of base?.ids.values() ?? []) nextId = Math.max(nextId, id + 1);
          for (const [path, id] of base?.ids ?? []) {
            if (!current.has(path)) yield* sql`DELETE FROM files WHERE id = ${id}`;
          }
          for (const [path, entry] of current) {
            const id = base?.ids.get(path) ?? nextId++;
            if (base === undefined || !base.ids.has(path) || !base.entries.has(entry)) {
              const encoded = encodeEntry(path, entry);
              if (Option.isNone(encoded)) continue;
              yield* sql`INSERT OR REPLACE INTO files (id, entry) VALUES (${id}, ${encoded.value})`;
              yield* Effect.yieldNow;
            }
            ids.set(path, id);
            entries.add(entry);
          }
          const value = yield* encodeSavedScan({
            ...extra,
            order: [...ids.values()],
            // Coverage promises that every file is here.
            ...(ids.size === current.size ? {} : { coveredSince: {} }),
          });
          yield* sql`DELETE FROM scan`;
          yield* sql`INSERT INTO scan (revision, value) VALUES (${revision}, ${value})`;
          return { revision, ids, entries };
        }),
      );
      saved = next;
    },
    Effect.scoped,
    Effect.tapError(removeIfDamaged),
    Effect.withTracerEnabled(false),
  );

  return { load, save, revision, savedRevision: () => saved?.revision } as const;
});
