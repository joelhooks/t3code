import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { PortfolioSnapshotResponse } from "@t3tools/contracts/portfolio";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import * as Portfolio from "./portfolio.ts";
import * as ProcessRunner from "./processRunner.ts";

const NOW_MS = Date.parse("2026-06-01T12:00:00.000Z");
const FRESH_AT = "2026-06-01T11:30:00.000Z";
const EMPTY = { workstreams: [], providers: [], observedAt: null, stale: false };

const decodeResponse = Schema.decodeUnknownEffect(PortfolioSnapshotResponse);

const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const makePortfolio = (input: {
  readonly file?: string;
  readonly command?: string;
  readonly run?: ProcessRunner.ProcessRunner["Service"]["run"];
}) =>
  Portfolio.make({ getFilePath: () => input.file, getCommand: () => input.command }).pipe(
    Effect.provideService(
      ProcessRunner.ProcessRunner,
      ProcessRunner.ProcessRunner.of({
        run: input.run ?? (() => Effect.die("no command should run")),
      }),
    ),
  );

const makeSnapshotFile = Effect.fnUntraced(function* (content: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(yield* fs.makeTempDirectoryScoped(), "portfolio.json");
  yield* fs.writeFileString(file, content);
  yield* TestClock.setTime(NOW_MS);
  return file;
});

describe("Portfolio", () => {
  it.effect("returns an empty snapshot when neither source is configured", () =>
    Effect.gen(function* () {
      const service = yield* makePortfolio({ command: "  " });
      expect(yield* service.read()).toEqual(EMPTY);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("normalizes a sparse, partly invalid snapshot into the wire contract", () =>
    Effect.gen(function* () {
      const file = yield* makeSnapshotFile(
        JSON.stringify({
          observedAt: FRESH_AT,
          headline: "  On track  ",
          workstreams: [
            { name: "Search" },
            {
              id: "billing",
              name: "Billing",
              priority: 2,
              status: "Blocked",
              runningCount: 2.9,
              openCount: -1,
              activeWatchesCount: 1,
              progressPercent: 140,
              shipped7d: [9, 1, null, 3, 0, 0, 0, 2],
              managers: [{ label: "Billing lead", threadId: "thread-1" }, { threadId: "thread-2" }],
              modelMix: [{ model: "model-a", percent: 70 }, { model: "model-b" }],
              milestones: [
                { id: "m1", title: "Ship invoices", status: "in progress", estLeft: "2 h" },
                { title: "Refunds", status: "someday" },
              ],
              updatedAt: "not a date",
            },
            "not a row",
            {},
          ],
          providers: [
            { id: "a", label: "Provider A", percentLeft: 89, paceMultiplier: 4.1 },
            { id: "b", percentLeft: 10, paceMultiplier: 3, clearsReset: true, burn6h: [1, 2.5] },
            { id: "unknown-balance", label: "Unknown" },
          ],
        }),
      );
      const service = yield* makePortfolio({ file });
      const result = yield* service.read();
      yield* decodeResponse(result);

      expect(result).toMatchObject({ observedAt: FRESH_AT, stale: false, headline: "On track" });
      expect(result.workstreams.map(({ id }) => id)).toEqual(["Search", "billing"]);
      expect(result.workstreams[0]).toMatchObject({
        status: "active",
        priority: null,
        runningCount: 0,
        managers: [],
        shipped7d: [],
        milestones: [],
      });
      expect(result.workstreams[0]).not.toHaveProperty("shipped7dTotal");
      expect(result.workstreams[1]).toMatchObject({
        status: "blocked",
        runningCount: 2,
        openCount: 0,
        activeWatchesCount: 1,
        progressPercent: 100,
        shipped7d: [1, 0, 3, 0, 0, 0, 2],
        shipped7dTotal: 6,
        managers: [{ label: "Billing lead", threadId: "thread-1", environmentId: null }],
        modelMix: [{ model: "model-a", percent: 70 }],
        milestones: [
          { id: "m1", status: "in_progress", estLeft: "2 h", basis: null },
          { id: "Refunds", status: "queued" },
        ],
        updatedAt: null,
      });
      expect(result.providers).toMatchObject([
        { id: "a", percentLeft: 89, clearsReset: false, burn6h: [] },
        { id: "b", label: "b", clearsReset: true, burn6h: [1, 2.5] },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("marks snapshots older than two hours stale, by file age when undated", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dated = yield* makeSnapshotFile(
        JSON.stringify({ observedAt: "2026-06-01T09:59:59.000Z", providers: [] }),
      );
      const datedService = yield* makePortfolio({ file: dated });
      expect(yield* datedService.read()).toMatchObject({ stale: true });

      const undated = yield* makeSnapshotFile(JSON.stringify({ providers: [] }));
      const service = yield* makePortfolio({ file: undated });
      const modifiedAt = Date.parse("2026-06-01T10:00:00.000Z") / 1000;
      yield* fs.utimes(undated, modifiedAt, modifiedAt);
      expect(yield* service.read()).toMatchObject({
        observedAt: "2026-06-01T10:00:00.000Z",
        stale: false,
      });
      yield* TestClock.adjust("1 second");
      expect(yield* service.read()).toMatchObject({ stale: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("returns an empty snapshot for missing, malformed, and oversize files", () =>
    Effect.gen(function* () {
      const malformed = yield* makeSnapshotFile("{not valid json");
      const oversize = yield* makeSnapshotFile(
        JSON.stringify({ workstreams: [{ name: "x".repeat(512 * 1024) }] }),
      );
      for (const file of [`${malformed}.missing`, malformed, oversize]) {
        const service = yield* makePortfolio({ file });
        expect(yield* service.read()).toEqual(EMPTY);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("prefers the command and falls back to the file when it gives no snapshot", () =>
    Effect.gen(function* () {
      const file = yield* makeSnapshotFile(
        JSON.stringify({ observedAt: FRESH_AT, workstreams: [{ name: "from-file" }] }),
      );
      const fromCommand = JSON.stringify({ workstreams: [{ name: "from-command" }] });
      const timeout = new ProcessRunner.ProcessTimeoutError({
        command: "snapshot",
        argumentCount: 0,
        timeoutMs: 10_000,
      });
      const cases = [
        [Effect.succeed(output(fromCommand)), "from-command"],
        [Effect.succeed(output(fromCommand, 1)), "from-file"],
        [Effect.succeed(output('{"error":"unavailable"}')), "from-file"],
        [Effect.fail(timeout), "from-file"],
      ] as const;
      for (const [result, expected] of cases) {
        const service = yield* makePortfolio({ file, command: "snapshot", run: () => result });
        const { workstreams } = yield* service.read();
        expect(workstreams.map(({ name }) => name)).toEqual([expected]);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
