import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import * as HomeSummary from "./homeSummary.ts";

const NOW_ISO = "2026-06-01T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

describe("HomeSummary", () => {
  it.effect("returns empty summary with zero disk access when env path is unset", () =>
    Effect.gen(function* () {
      const service = yield* HomeSummary.make({ getFilePath: () => undefined });
      const result = yield* service.read();
      expect(result).toEqual({
        summary: null,
        observedAt: null,
        stale: false,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads explicit summary, collapses whitespace, and clamps to 160 chars", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const file = path.join(dir, "summary.json");
      const longHeadline = `  Line one\n\t${"a".repeat(200)}  `;
      yield* fs.writeFileString(
        file,
        JSON.stringify({
          observedAt: "2026-06-01T11:30:00.000Z",
          summary: longHeadline,
          counts: { urgent: 1, running: 2 },
        }),
      );
      yield* TestClock.setTime(NOW_MS);

      const service = yield* HomeSummary.make({ getFilePath: () => file });
      const result = yield* service.read();
      expect(result.stale).toBe(false);
      expect(result.observedAt).toBe("2026-06-01T11:30:00.000Z");
      expect(result.summary).not.toBeNull();
      expect(result.summary!.length).toBeLessThanOrEqual(160);
      expect(result.summary!.startsWith("Line one a")).toBe(true);
      expect(result.summary!.endsWith("…")).toBe(true);
      expect(result.counts).toEqual({ urgent: 1, running: 2 });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("synthesizes a compact summary from structured counts and handles all-clear", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const file = path.join(dir, "counts.json");
      yield* TestClock.setTime(NOW_MS);

      yield* fs.writeFileString(
        file,
        JSON.stringify({
          updatedAt: "2026-06-01T11:45:00.000Z",
          counts: { urgent: 2, hands: 4, t3Pending: 2 },
        }),
      );
      const service = yield* HomeSummary.make({ getFilePath: () => file });
      expect(yield* service.read()).toEqual({
        summary: "2 urgent · 6 waiting",
        observedAt: "2026-06-01T11:45:00.000Z",
        stale: false,
        counts: { urgent: 2, waiting: 6 },
      });

      yield* fs.writeFileString(
        file,
        JSON.stringify({
          observedAt: "2026-06-01T11:55:00.000Z",
          counts: { urgent: 0, waiting: 0, running: 0 },
        }),
      );
      expect(yield* service.read()).toEqual({
        summary: "All clear",
        observedAt: "2026-06-01T11:55:00.000Z",
        stale: false,
        counts: { urgent: 0, waiting: 0, running: 0 },
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("marks entries older than two hours as stale", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const file = path.join(dir, "stale.json");
      yield* TestClock.setTime(NOW_MS);

      yield* fs.writeFileString(
        file,
        JSON.stringify({
          observedAt: "2026-06-01T09:59:59.000Z",
          headline: "Old status",
        }),
      );
      const service = yield* HomeSummary.make({ getFilePath: () => file });
      expect(yield* service.read()).toEqual({
        summary: "Old status",
        observedAt: "2026-06-01T09:59:59.000Z",
        stale: true,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("swallows missing, malformed, and oversize files gracefully", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      yield* TestClock.setTime(NOW_MS);

      const missing = yield* HomeSummary.make({
        getFilePath: () => path.join(dir, "does-not-exist.json"),
      });
      expect(yield* missing.read()).toEqual({ summary: null, observedAt: null, stale: false });

      const malformedPath = path.join(dir, "bad.json");
      yield* fs.writeFileString(malformedPath, "{not valid json");
      const malformed = yield* HomeSummary.make({ getFilePath: () => malformedPath });
      expect(yield* malformed.read()).toEqual({ summary: null, observedAt: null, stale: false });

      const oversizePath = path.join(dir, "huge.json");
      yield* fs.writeFileString(oversizePath, JSON.stringify({ summary: "x".repeat(70_000) }));
      const oversize = yield* HomeSummary.make({ getFilePath: () => oversizePath });
      expect(yield* oversize.read()).toEqual({ summary: null, observedAt: null, stale: false });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
