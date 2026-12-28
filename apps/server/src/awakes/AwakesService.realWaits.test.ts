import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  HOUR,
  MINUTE,
  SECOND,
  awaitSetAside,
  awaitWait,
  endLongTurn,
  expectOneWake,
  instructionOf,
  queueWake,
  raiseWake,
  remove,
  startArmed,
  startLongTurn,
  takenOf,
  touch,
  wakeSettled,
  watchOf,
} from "../../testkit/AwakesWorld.ts";
import * as RealServer from "../../testkit/RealServer.ts";

/** Wakes that wait: for a provider that fails, for the gap between two wakes, or for a person. */
it.layer(RealServer.layer.pipe(Layer.provideMerge(NodeServices.layer)), {
  excludeTestServices: true,
})("wakes that wait, on a real server", (it) => {
  it.effect("test 12: keeps a wake the provider fails to start until it recovers", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { server, person } = yield* startArmed(world, ["build"]);
      yield* touch(world.downPath);
      yield* touch(world.fileAt("build"));
      const failedAgain = Effect.fnUntraced(function* (tries: number) {
        yield* world.eventually(
          server,
          `the provider failed ${tries} times`,
          watchOf(world, "build").pipe(
            Effect.map(({ facts }) => (facts.pending[0]?.failures === tries ? true : undefined)),
          ),
        );
        expect(yield* watchOf(world, "build")).toMatchObject({
          status: "satisfied",
          facts: {
            deliveries: 0,
            turn: null,
            recent: [],
            pending: [{ wait: { reason: "failed" } }],
          },
        });
        expect(yield* world.wakesTaken).toHaveLength(0);
      });
      yield* failedAgain(1);
      yield* person.advanceClock(5 * SECOND);
      yield* failedAgain(2);
      yield* person.advanceClock(30 * SECOND);
      yield* failedAgain(3);
      yield* person.advanceClock(5 * MINUTE);
      yield* failedAgain(4);
      expect((yield* person.listWatches)[0]).toMatchObject({
        deliveries: 0,
        waitingWake: { reason: "failed" },
      });

      yield* remove(world.downPath);
      yield* person.advanceClock(HOUR);
      yield* expectOneWake(world, server, "build");
    }),
  );

  it.effect.each(["recovers before the next try", "still fails at the next try"] as const)(
    "test 27: a provider failure holds back no mail, and the wake arrives once, when it %s",
    (provider) =>
      Effect.gen(function* () {
        const world = yield* RealServer.RealServer;
        const { server, person } = yield* startArmed(world, ["build"]);
        yield* startLongTurn(world, server, person);
        yield* queueWake(world, server, "build");
        // T3 Code holds other messages of its own accord until a later turn completes.
        const beside = provider === "recovers before the next try" ? [] : ["mail beside it"];
        for (const text of beside) yield* world.mail(world.threadId, text, false);
        yield* touch(world.downPath);
        yield* awaitSetAside(world, server, "build", "failed");
        yield* endLongTurn(world);
        const triedTimes = (tries: number) =>
          world.eventually(
            server,
            `the provider had failed ${tries} times`,
            watchOf(world, "build").pipe(
              Effect.map(({ facts }) =>
                facts.pending[0]?.accepted === false && facts.pending[0].failures === tries
                  ? facts.pending[0].wait
                  : undefined,
              ),
            ),
          );
        const first = yield* triedTimes(3);
        expect((first.until ?? 0) - first.since).toBe(5 * MINUTE);
        if (provider === "still fails at the next try") {
          yield* person.advanceClock(5 * MINUTE + SECOND);
          const second = yield* triedTimes(4);
          expect((second.until ?? 0) - second.since).toBeGreaterThan(HOUR - MINUTE);
        }
        yield* remove(world.downPath);
        // The relay asks this of the queue before it delivers anything.
        expect(yield* world.queue).toEqual(beside.map((text) => ({ text, held: true })));
        yield* world.mail(world.threadId, "ordinary mail");
        expect(yield* takenOf(world, "ordinary mail")).toHaveLength(1);
        for (const text of beside) {
          yield* world.eventually(
            server,
            `${text} arrived`,
            takenOf(world, text).pipe(Effect.map(([mail]) => (mail ? true : undefined))),
          );
        }
        expect(yield* world.promptsAtAgent(instructionOf("build"))).toBe(0);
        expect((yield* watchOf(world, "build")).facts).toMatchObject({
          deliveries: 0,
          pending: [{ wait: { reason: "failed" } }],
        });

        yield* person.advanceClock(HOUR);
        yield* expectOneWake(world, server, "build");
      }),
  );

  it.effect("test 29: alerts a phone once while any wake of a thread waits for a person", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { threadId } = world;
      const labels = ["first", "second", "third", "fourth"];
      const { server, person } = yield* startArmed(world, labels, { alertsPhones: true });
      const stopper = yield* world.startThread;
      const agentStops = world.callTool(stopper, { threadId, stop: true }, "t3_thread_interrupt");
      const told = world.published.pipe(
        Effect.map((all) => all.filter((one) => one.threadId === `wake:${threadId}`)),
      );
      const awaitTold = (on: RealServer.Running, count: number) =>
        world.eventually(
          on,
          `phones were told ${count} times`,
          told.pipe(Effect.map((all) => (all.length === count ? all : undefined))),
        );

      yield* agentStops;
      yield* raiseWake(world, server, "first");
      yield* awaitWait(world, server, "first", "stop");
      yield* person.advanceClock(MINUTE);
      const [alert] = yield* awaitTold(server, 1);
      expect(alert?.state).toMatchObject({
        phase: "waiting_for_input",
        threadTitle: expect.stringMatching(/^(Hello|Clock moved \d+ ms)$/),
        projectTitle: "A wake is waiting. Open it to run or drop it.",
        deepLink: expect.stringContaining(encodeURIComponent(threadId)),
      });
      yield* raiseWake(world, server, "second");
      yield* world.mail(threadId, "ordinary mail");
      yield* person.advanceClock(HOUR);
      // It still waits after a restart, which is no news.
      yield* server.kill;
      const again = yield* world.start({ threadId, alertsPhones: true });
      yield* world.ready(again);
      const back = yield* world.person(again);
      yield* back.advanceClock(HOUR);
      yield* world.mail(threadId, "later mail");
      expect(yield* told).toHaveLength(1);

      yield* back.runWake((yield* watchOf(world, "first")).id);
      yield* expectOneWake(world, again, "first");
      yield* back.advanceClock(MINUTE);
      yield* expectOneWake(world, again, "second");
      expect((yield* awaitTold(again, 2)).at(-1)?.state).toBeNull();

      yield* agentStops;
      yield* raiseWake(world, again, "third");
      yield* awaitWait(world, again, "third", "stop");
      yield* back.advanceClock(MINUTE);
      const next = (yield* awaitTold(again, 3)).at(-1)?.state;
      expect(next?.threadTitle).toMatch(/^Clock moved \d+ ms$/);
      expect(next?.updatedAt).not.toBe(alert?.state?.updatedAt);
      yield* back.say("carry on");
      yield* world.mail(threadId, "mail between");
      yield* back.advanceClock(MINUTE + SECOND);
      yield* expectOneWake(world, again, "third");
      expect((yield* awaitTold(again, 4)).at(-1)?.state).toBeNull();

      // They know of a Stop they made themselves.
      yield* back.stop;
      yield* raiseWake(world, again, "fourth");
      yield* awaitWait(world, again, "fourth", "stop");
      yield* world.mail(threadId, "last mail");
      expect(yield* told).toHaveLength(4);
    }),
  );

  it.effect("test 14: sends three wakes one at a time, with room for an urgent message", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { server, person } = yield* startArmed(world, ["first", "second", "third"]);
      yield* startLongTurn(world, server, person);
      yield* queueWake(world, server, "first");
      yield* raiseWake(world, server, "second");
      yield* raiseWake(world, server, "third");
      yield* world.mail(world.threadId, "urgent mail", false);
      expect(yield* world.wakeRuns).toHaveLength(1);

      yield* endLongTurn(world);
      const settled = (label: string) => wakeSettled(world, label);
      yield* world.eventually(server, "the first wake settled", settled("first"));
      // This gap passes in real time, and the next one on the server's clock.
      yield* world.eventuallyAfterAMinute(server, "the second wake settled", settled("second"));
      yield* person.advanceClock(50 * SECOND);
      yield* world.mail(world.threadId, "later mail");
      expect(yield* world.wakeRuns).toHaveLength(2);
      yield* person.advanceClock(15 * SECOND);
      yield* world.eventually(server, "the third wake settled", settled("third"));

      const after = (yield* world.promptsTaken).filter(
        ({ text }) => !text.includes("Hello") && !text.includes("Wait for the marker"),
      );
      const order = ["long job", instructionOf("first"), "urgent mail", instructionOf("second")];
      expect(after.map(({ text }) => text)).toEqual(
        [...order, "later mail", instructionOf("third")].map((text) =>
          expect.stringContaining(text),
        ),
      );
      const idleBefore = (index: number) =>
        (after[index]?.startedAt ?? 0) -
        (after[index - 1]?.completedAt ?? Number.POSITIVE_INFINITY);
      expect(idleBefore(2) + idleBefore(3)).toBeGreaterThanOrEqual(MINUTE);
      expect(idleBefore(4) + idleBefore(5)).toBeGreaterThanOrEqual(MINUTE);
      for (const label of ["first", "second", "third"]) yield* expectOneWake(world, server, label);
    }),
  );
});
