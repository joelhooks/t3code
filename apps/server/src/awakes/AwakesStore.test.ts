import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as AwakesStore from "./AwakesStore.ts";
import { createWatch } from "./watchState.ts";

const watch = (id: string) =>
  createWatch(
    {
      id,
      threadId: ThreadId.make("thread"),
      projectId: ProjectId.make("project"),
      label: id,
      definition: {
        kind: "until",
        cwd: "/repo",
        command: "true",
        intervalMs: 1_000,
        checkTimeoutMs: 1_000,
        expiresAt: null,
        wake: "agent",
        instruction: "Go on.",
      },
    },
    0,
  );

/** A store that lives until its scope closes, as the server's does, and the file it writes. */
const makeHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "awakes-store-" });
  const layer = AwakesStore.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(home, home)),
    Layer.provide(NodeServices.layer),
    Layer.fresh,
  );
  const open = (scope: Scope.Scope) =>
    Layer.buildWithScope(layer, scope).pipe(Effect.map(Context.get(AwakesStore.AwakesStore)));
  return { open, file: path.join(home, "userdata", "awakes.sqlite") };
});

it.live(
  "a save the disk holds up stops nothing else, and a shutdown waits for it and the next",
  () =>
    Effect.gen(function* () {
      const { open, file } = yield* makeHome;
      const server = yield* Scope.make();
      const store = yield* open(server);
      yield* store.load;

      using disk = new NodeSqlite.DatabaseSync(file);
      disk.exec("BEGIN IMMEDIATE");
      const service = yield* Scope.fork(server);
      for (const id of ["under way", "behind it"]) {
        yield* store
          .save(watch(id))
          .pipe(Effect.forkIn(service, { startImmediately: true }), Effect.asVoid);
      }
      const shutdown = yield* Effect.forkChild(Scope.close(server, Exit.void), {
        startImmediately: true,
      });
      disk.exec("COMMIT");
      yield* Fiber.join(shutdown);

      const saved = yield* Effect.flatMap(open(yield* Effect.scope), ({ load }) => load);
      expect(saved.map(({ id }) => id)).toEqual(["under way", "behind it"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("a damaged file costs the watches, and not the server's start", () =>
  Effect.gen(function* () {
    const { open, file } = yield* makeHome;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, "This is not a database. ".repeat(100));

    const store = yield* open(yield* Effect.scope);
    expect(yield* Effect.flip(store.load)).toMatchObject({ operation: "open" });
    expect(yield* Effect.flip(store.save(watch("late")))).toMatchObject({ operation: "open" });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
