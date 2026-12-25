import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  MINUTE,
  awaitSetAside,
  awaitWait,
  endLongTurn,
  expectHeldForAPerson,
  expectOneWake,
  instructionOf,
  queueWake,
  raiseWake,
  remove,
  startArmed,
  startLongTurn,
  takenOf,
  touch,
  watchOf,
} from "../../testkit/AwakesWorld.ts";
import * as RealServer from "../../testkit/RealServer.ts";

/** A Stop holds every wake until a person acts, or the agent that stopped the thread. */
it.layer(RealServer.layer.pipe(Layer.provideMerge(NodeServices.layer)), {
  excludeTestServices: true,
})("wakes of a stopped thread, on a real server", (it) => {
  it.effect.each(["queued", "already held by a provider failure"] as const)(
    "test 13A/B: Stop holds every wake until a person acts, with the first one %s",
    (state) =>
      Effect.gen(function* () {
        const world = yield* RealServer.RealServer;
        const { server, person } = yield* startArmed(world, ["first", "second"]);
        yield* startLongTurn(world, server, person);
        yield* queueWake(world, server, "first");
        yield* raiseWake(world, server, "second");
        if (state !== "queued") {
          yield* touch(world.downPath);
          yield* awaitSetAside(world, server, "first", "failed");
          yield* remove(world.downPath);
        }
        yield* person.stop;
        yield* endLongTurn(world);
        yield* awaitSetAside(world, server, "first");
        yield* expectHeldForAPerson(world, person, 0);
        expect(yield* world.wakeRuns).toEqual([
          { status: "cancelled", hold: state === "queued" ? "stop" : "provider_failure" },
        ]);
        const held = {
          status: "satisfied",
          waitingWake: { reason: "stop", retryAt: null },
          failureMessage: expect.stringContaining("a person stopped this thread"),
        };
        expect(yield* person.listWatches).toMatchObject([held, held]);

        if (state === "queued") yield* person.say("carry on");
        else yield* person.runWake((yield* watchOf(world, "first")).id);
        yield* expectOneWake(world, server, "first");
        yield* person.advanceClock(MINUTE);
        const second = yield* expectOneWake(world, server, "second");
        const [first] = yield* takenOf(world, instructionOf("first"));
        expect(second.startedAt - (first?.completedAt ?? 0)).toBeGreaterThanOrEqual(MINUTE);
        expect(yield* world.wakesTaken).toHaveLength(2);
      }),
  );

  it.effect("lets mail queued behind a stopped wake go on", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { server, person } = yield* startArmed(world, ["build"]);
      const other = yield* world.startThread;
      yield* startLongTurn(world, server, person);
      yield* queueWake(world, server, "build");
      yield* person.stop;
      yield* endLongTurn(world);
      yield* world.eventually(
        server,
        "the stopped turn ended",
        takenOf(world, "long job").pipe(
          Effect.map(([job]) => (job?.completedAt == null ? undefined : true)),
        ),
      );

      yield* touch(world.holdPath);
      yield* world.mail(world.threadId, "agent job", false);
      yield* world.eventually(
        server,
        "the agent's job started",
        takenOf(world, "agent job").pipe(Effect.map(([job]) => (job ? true : undefined))),
      );
      yield* world.mail(world.threadId, "ordinary mail", false);
      // The relay asks the same of the queue before it delivers anything.
      expect((yield* world.queue).filter(({ held }) => held)).toEqual([]);
      yield* endLongTurn(world);
      yield* world.eventually(
        server,
        "the mail arrived",
        takenOf(world, "ordinary mail").pipe(Effect.map(([mail]) => (mail ? true : undefined))),
      );
      expect(yield* world.wakesTaken).toEqual([]);
      expect(yield* world.callTool(other, { action: "list" })).not.toContain("build");

      yield* person.say("carry on");
      yield* expectOneWake(world, server, "build");
    }),
  );

  it.effect("does not send a wake again whose own turn was stopped", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { server, person } = yield* startArmed(world, ["build"]);
      yield* touch(world.holdPath);
      yield* touch(world.fileAt("build"));
      yield* world.eventually(
        server,
        "the agent had the wake",
        world
          .promptsAtAgent(instructionOf("build"))
          .pipe(Effect.map((count) => (count === 1 ? true : undefined))),
      );
      yield* person.stop;
      yield* endLongTurn(world);
      yield* expectOneWake(world, server, "build");
      yield* expectHeldForAPerson(world, person, 1);
      yield* person.say("carry on");
      yield* world.mail(world.threadId, "mail after");
      yield* expectOneWake(world, server, "build");
    }),
  );

  it.effect("test 13D: an agent's Stop ends with that agent's next message, and no other's", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { server, person } = yield* startArmed(world, ["build"]);
      const stopper = yield* world.startThread;
      const bystander = yield* world.startThread;
      const { threadId } = world;
      const stopped = yield* world.callTool(
        stopper,
        { threadId, stop: true },
        "t3_thread_interrupt",
      );
      expect(stopped).toContain("no_active_run");
      yield* raiseWake(world, server, "build");
      yield* awaitWait(world, server, "build", "stop");
      yield* world.callTool(bystander, { threadId, message: "from elsewhere" }, "t3_thread_send");
      yield* expectHeldForAPerson(world, person, 0);
      expect(yield* takenOf(world, "from elsewhere")).toHaveLength(1);
      expect((yield* person.listWatches)[0]?.failureMessage).toContain("an agent stopped");

      yield* world.callTool(stopper, { threadId, message: "go on now" }, "t3_thread_send");
      yield* expectOneWake(world, server, "build");
    }),
  );

  it.effect.each(["before", "after"] as const)(
    "test 13E: no agent lifts a person's Stop made %s an agent's",
    (order) =>
      Effect.gen(function* () {
        const world = yield* RealServer.RealServer;
        const { server, person } = yield* startArmed(world, ["build"]);
        const stopper = yield* world.startThread;
        const { threadId } = world;
        const agentStops = world.callTool(stopper, { threadId, stop: true }, "t3_thread_interrupt");
        if (order === "before") yield* person.stop.pipe(Effect.andThen(agentStops));
        else yield* agentStops.pipe(Effect.andThen(person.stop));
        yield* raiseWake(world, server, "build");
        yield* awaitWait(world, server, "build", "stop");
        yield* world.callTool(stopper, { threadId, message: "go on now" }, "t3_thread_send");
        yield* expectHeldForAPerson(world, person, 0);
        expect(yield* takenOf(world, "go on now")).toHaveLength(1);
        yield* person.say("carry on");
        yield* expectOneWake(world, server, "build");
      }),
  );

  it.effect.each(["sends a message", "resumes the queue", "runs the wake"] as const)(
    "test 13C: a Stop with nothing waiting holds a later wake, in sight, until a person %s",
    (act) =>
      Effect.gen(function* () {
        const world = yield* RealServer.RealServer;
        const { server, person } = yield* startArmed(world, ["build"]);
        const { id } = yield* watchOf(world, "build");
        yield* person.stop;
        expect(yield* person.listWatches).toMatchObject([{ status: "active", waitingWake: null }]);

        yield* raiseWake(world, server, "build");
        yield* awaitWait(world, server, "build", "stop");
        yield* expectHeldForAPerson(world, person, 0);
        expect(yield* world.wakeRuns).toEqual([]);
        expect(yield* person.listWatches).toMatchObject([
          {
            id,
            status: "satisfied",
            deliveries: 0,
            waitingWake: { reason: "stop", retryAt: null },
          },
        ]);

        if (act === "sends a message") yield* person.say("carry on");
        else if (act === "resumes the queue") yield* person.resumeQueue;
        else yield* person.runWake(id);
        yield* expectOneWake(world, server, "build");
        expect(yield* person.listWatches).toEqual([]);
      }),
  );
});
