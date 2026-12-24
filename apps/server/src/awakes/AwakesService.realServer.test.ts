import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as RealServer from "../../testkit/RealServer.ts";
import type { AwakesHoldPoint, AwakesKillPoint } from "./faultInjection.ts";
import type { AwakesSendFault } from "./sendFault.ts";

type World = RealServer.RealServer["Service"];

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const EVERY_WAKE = "marker and carry on.";
const instructionOf = (label: string) => `Read the ${label} ${EVERY_WAKE}`;

const touch = Effect.fnUntraced(function* (path: string) {
  yield* (yield* FileSystem.FileSystem).writeFileString(path, "");
});
const remove = Effect.fnUntraced(function* (path: string) {
  yield* (yield* FileSystem.FileSystem).remove(path);
});

const arm = (world: World, label: string) =>
  world.arm(world.threadId, {
    action: "start",
    label,
    condition: `echo checked >> '${world.fileAt(`${label}-checks`)}'; test -f '${world.fileAt(label)}'`,
    intervalSeconds: 1,
    instruction: instructionOf(label),
  });

/** A server on a fresh home, whose thread has armed one watch for each label. */
const startArmed = Effect.fnUntraced(function* (
  world: World,
  labels: ReadonlyArray<string>,
  options: {
    readonly refuseSend?: AwakesSendFault;
    readonly killAt?: AwakesKillPoint;
    readonly holdAt?: AwakesHoldPoint;
    readonly alertsPhones?: boolean;
  } = {},
) {
  yield* world.restore("thread");
  const server = yield* world.start({ threadId: world.threadId, ...options });
  yield* world.ready(server);
  for (const label of labels) yield* arm(world, label);
  return { server, person: yield* world.person(server) };
});

const watchOf = (world: World, label: string) =>
  world.watches.pipe(
    Effect.map((all) => all.find((watch) => watch.label === label)),
    Effect.flatMap(Effect.fromNullishOr),
  );

const takenOf = (world: World, text: string) =>
  world.promptsTaken.pipe(Effect.map((all) => all.filter((prompt) => prompt.text.includes(text))));

/** The person's message whose turn stays open until `endLongTurn`. */
const startLongTurn = Effect.fnUntraced(function* (
  world: World,
  server: RealServer.Running,
  person: Effect.Success<ReturnType<World["person"]>>,
) {
  yield* touch(world.holdPath);
  yield* person.say("long job");
  yield* world.eventually(
    server,
    "the long turn started",
    takenOf(world, "long job").pipe(Effect.map(({ length }) => (length === 1 ? true : undefined))),
  );
});
const endLongTurn = (world: World) => remove(world.holdPath);

const awaitQueued = Effect.fnUntraced(function* (
  world: World,
  server: RealServer.Running,
  label: string,
) {
  yield* world.eventually(
    server,
    `the ${label} wake was queued`,
    watchOf(world, label).pipe(
      Effect.map(({ facts }) => (facts.pending[0]?.accepted === true ? true : undefined)),
    ),
  );
  expect(yield* world.wakeRuns).toEqual([{ status: "queued", hold: null }]);
});

/** Meets a watch's condition and waits until its wake is in the thread's queue. */
const queueWake = (world: World, server: RealServer.Running, label: string) =>
  touch(world.fileAt(label)).pipe(Effect.andThen(awaitQueued(world, server, label)));

/** Meets a watch's condition and waits until the engine keeps its wake back itself. */
const raiseWake = Effect.fnUntraced(function* (
  world: World,
  server: RealServer.Running,
  label: string,
) {
  yield* touch(world.fileAt(label));
  yield* world.eventually(
    server,
    `the ${label} watch matched`,
    watchOf(world, label).pipe(
      Effect.map(({ status }) => (status === "satisfied" ? true : undefined)),
    ),
  );
  expect((yield* watchOf(world, label)).facts.pending).toHaveLength(1);
});

const awaitWait = (world: World, server: RealServer.Running, label: string, reason: string) =>
  world.eventually(
    server,
    `the ${label} wake waited for: ${reason}`,
    watchOf(world, label).pipe(
      Effect.map(({ facts }) => (facts.pending[0]?.wait?.reason === reason ? true : undefined)),
    ),
  );

/** The watch alone keeps the wake: the thread's queue, which holds back mail, let it go. */
const awaitSetAside = Effect.fnUntraced(function* (
  world: World,
  server: RealServer.Running,
  label: string,
  reason: "stop" | "person" | "failed" = "stop",
) {
  yield* world.eventually(
    server,
    `the ${label} wake left the queue`,
    watchOf(world, label).pipe(
      Effect.map(({ facts: { pending } }) =>
        pending[0]?.accepted === false && pending[0].wait?.reason === reason ? true : undefined,
      ),
    ),
  );
  expect((yield* world.queue).filter(({ text }) => text.includes(instructionOf(label)))).toEqual(
    [],
  );
});

const wakeSettled = (world: World, label: string) =>
  Effect.gen(function* () {
    const { status, facts } = yield* watchOf(world, label);
    const settled =
      status === "satisfied" &&
      facts.deliveries === 1 &&
      facts.pending.length === 0 &&
      facts.turn === null &&
      (yield* world.openRuns) === 0;
    return settled ? true : undefined;
  });

/** Both T3 Code's own records and the agent's say that the wake's prompt arrived once. */
const expectOneWake = Effect.fnUntraced(function* (
  world: World,
  server: RealServer.Running,
  label: string,
) {
  yield* world.eventually(server, `the ${label} wake settled`, wakeSettled(world, label));
  const taken = yield* takenOf(world, instructionOf(label));
  expect(taken).toHaveLength(1);
  expect(yield* world.promptsAtAgent(instructionOf(label))).toBe(1);
  return taken[0] ?? (yield* Effect.die("unreachable"));
});

const checksOf = (world: World, label: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFileString(world.fileAt(`${label}-checks`)),
  ).pipe(Effect.map((text) => text.trim().split("\n").length));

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

  /** Lets another agent's turns complete and every timed release pass, and expects no wake. */
  const expectHeldForAPerson = Effect.fnUntraced(function* (
    world: World,
    person: Effect.Success<ReturnType<World["person"]>>,
    atAgent: number,
  ) {
    yield* world.mail(world.threadId, "urgent mail");
    yield* person.advanceClock(5 * MINUTE + SECOND);
    yield* world.mail(world.threadId, "mail five minutes on");
    yield* person.advanceClock(2 * HOUR);
    yield* world.mail(world.threadId, "mail two hours on");
    yield* world.mail(world.threadId, "last mail");
    for (const mail of ["urgent mail", "mail five minutes on", "mail two hours on", "last mail"]) {
      expect(yield* takenOf(world, mail)).toHaveLength(1);
    }
    // Not T3 Code's own records: a turn can be on record whose prompt never left.
    expect(yield* world.promptsAtAgent(EVERY_WAKE)).toBe(atAgent);
  });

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
      expect(yield* world.ended(server)).toEqual({ code: null, signal: "SIGKILL" });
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
        yield* world.ended(server);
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
        threadTitle: expect.stringMatching(/^A wake is waiting in \S/),
        projectTitle: "Open it to run or drop the wake.",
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
      expect(next?.threadTitle).toContain("A wake is waiting in ");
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
