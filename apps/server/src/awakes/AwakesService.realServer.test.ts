import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  arm,
  awaitQueued,
  awaitWait,
  checksOf,
  endLongTurn,
  expectOneWake,
  instructionOf,
  queueWake,
  raiseWake,
  startArmed,
  startLongTurn,
  takenOf,
  touch,
  watchOf,
} from "../../testkit/AwakesWorld.ts";
import * as RealServer from "../../testkit/RealServer.ts";

/** Real servers on real files. What counts is the prompts the provider took. */
it.layer(RealServer.layer.pipe(Layer.provideMerge(NodeServices.layer)), {
  excludeTestServices: true,
})("awakes on a real server", (it) => {
  it.effect("test 3: wakes once, after the turn that was running when the check passed", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { server, person } = yield* startArmed(world, ["build"]);
      yield* startLongTurn(world, server, person);
      yield* queueWake(world, server, "build");
      expect(yield* world.wakesTaken).toHaveLength(0);

      yield* endLongTurn(world);
      const wake = yield* expectOneWake(world, server, "build");
      const [long] = yield* takenOf(world, "long job");
      expect(long?.completedAt).not.toBeNull();
      expect(wake.startedAt).toBeGreaterThanOrEqual(long?.completedAt ?? Number.POSITIVE_INFINITY);
    }),
  );

  it.effect("test 4: never wakes for a watch cancelled before its check passed", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { server } = yield* startArmed(world, ["build"]);
      const { id } = yield* watchOf(world, "build");
      const answer = yield* world.callTool(world.threadId, { action: "cancel", id: id });
      expect(answer).toContain("cancelled");
      const checks = yield* checksOf(world, "build");

      yield* touch(world.fileAt("build"));
      // Whole turns, which outlast the check's one-second interval.
      yield* world.mail(world.threadId, "first mail");
      yield* world.mail(world.threadId, "second mail");
      expect(yield* takenOf(world, "second mail")).toHaveLength(1);
      expect(yield* checksOf(world, "build")).toBe(checks);
      expect(yield* world.wakeRuns).toEqual([]);

      // Nor does a restart bring it back.
      yield* server.kill;
      const again = yield* world.start({ threadId: world.threadId });
      yield* world.ready(again);
      yield* world.mail(world.threadId, "third mail");
      yield* world.mail(world.threadId, "fourth mail");
      expect(yield* checksOf(world, "build")).toBe(checks);
      expect(yield* world.wakesTaken).toHaveLength(0);
      expect((yield* watchOf(world, "build")).status).toBe("cancelled");
    }),
  );

  it.effect.each(["match", "expiry"] as const)(
    "ends a watch whose deadline passed while the server was down with a %s",
    (ending) =>
      Effect.gen(function* () {
        const world = yield* RealServer.RealServer;
        const { server } = yield* startArmed(world, ["build"]);
        yield* server.kill;
        yield* world.rewrite(
          "awakes.sqlite",
          // The last check still gets its own time, though the deadline left it none.
          `UPDATE awakes_watches SET watch_json = json_set(watch_json,
             '$.definition.expiresAt', (watch_json ->> '$.createdAt') + 1,
             '$.definition.command', 'sleep 1; ' || (watch_json ->> '$.definition.command'))`,
        );
        if (ending === "match") yield* touch(world.fileAt("build"));
        const again = yield* world.start({ threadId: world.threadId });
        yield* world.eventually(
          again,
          "the watch ended and its wake arrived",
          watchOf(world, "build").pipe(
            Effect.map(({ facts }) =>
              facts.deliveries === 1 && facts.turn === null ? true : undefined,
            ),
          ),
        );
        expect((yield* watchOf(world, "build")).status).toBe(
          ending === "match" ? "satisfied" : "expired",
        );
        const [text] = yield* world.wakesTaken;
        expect(text).toContain(ending === "match" ? "is satisfied" : "expired after");
        expect(yield* world.promptsAtAgent(instructionOf("build"))).toBe(1);
      }),
  );

  it.effect("test 5: takes a cancelled wake out of the queue", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { server, person } = yield* startArmed(world, ["build"]);
      const { id } = yield* watchOf(world, "build");
      yield* startLongTurn(world, server, person);
      yield* queueWake(world, server, "build");
      yield* person.cancelWatch(id);
      expect(yield* world.wakeRuns).toEqual([{ status: "cancelled", hold: null }]);
      // Only the long turn itself is still open.
      expect(yield* world.openRuns).toBe(1);

      yield* endLongTurn(world);
      yield* world.mail(world.threadId, "next mail");
      expect(yield* takenOf(world, "next mail")).toHaveLength(1);
      expect(yield* world.openRuns).toBe(0);
      expect(yield* world.wakesTaken).toHaveLength(0);
      expect(yield* world.promptsAtAgent(instructionOf("build"))).toBe(0);
      expect((yield* watchOf(world, "build")).facts).toMatchObject({ pending: [], withdraw: [] });
    }),
  );

  it.effect("test 8A: wakes once after a restart that found it queued behind a busy turn", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { server, person } = yield* startArmed(world, ["build"]);
      yield* startLongTurn(world, server, person);
      yield* queueWake(world, server, "build");
      yield* world.mail(world.threadId, "mail before", false);
      yield* server.kill;
      yield* endLongTurn(world);

      const again = yield* world.start({ threadId: world.threadId });
      yield* expectOneWake(world, again, "build");
      yield* world.mail(world.threadId, "mail after");
      expect(yield* takenOf(world, "mail before")).toHaveLength(1);
      expect(yield* takenOf(world, "mail after")).toHaveLength(1);
      yield* expectOneWake(world, again, "build");
    }),
  );

  it.effect("test 8B: wakes once after a restart that also found an approval open", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { server, person } = yield* startArmed(world, ["build"]);
      // T3 Code keeps a turn's access as it started, and a check needs full access. So the wake is
      // raised first, and the message that starts the asking turn also lets it into the queue.
      yield* person.stop;
      yield* raiseWake(world, server, "build");
      yield* awaitWait(world, server, "build", "stop");
      yield* person.setAccess("approval-required");
      yield* touch(world.approvalPath);
      yield* person.say("long job");
      yield* world.eventually(
        server,
        "the approval was open",
        world.approvals.pipe(Effect.map(([first]) => (first === "pending" ? true : undefined))),
      );
      yield* awaitQueued(world, server, "build");
      yield* world.mail(world.threadId, "mail before", false);
      expect(yield* world.approvals).toEqual(["pending"]);
      yield* server.kill;

      const again = yield* world.start({ threadId: world.threadId });
      yield* expectOneWake(world, again, "build");
      expect(yield* world.approvals).toEqual(["expired"]);
      yield* world.mail(world.threadId, "mail after");
      expect(yield* takenOf(world, "mail before")).toHaveLength(1);
      expect(yield* takenOf(world, "mail after")).toHaveLength(1);
      yield* expectOneWake(world, again, "build");
    }),
  );

  it.effect.each(["recorded", "thrown"] as const)(
    "test 9: wakes once after a %s refusal of its send",
    (refuseSend) =>
      Effect.gen(function* () {
        const world = yield* RealServer.RealServer;
        const { server } = yield* startArmed(world, ["build"], { refuseSend });
        yield* touch(world.fileAt("build"));
        yield* awaitWait(world, server, "build", "refused");
        expect(yield* world.wakeReceipts).toEqual(refuseSend === "recorded" ? ["rejected"] : []);
        expect(yield* world.wakesTaken).toHaveLength(0);

        yield* expectOneWake(world, server, "build");
        expect(yield* world.wakeReceipts).toEqual(
          refuseSend === "recorded" ? ["rejected", "accepted"] : ["accepted"],
        );
      }),
  );

  it.effect("test 11: refuses to arm where it is not allowed, and says what does work", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { person } = yield* startArmed(world, []);
      const start = { action: "start", label: "build", condition: "true" };

      const repeat = yield* world.callTool(world.threadId, {
        action: "repeat",
        label: "sweep",
        intervalSeconds: 3_600,
        timeoutSeconds: 86_400,
        instruction: "Sweep the queue.",
      });
      expect(repeat).toContain('"repeat"');
      expect(repeat).toContain("start, list, status, cancel");

      const other = yield* world.startThread;
      const elsewhere = yield* world.callTool(other, start);
      expect(elsewhere).toMatch(/not found|InvalidParams|not enabled/i);

      yield* person.setAccess("approval-required");
      const supervised = yield* world.callTool(world.threadId, start);
      expect(supervised).toContain("full-access");
      // A plain repeat needs no commands, but this server does not allow repeats.
      expect(supervised).not.toContain("repeat");

      expect(yield* world.watches).toEqual([]);
      expect(yield* world.wakesTaken).toHaveLength(0);
    }),
  );

  it.effect("offers only what a thread still needs where its provider cannot be checked", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { threadId } = world;
      yield* world.restore("thread");
      // As if armed on Claude, before the thread moved to this server's replay agent.
      yield* world.saveArmed({
        label: "build",
        command: `test -f '${world.fileAt("build")}'`,
        instruction: instructionOf("build"),
      });
      const server = yield* world.start({ threadId: "" });
      yield* world.ready(server);
      const start = { action: "start", label: "another", condition: "true" };
      const { id } = yield* watchOf(world, "build");

      expect(yield* world.callTool(threadId, { action: "list" })).toContain('"activeCount":1');
      expect(yield* world.callTool(threadId, { action: "status", id: id })).toContain(id);
      const refused = yield* world.callTool(threadId, start);
      expect(refused).toContain("this thread can't arm new watches");
      expect(refused).toContain("schedule_task");
      // One that never had a watch there does not have the tool.
      const other = yield* world.startThread;
      for (const input of [start, { action: "list" }]) {
        expect(yield* world.callTool(other, input)).toMatch(/not found|InvalidParams|not enabled/i);
      }

      yield* touch(world.fileAt("build"));
      yield* expectOneWake(world, server, "build");
      expect((yield* world.watches).map(({ label }) => label)).toEqual(["build"]);
    }),
  );

  it.effect("tells a fork once that the original thread keeps the watches", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      yield* world.restore("thread");
      const { threadId } = world;
      const server = yield* world.start({ threadId: `${threadId},thread:fork-may` });
      yield* world.ready(server);
      const person = yield* world.person(server);
      const told = world.promptsAtAgent("This thread is a fork, and it has no watches.");
      const invited = world.promptsAtAgent("set it here with awakes_watch");

      yield* world.mail(threadId, "nothing armed yet");
      yield* person.fork("thread:fork-early");
      yield* world.mail("thread:fork-early", "first message");
      expect(yield* told).toBe(0);

      yield* arm(world, "first");
      yield* person.fork("thread:fork-may");
      yield* person.fork("thread:fork-may-not");
      yield* world.mail("thread:fork-may", "first message");
      expect([yield* told, yield* invited]).toEqual([1, 1]);
      yield* world.mail("thread:fork-may-not", "first message");
      expect([yield* told, yield* invited]).toEqual([2, 1]);

      yield* world.mail("thread:fork-may", "second message");
      yield* world.mail(threadId, "to the original");
      expect(yield* told).toBe(2);
      yield* touch(world.fileAt("first"));
      yield* expectOneWake(world, server, "first");
    }),
  );
});
