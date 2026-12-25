import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as RealServer from "../../testkit/RealServer.ts";
import type { AwakesKillPoint } from "./faultInjection.ts";

type World = RealServer.RealServer["Service"];

const LABEL = "marker file";
const INSTRUCTION = "Read the marker and carry on.";
const MATCHED: AwakesKillPoint = "after_match_before_send";
const ACCEPTED: AwakesKillPoint = "after_send_before_provider_prompt";

const startArmed = Effect.fnUntraced(function* (world: World) {
  yield* world.restore("thread");
  const server = yield* world.start({ threadId: world.threadId });
  yield* world.ready(server);
  yield* world.arm(world.threadId, {
    action: "start",
    label: LABEL,
    condition: `test -f '${world.marker}'`,
    intervalSeconds: 1,
    instruction: INSTRUCTION,
  });
  return server;
});

/** The files of a server killed after it armed a watch, before the marker exists. Made once. */
const killArmed = Effect.fnUntraced(function* (world: World) {
  if (yield* world.hasSaved("armed")) return yield* world.restore("armed");
  const server = yield* startArmed(world);
  yield* server.kill;
  expect((yield* world.watch).status).toBe("active");
  expect(yield* world.wakesTaken).toHaveLength(0);
  yield* world.save("armed");
});

const createMarker = Effect.fnUntraced(function* (world: World) {
  yield* (yield* FileSystem.FileSystem).writeFileString(world.marker, "");
});

/** The server ended itself at the point, rather than being killed by anything else. */
const expectKilledAt = Effect.fnUntraced(function* (
  world: World,
  server: RealServer.Running,
  point: AwakesKillPoint,
) {
  yield* world.killed(server);
  const kills = yield* (yield* FileSystem.FileSystem).readFileString(world.killMarker);
  expect(kills.trim().split("\n").at(-1)).toBe(`${point} ${server.pid}`);
});

/** The files of a server killed once it had saved the match and before it sent the wake. Made once. */
const killMatched = Effect.fnUntraced(function* (world: World) {
  if (yield* world.hasSaved("matched")) return yield* world.restore("matched");
  yield* killArmed(world);
  yield* createMarker(world);
  const cut = yield* world.start({ threadId: world.threadId, killAt: MATCHED });
  yield* expectKilledAt(world, cut, MATCHED);
  expect((yield* world.watch).status).toBe("satisfied");
  expect(yield* world.wakeRuns).toHaveLength(0);
  yield* world.save("matched");
});

/** A power cut can lose the main database's last commits while the watch file keeps its own. */
const loseTheSend = Effect.fnUntraced(function* (world: World) {
  expect(yield* world.wakesTaken).toHaveLength(1);
  yield* world.restoreMainDatabase("matched");
  expect(yield* world.wakesTaken).toHaveLength(0);
  expect(yield* world.wakeRuns).toHaveLength(0);
  expect((yield* world.watch).facts).toMatchObject({ deliveries: 1, pending: [] });
});

/** Waits until nothing is owed, queued or running, so no second prompt is still to come. */
const expectOneWake = Effect.fnUntraced(function* (world: World, server: RealServer.Running) {
  yield* world.eventually(
    server,
    "the wake settled",
    Effect.gen(function* () {
      const { status, facts } = yield* world.watch;
      const settled =
        status === "satisfied" &&
        facts.deliveries === 1 &&
        facts.pending.length === 0 &&
        facts.turn === null &&
        (yield* world.openRuns) === 0 &&
        // A watch whose wake the main database lost looks settled until the server notices.
        (yield* world.wakesTaken).length > 0;
      return settled ? true : undefined;
    }),
  );
  const taken = yield* world.wakesTaken;
  expect(taken).toHaveLength(1);
  expect(taken[0]).toContain(LABEL);
  expect(taken[0]).toContain(INSTRUCTION);
});

const waitOf = (world: World, label: string) =>
  world.watches.pipe(
    Effect.map((all) => all.find((watch) => watch.label === label)?.facts.pending[0]),
  );

// Each of these servers dies whenever it sends a wake, so one that stays up has sent none.
const dyingAtWakes = (world: World) => ({ threadId: world.threadId, killAt: ACCEPTED });

/** Kills three more servers on a wake that one has cut, and returns one that set it aside. */
const cutShort = Effect.fnUntraced(function* (world: World, label: string) {
  for (const _restart of [1, 2, 3]) {
    yield* expectKilledAt(world, yield* world.start(dyingAtWakes(world)), ACCEPTED);
  }
  const server = yield* world.start(dyingAtWakes(world));
  yield* world.ready(server);
  yield* world.eventually(
    server,
    `the ${label} wake was set aside`,
    waitOf(world, label).pipe(
      Effect.map((wake) =>
        wake?.accepted === false && wake.wait?.cause === "restart_limit" ? true : undefined,
      ),
    ),
  );
  return server;
});

/** One wake is set aside, and a second watch's was cut by the first server that sent it. Made once. */
const killTwoWakes = Effect.fnUntraced(function* (world: World) {
  if (yield* world.hasSaved("two cut")) return yield* world.restore("two cut");
  const fs = yield* FileSystem.FileSystem;
  yield* world.restore("thread");
  const labels = ["first", "second", "third"];
  for (const label of labels) {
    yield* world.saveArmed({
      label,
      command: `test -f '${world.fileAt(label)}'`,
      instruction: `Act on ${label}.`,
    });
  }
  yield* fs.writeFileString(world.fileAt("first"), "");
  yield* expectKilledAt(world, yield* world.start(dyingAtWakes(world)), ACCEPTED);
  const one = yield* cutShort(world, "first");
  // Before the second wake: once a real minute has passed, the server sends that one, and dies.
  const person = yield* world.person(one);
  yield* fs.writeFileString(world.fileAt("second"), "");
  // The server can be gone before it answers.
  yield* person.advanceClock(70_000).pipe(Effect.ignore, Effect.raceFirst(one.died));
  yield* expectKilledAt(world, one, ACCEPTED);
  yield* world.save("two cut");
});

/** Real servers on real files, ended by SIGKILL. What counts is the prompts the provider took. */
it.layer(RealServer.layer.pipe(Layer.provideMerge(NodeServices.layer)), {
  excludeTestServices: true,
})("awakes across a killed server", (it) => {
  it.effect("wakes once when nothing goes wrong", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const server = yield* startArmed(world);
      yield* createMarker(world);
      yield* expectOneWake(world, server);
      expect(yield* world.promptsAtAgent(INSTRUCTION)).toBe(1);
    }),
  );

  it.effect("wakes once when killed before the match", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      yield* killArmed(world);
      const server = yield* world.start({ threadId: world.threadId });
      yield* createMarker(world);
      yield* expectOneWake(world, server);
      expect(yield* world.promptsAtAgent(INSTRUCTION)).toBe(1);
    }),
  );

  it.effect("wakes once when killed between the match and the send", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      yield* killMatched(world);
      yield* expectOneWake(world, yield* world.start({ threadId: world.threadId }));
      expect(yield* world.promptsAtAgent(INSTRUCTION)).toBe(1);
    }),
  );

  it.effect("wakes once when killed between the send and the prompt", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      yield* killArmed(world);
      yield* createMarker(world);
      const cut = yield* world.start({ threadId: world.threadId, killAt: ACCEPTED });
      yield* expectKilledAt(world, cut, ACCEPTED);
      expect(yield* world.wakeRuns).toHaveLength(1);
      expect(yield* world.wakesTaken).toHaveLength(0);

      yield* expectOneWake(world, yield* world.start({ threadId: world.threadId }));
      expect(yield* world.promptsAtAgent(INSTRUCTION)).toBe(1);
    }),
  );

  it.effect("keeps a wake owed to a chat it cannot read, and sends it once when it can again", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      yield* killArmed(world);
      yield* createMarker(world);
      const cut = yield* world.start({ threadId: world.threadId, killAt: ACCEPTED });
      yield* expectKilledAt(world, cut, ACCEPTED);
      const [run] = yield* world.wakeRuns;
      const setRunStatus = (status: string) =>
        world.rewrite(
          "statev2.sqlite",
          `UPDATE orchestration_v2_projection_runs
           SET payload_json = json_set(payload_json, '$.status', '${status}')
           WHERE payload_json ->> '$.userMessageId' LIKE 'message:awakes:%'`,
        );
      yield* setRunStatus("from-a-newer-build");

      const server = yield* world.start({ threadId: world.threadId });
      yield* world.ready(server);
      // Another chat's whole turn: the server works, and has had the time to send the wake.
      yield* world.startThread;
      expect(yield* world.promptsAtAgent(INSTRUCTION)).toBe(0);
      expect((yield* world.watch).facts).toMatchObject({ deliveries: 0, pending: [{}] });
      yield* server.kill;

      yield* setRunStatus(run?.status ?? "");
      yield* expectOneWake(world, yield* world.start({ threadId: world.threadId }));
      expect(yield* world.promptsAtAgent(INSTRUCTION)).toBe(1);
    }),
  );

  it.effect("stops after three restarts that all cut the prompt, and says so", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      yield* killArmed(world);
      yield* createMarker(world);
      const killed = { threadId: world.threadId, killAt: ACCEPTED };
      yield* expectKilledAt(world, yield* world.start(killed), ACCEPTED);
      for (const _restart of [1, 2, 3]) {
        yield* expectKilledAt(world, yield* world.start(killed), ACCEPTED);
        expect(yield* world.notices).toEqual([]);
      }

      // Still set to kill itself, so staying up proves it did not try the prompt again.
      const server = yield* world.start(killed);
      const notices = yield* world.eventually(
        server,
        "the thread said the wake is paused",
        world.notices.pipe(Effect.map((all) => (all.length === 0 ? undefined : all))),
      );
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("stopped 3 times before this wake reached the agent");
      yield* world.ready(server);
      // Its watch keeps it, so that it holds back nothing else in the thread.
      yield* world.eventually(
        server,
        "the wake left the queue",
        world.queue.pipe(Effect.map((queue) => (queue.length === 0 ? true : undefined))),
      );
      expect(yield* world.wakeRuns).toEqual([{ status: "cancelled", hold: "restart_limit" }]);
      expect((yield* world.watch).facts.pending).toMatchObject([
        { wait: { reason: "person", until: null } },
      ]);
      expect(yield* world.notices).toEqual(notices);
      expect(yield* world.wakesTaken).toHaveLength(0);
      expect(yield* world.promptsAtAgent(INSTRUCTION)).toBe(0);
    }),
  );

  it.effect("wakes once when a power cut loses a wake whose turn had ended", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      yield* killMatched(world);
      const lost = yield* world.start({ threadId: world.threadId });
      yield* expectOneWake(world, lost);
      yield* lost.kill;
      yield* loseTheSend(world);
      // The engine leaves a thread idle this long between wakes.
      yield* world.ageLastTurn(60_000);

      yield* expectOneWake(world, yield* world.start({ threadId: world.threadId }));
    }),
  );

  it.effect("wakes once when a power cut loses a wake in the middle of its turn", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const fs = yield* FileSystem.FileSystem;
      yield* killMatched(world);
      yield* fs.writeFileString(world.holdPath, "");
      const lost = yield* world.start({ threadId: world.threadId });
      yield* world.eventually(
        lost,
        "the watch noted the wake as taken",
        world.watch.pipe(Effect.map(({ facts }) => (facts.turn === null ? undefined : true))),
      );
      yield* lost.kill;
      yield* fs.remove(world.holdPath);
      yield* loseTheSend(world);

      yield* expectOneWake(world, yield* world.start({ threadId: world.threadId }));
    }),
  );

  it.effect("test 28: tries a second watch after a wake was cut short", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      yield* killTwoWakes(world);
      expect(yield* waitOf(world, "first")).toMatchObject({
        accepted: false,
        wait: { cause: "restart_limit" },
      });
      expect(yield* world.wakeRuns).toHaveLength(2);
      expect(yield* world.promptsAtAgent("Act on ")).toBe(0);
    }),
  );

  it.effect("test 28: tries no third watch after two wakes were cut short", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const fs = yield* FileSystem.FileSystem;
      yield* killTwoWakes(world);
      const two = yield* cutShort(world, "second");
      yield* fs.writeFileString(world.fileAt("third"), "");
      const back = yield* world.person(two);
      yield* world.eventually(
        two,
        "the third wake waited behind a broken thread",
        waitOf(world, "third").pipe(
          Effect.map((wake) => (wake?.wait?.cause === "broken_thread" ? true : undefined)),
        ),
      );
      yield* back.advanceClock(24 * 60 * 60_000);
      expect(yield* back.listWatches).toHaveLength(3);
      expect(yield* world.queue).toEqual([]);
      expect(yield* world.promptsAtAgent("Act on ")).toBe(0);
      yield* two.kill;

      const fixed = yield* world.start({ threadId: world.threadId });
      yield* world.ready(fixed);
      const returned = yield* world.person(fixed);
      const [first] = (yield* returned.listWatches).filter(({ label }) => label === "first");
      yield* returned.runWake(first?.id ?? "missing");
      const arrived = (label: string) =>
        world.eventually(
          fixed,
          `the ${label} wake arrived`,
          Effect.gen(function* () {
            const count = yield* world.promptsAtAgent(`Act on ${label}.`);
            return count === 1 && (yield* world.openRuns) === 0 ? true : undefined;
          }),
        );
      yield* arrived("first");
      yield* returned.advanceClock(70_000);
      yield* arrived("third");
      expect(yield* returned.listWatches).toMatchObject([
        { label: "second", waitingWake: { reason: "person", retryAt: null } },
      ]);
    }),
  );
});
