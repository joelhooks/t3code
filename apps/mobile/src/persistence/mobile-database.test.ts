import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { vi } from "vite-plus/test";

const openDatabaseAsync = vi.hoisted(() => vi.fn());

vi.mock("expo-sqlite", () => ({ openDatabaseAsync }));

import { appAtomRegistry } from "../state/atom-registry";
import { createCacheSave, saveDecisionInbox } from "./cache-save";
import * as MobileDatabase from "./mobile-database";

describe("offline pull request cache", () => {
  const environmentId =
    "cached-environment" as import("@t3tools/contracts/baseSchemas").EnvironmentId;
  const otherEnvironment =
    "other-environment" as import("@t3tools/contracts/baseSchemas").EnvironmentId;

  async function sqliteDatabase() {
    const { DatabaseSync } = await import("node:sqlite");
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA user_version = 1");
    const database = {
      execAsync: async (sql: string) => {
        sqlite.exec(sql);
      },
      runAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).run(...args),
      getFirstAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).get(...args),
      getAllAsync: async (sql: string, ...args: Array<string | number>) =>
        sqlite.prepare(sql).all(...args),
      withExclusiveTransactionAsync: async (run: (transaction: unknown) => Promise<void>) => {
        await run(database);
      },
      closeAsync: async () => {
        sqlite.close();
      },
    };
    openDatabaseAsync.mockResolvedValueOnce(database);
    return sqlite;
  }

  it.effect("refreshes only confirmed old inboxes and never counts failed or evicted saves", () =>
    Effect.gen(function* () {
      const sqlite = yield* Effect.promise(sqliteDatabase);
      const database = yield* MobileDatabase.make;
      const response = {
        source: "remote",
        items: [],
        counts: { now: 0, today: 0, later: 0, total: 0 },
        observedAt: null,
      };
      const save = (digest: string, refresh = false) =>
        saveDecisionInbox(database, { environmentId, response: { ...response, digest }, refresh });
      const changes = () => sqlite.prepare("SELECT total_changes() AS n").get()?.n;
      yield* save("A");
      yield* TestClock.adjust(600_000);
      yield* save("A", true);
      yield* TestClock.adjust(1);
      yield* save("A");
      expect(changes()).toBe(1);
      yield* save("A", true);
      expect(changes()).toBe(2);
      sqlite.exec(
        "CREATE TRIGGER full_disk BEFORE INSERT ON client_cache BEGIN SELECT RAISE(ABORT, 'full'); END",
      );
      yield* Effect.flip(save("B"));
      sqlite.exec("DROP TRIGGER full_disk");
      yield* save("B");
      expect(changes()).toBe(3);
      yield* saveDecisionInbox(database, {
        environmentId,
        response: { ...response, source: null },
      });
      yield* save("B");
      expect(changes()).toBe(5);
      yield* database.clearEnvironmentCache(environmentId);
      yield* save("B");
      expect(changes()).toBe(7);
      yield* saveDecisionInbox(database, { environmentId, response });
      yield* saveDecisionInbox(database, {
        environmentId,
        response: { ...response, observedAt: "later" },
      });
      expect(changes()).toBe(8);
    }),
  );

  it.effect("restores saved records and clears them with the environment", () =>
    Effect.gen(function* () {
      yield* Effect.promise(sqliteDatabase);
      const database = yield* MobileDatabase.make;
      yield* database.saveCache(environmentId, "pull-request", "v1:list", 1, '{"entries":[]}');
      yield* database.saveCache(otherEnvironment, "pull-request", "v1:list", 1, "other");
      expect(yield* database.loadCache(environmentId, "pull-request", "v1:list")).toEqual(
        Option.some('{"entries":[]}'),
      );
      yield* database.clearEnvironmentCache(environmentId);
      expect((yield* database.loadCache(environmentId, "pull-request", "v1:list"))._tag).toBe(
        "None",
      );
      expect((yield* database.loadCache(otherEnvironment, "pull-request", "v1:list"))._tag).toBe(
        "Some",
      );
    }),
  );

  it.effect(
    "finishes a save nobody waits for, for every environment and the newest state last",
    () =>
      Effect.gen(function* () {
        const sqlite = yield* Effect.promise(sqliteDatabase);
        const runtime = Atom.runtime(MobileDatabase.layer);
        yield* AtomRegistry.mount(appAtomRegistry, runtime);
        const slowDisk = yield* Deferred.make<void>();
        const started: Array<string> = [];
        const save = createCacheSave(runtime, {
          label: "test:save",
          save: (
            database,
            input: { readonly environmentId: typeof environmentId; readonly payload: string },
          ) => {
            started.push(input.payload);
            return Effect.andThen(
              input.payload === "one" ? Deferred.await(slowDisk) : Effect.void,
              database.saveCache(input.environmentId, "decision-inbox", "latest", 1, input.payload),
            );
          },
        });
        // Ends after what the registry has queued, such as dropping atoms nobody mounts.
        const registrySettled = Effect.callback<void>((resume) => {
          appAtomRegistry.schedulerAsync
            .makeDispatcher()
            .scheduleTask(() => resume(Effect.void), 0);
        });

        save({ environmentId, payload: "one" });
        yield* registrySettled;
        save({ environmentId, payload: "two" });
        save({ environmentId, payload: "three" });
        save({ environmentId: otherEnvironment, payload: "other" });
        yield* registrySettled;
        yield* Deferred.succeed(slowDisk, undefined);
        yield* registrySettled;

        const rows = sqlite.prepare("SELECT environment_id AS id, payload FROM client_cache").all();
        expect(rows.map(({ id, payload }) => `${id}: ${payload}`)).toEqual([
          `${environmentId}: three`,
          `${otherEnvironment}: other`,
        ]);
        // "two" was out of date before its turn came.
        expect(started).toEqual(["one", "other", "three"]);
      }),
  );

  it.effect(
    "trims pull-request caches by expiry, count, and UTF-8 bytes without touching other scopes",
    () =>
      Effect.gen(function* () {
        const sqlite = yield* Effect.promise(sqliteDatabase);
        const database = yield* MobileDatabase.make;
        const now = 1_700_000_000_000;
        using _now = vi.spyOn(Date, "now").mockReturnValue(now);

        const insert = sqlite.prepare(
          `INSERT INTO client_cache (environment_id, kind, cache_key, schema_version, payload, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
        );
        // 30-day expired entry and other environment / kind entries that must be untouched.
        insert.run(
          environmentId,
          "pull-request",
          "expired",
          "old",
          now - 30 * 24 * 60 * 60_000 - 1,
        );
        insert.run(
          otherEnvironment,
          "pull-request",
          "other-env",
          "x".repeat(1024),
          now - 40 * 24 * 60 * 60_000,
        );
        insert.run(environmentId, "other-kind", "other-kind", "keep", now - 40 * 24 * 60 * 60_000);

        // Fill 8 entries of 4 MiB each using 4-byte UTF-8 emojis (1,048,576 code points = 4 MiB)
        // plus tied timestamps to exercise deterministic `ORDER BY updated_at DESC, cache_key` eviction.
        const fourMibUtf8 = "😀".repeat(1024 * 1024);
        for (let index = 0; index < 8; index += 1) {
          insert.run(environmentId, "pull-request", `patch-${index}`, fourMibUtf8, now - 1_000);
        }

        // Adding a newest entry pushes total over 32 MiB, evicting the expired entry and `patch-7` (highest key on tie).
        yield* database.saveCache(environmentId, "pull-request", "newest", 1, "ok");

        const remaining = (
          sqlite
            .prepare(
              "SELECT cache_key FROM client_cache WHERE environment_id = ? AND kind = 'pull-request' ORDER BY cache_key",
            )
            .all(environmentId) as Array<{ readonly cache_key: string }>
        ).map((row) => row.cache_key);

        expect(remaining).toEqual([
          "newest",
          "patch-0",
          "patch-1",
          "patch-2",
          "patch-3",
          "patch-4",
          "patch-5",
          "patch-6",
        ]);

        // Verify other environment and other kind rows survived intact.
        const untouched = sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM client_cache WHERE environment_id = ? OR kind = ?",
          )
          .get(otherEnvironment, "other-kind") as { readonly count: number };
        expect(untouched.count).toBe(2);

        // Verify 256-row cap with small entries.
        sqlite.exec(
          `DELETE FROM client_cache WHERE environment_id = '${environmentId}' AND kind = 'pull-request'`,
        );
        for (let index = 0; index < 257; index += 1) {
          insert.run(
            environmentId,
            "pull-request",
            `row-${String(index).padStart(3, "0")}`,
            "x",
            now - 1_000,
          );
        }
        yield* database.saveCache(environmentId, "pull-request", "row-top", 1, "x");
        const countRow = sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM client_cache WHERE environment_id = ? AND kind = 'pull-request'",
          )
          .get(environmentId) as { readonly count: number };
        expect(countRow.count).toBe(256);
      }),
  );

  it.effect("skips schema migration on reopen once user_version is current", () =>
    Effect.gen(function* () {
      const { DatabaseSync } = yield* Effect.promise(() => import("node:sqlite"));
      const sqlite = new DatabaseSync(":memory:");
      sqlite.exec("PRAGMA user_version = 1");
      const withExclusiveTransactionAsync = vi.fn(
        async (run: (transaction: unknown) => Promise<void>) => {
          await run(database);
        },
      );
      const database = {
        execAsync: async (sql: string) => {
          sqlite.exec(sql);
        },
        runAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).run(...args),
        getFirstAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).get(...args),
        getAllAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).all(...args),
        withExclusiveTransactionAsync,
        closeAsync: async () => undefined,
      };
      openDatabaseAsync.mockResolvedValueOnce(database).mockResolvedValueOnce(database);

      const first = yield* MobileDatabase.make;
      yield* first.saveCache(environmentId, "shell", "snapshot", 1, '{"ok":true}');
      expect(withExclusiveTransactionAsync).toHaveBeenCalledTimes(1);

      const reopened = yield* MobileDatabase.make;
      expect(withExclusiveTransactionAsync).toHaveBeenCalledTimes(1);
      expect(yield* reopened.loadCache(environmentId, "shell", "snapshot")).toEqual(
        Option.some('{"ok":true}'),
      );
      sqlite.close();
    }),
  );
});
