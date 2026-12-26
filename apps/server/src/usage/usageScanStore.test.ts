import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";

import type { CachedFile, ScanCache } from "./usageScanCache.ts";
import { makeScanStore } from "./usageScanStore.ts";
import { TEST_FORMAT_MAP } from "./usageTestFormats.ts";

const record = (outputTokens: number): UsageRecord => ({
  provider: "claude",
  timestampMs: 1_786_000_000_000,
  model: "claude-fable-5",
  sessionId: "session",
  totals: {
    uncachedInputTokens: 2,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens,
    reasoningTokens: 0,
  },
  reportedCostUsd: null,
  speed: "standard",
  dedupeKey: `msg_${outputTokens}:`,
});

const file = (...tokens: readonly number[]): CachedFile => ({
  size: 10,
  mtimeMs: 100,
  provider: "claude",
  records: tokens.map(record),
  tailRecords: [],
  malformedRecords: [],
  position: { resumeOffset: 10, guardLength: 10, guardHash: 1, state: null },
});

const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = `${yield* fileSystem.makeTempDirectoryScoped()}/cache.sqlite`;
  const server = makeScanStore(path, TEST_FORMAT_MAP);
  const restart = server.pipe(Effect.flatMap((store) => store.load(new Map())));
  const edit = (sql: string) => {
    const db = new NodeSqlite.DatabaseSync(path);
    db.exec(sql);
    db.close();
  };
  return { fileSystem, path, server, restart, edit };
});

describe("usage scan store", () => {
  it.effect("holds one server's complete scan when two servers share the file", () =>
    Effect.gen(function* () {
      const { server, restart } = yield* setup;
      const [first, second] = [yield* server, yield* server];
      const mine: ScanCache = new Map([
        ["/b", file(1)],
        ["/a", file(2, 3)],
      ]);
      yield* first.save(mine, { coveredSince: { claude: 1 } });
      yield* second.load(new Map());
      yield* second.save(new Map([["/other", file(9)]]), {});
      assert.deepStrictEqual([...(yield* restart)!.files.keys()], ["/other"]);

      mine.set("/c", file(4));
      yield* first.save(mine, { coveredSince: { claude: 1 } });
      const restored = yield* restart;
      assert.deepStrictEqual([...restored!.files], [...mine]);
      assert.deepStrictEqual(restored!.extra, { coveredSince: { claude: 1 } });
      assert.isTrue(restored!.complete);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the last complete scan when a save fails partway", () =>
    Effect.gen(function* () {
      const { server, restart, edit } = yield* setup;
      const store = yield* server;
      const files: ScanCache = new Map([
        ["/a", file(1)],
        ["/b", file(2)],
      ]);
      yield* store.save(files, {});
      edit(`CREATE TRIGGER fail BEFORE INSERT ON files WHEN new.id = 3
            BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
      const changed: ScanCache = new Map([
        ["/a", file(5)],
        ["/c", file(6)],
      ]);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(store.save(changed, {}))));
      assert.deepStrictEqual([...(yield* restart)!.files], [...files]);

      edit("DROP TRIGGER fail");
      yield* store.save(changed, {});
      assert.deepStrictEqual([...(yield* restart)!.files], [...changed]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("drops a damaged transcript, and replaces a file that is not a database", () =>
    Effect.gen(function* () {
      const { fileSystem, path, server, restart, edit } = yield* setup;
      const store = yield* server;
      const files: ScanCache = new Map([
        ["/a", file(1)],
        ["/b", file(2)],
      ]);
      yield* store.save(files, {});
      edit(
        "UPDATE files SET entry = CAST(substr(entry, 1, length(entry) - 1) || x'00' AS BLOB) WHERE id = 1",
      );
      const damaged = yield* restart;
      assert.deepStrictEqual([...damaged!.files.keys()], ["/b"]);
      assert.isFalse(damaged!.complete);

      yield* fileSystem.writeFileString(path, "not a database ".repeat(1000));
      assert.isUndefined(yield* restart);
      assert.isFalse(yield* fileSystem.exists(path));
      yield* store.save(files, {});
      assert.deepStrictEqual([...(yield* restart)!.files], [...files]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
