import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  EVERY_WAKE,
  awaitSetAside,
  awaitWait,
  endLongTurn,
  expectHeldForAPerson,
  expectOneWake,
  instructionOf,
  queueWake,
  startArmed,
  startLongTurn,
  touch,
  wakeSettled,
  watchOf,
} from "../../testkit/AwakesWorld.ts";
import * as RealServer from "../../testkit/RealServer.ts";

/** A Stop holds every wake across a server that is killed as well. */
it.layer(RealServer.layer.pipe(Layer.provideMerge(NodeServices.layer)), {
  excludeTestServices: true,
})("wakes of a stopped thread, across a killed server", (it) => {
  it.effect("keeps a wake back that a Stop caught on its way to the agent", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { server, person } = yield* startArmed(world, ["build"], {
        holdAt: "before_prompt_leaves",
      });
      // Arming took turns of its own; only a wake's prompt is held.
      yield* touch(world.fileAt("build"));
      yield* world.eventually(
        server,
        "the wake was starting",
        world.wakeRuns.pipe(
          Effect.map(
            ([run]) => run?.status === "starting" || run?.status === "running" || undefined,
          ),
        ),
      );
      yield* person.stop;
      yield* awaitWait(world, server, "build", "stop");
      yield* server.kill;

      const again = yield* world.start({ threadId: world.threadId });
      yield* world.ready(again);
      const back = yield* world.person(again);
      yield* expectHeldForAPerson(world, back, 0);
      yield* back.say("carry on");
      yield* world.eventually(again, "the wake settled", wakeSettled(world, "build"));
      yield* world.mail(world.threadId, "mail after");
      expect(yield* world.promptsAtAgent(EVERY_WAKE)).toBe(1);
    }),
  );

  it.effect.each([
    ["before_held_wake_is_noted", "sends a message"],
    ["before_held_wake_leaves_queue", "runs the wake"],
    ["after_held_wake_left_queue", "drops the wake"],
    ["after_held_wake_left_queue", "sends a message"],
  ] as const)("keeps a held wake once when killed %s, until a person %s", ([point, act]) =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { server, person } = yield* startArmed(world, ["build"], { killAt: point });
      yield* startLongTurn(world, server, person);
      yield* queueWake(world, server, "build");
      // The server can be gone before it answers.
      yield* person.stop.pipe(Effect.ignore, Effect.raceFirst(server.died));
      yield* world.killed(server);
      expect((yield* world.queue).map(({ held }) => held)).toEqual(
        point === "after_held_wake_left_queue" ? [] : [true],
      );
      yield* endLongTurn(world);

      const again = yield* world.start({ threadId: world.threadId });
      yield* world.ready(again);
      yield* awaitSetAside(world, again, "build");
      const back = yield* world.person(again);
      const { id } = yield* watchOf(world, "build");
      expect(yield* back.listWatches).toMatchObject([
        { id, deliveries: 0, waitingWake: { reason: "stop", retryAt: null } },
      ]);
      yield* expectHeldForAPerson(world, back, 0);
      if (act === "drops the wake") {
        yield* back.cancelWatch(id);
        yield* back.say("carry on");
        yield* world.mail(world.threadId, "mail after");
        expect(yield* back.listWatches).toEqual([]);
        expect(yield* world.promptsAtAgent(instructionOf("build"))).toBe(0);
        return;
      }
      if (act === "sends a message") yield* back.say("carry on");
      else yield* back.runWake(id);
      yield* expectOneWake(world, again, "build");
    }),
  );

  it.effect.each(["runs it", "drops it"] as const)(
    "moves a wake over that the last version left held in the queue, and a person %s",
    (act) =>
      Effect.gen(function* () {
        const world = yield* RealServer.RealServer;
        const { server, person } = yield* startArmed(world, ["build"], {
          killAt: "before_held_wake_is_noted",
        });
        yield* startLongTurn(world, server, person);
        yield* queueWake(world, server, "build");
        yield* person.stop.pipe(Effect.ignore, Effect.raceFirst(server.died));
        yield* world.killed(server);
        yield* endLongTurn(world);
        // That version noted the wait as a person's, and not who had stopped the thread.
        yield* world.rewrite(
          "awakes.sqlite",
          `UPDATE awakes_watches SET watch_json = json_set(watch_json, '$.facts.pending[0].wait',
             json('{"reason":"person","since":1,"until":null,"tries":0}'))`,
        );
        yield* world.rewrite(
          "statev2.sqlite",
          `UPDATE orchestration_v2_projection_threads
           SET payload_json = json_remove(payload_json, '$.wakeStop.stoppedBy')`,
        );
        expect((yield* world.queue).map(({ held }) => held)).toEqual([true]);

        const updated = yield* world.start({ threadId: world.threadId });
        yield* world.ready(updated);
        yield* awaitSetAside(world, updated, "build");
        const back = yield* world.person(updated);
        const [waiting] = yield* back.listWatches;
        expect(waiting?.failureMessage).toContain("this thread was stopped");
        yield* updated.kill;

        // Moved once: the next start finds nothing left to move.
        const again = yield* world.start({ threadId: world.threadId });
        yield* world.ready(again);
        const returned = yield* world.person(again);
        yield* expectHeldForAPerson(world, returned, 0);
        expect(yield* world.wakeRuns).toEqual([{ status: "cancelled", hold: "stop" }]);
        const { id } = yield* watchOf(world, "build");
        if (act === "runs it") {
          yield* returned.runWake(id);
          yield* expectOneWake(world, again, "build");
        } else {
          yield* returned.cancelWatch(id);
          yield* returned.say("carry on");
          yield* world.mail(world.threadId, "mail after");
          expect(yield* world.promptsAtAgent(instructionOf("build"))).toBe(0);
        }
      }),
  );
});
