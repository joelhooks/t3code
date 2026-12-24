import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as RealServer from "../../testkit/RealServer.ts";
import type { AwakesHoldPoint } from "./faultInjection.ts";

type World = RealServer.RealServer["Service"];

const LABEL = "marker file";
const INSTRUCTION = "Read the marker and carry on.";
const REPEAT = "This wake may have reached you before.";
const BEFORE_IT_LEAVES: AwakesHoldPoint = "before_prompt_leaves";
const BEFORE_IT_IS_RECORDED: AwakesHoldPoint = "before_prompt_recorded";

/** A stopped server with a watch that wakes its thread at once. */
const armMatched = Effect.fnUntraced(function* (world: World) {
  yield* world.restore("thread");
  yield* (yield* FileSystem.FileSystem).writeFileString(world.marker, "");
  yield* world.saveArmed({
    label: LABEL,
    command: `test -f '${world.marker}'`,
    instruction: INSTRUCTION,
  });
});

const killOnceStoppedAt = Effect.fnUntraced(function* (
  world: World,
  cut: RealServer.Running,
  point: AwakesHoldPoint,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* world.eventually(
    cut,
    `the server stopped at ${point}`,
    fs
      .readFileString(world.killMarker)
      .pipe(Effect.map((marks) => (marks.includes(`${point} ${cut.pid}`) ? true : undefined))),
  );
  yield* world.eventually(
    cut,
    "the turn was recorded as started",
    world.wakeTurns.pipe(
      Effect.map((statuses) => (statuses.includes("running") ? true : undefined)),
    ),
  );
  yield* cut.kill;
});

/** Kills a server that stopped at the point, once it has recorded the wake's turn as started. */
const killAt = Effect.fnUntraced(function* (
  world: World,
  point: AwakesHoldPoint,
  continueAfterRestart: boolean,
) {
  yield* armMatched(world);
  yield* world.continueAfterRestart(continueAfterRestart);
  const cut = yield* world.start({ threadId: world.threadId, holdAt: point });
  yield* killOnceStoppedAt(world, cut, point);
  expect(yield* world.promptsAtAgent(INSTRUCTION)).toBe(point === BEFORE_IT_LEAVES ? 0 : 1);
});

/** Waits until the wake is delivered and nothing is owed, queued or running. */
const settled = (world: World, server: RealServer.Running) =>
  world.eventually(
    server,
    "the wake settled",
    Effect.gen(function* () {
      const { facts } = yield* world.watch;
      const isSettled =
        facts.deliveries === 1 &&
        facts.pending.length === 0 &&
        facts.turn === null &&
        (yield* world.openRuns) === 0;
      return isSettled ? true : undefined;
    }),
  );

const expectOneWake = Effect.fnUntraced(function* (world: World) {
  const server = yield* world.start({ threadId: world.threadId });
  yield* world.ready(server);
  yield* settled(world, server);
  expect(yield* world.promptsAtAgent(INSTRUCTION)).toBe(1);
  // The wake itself, and nothing about carrying on: "Hello" was the only other prompt.
  expect(yield* world.promptsAtAgent("{")).toBe(2);
  expect(yield* world.promptsAtAgent(REPEAT)).toBe(0);
});

/** Restarts, and waits until the wake is shown as waiting for a person. */
const expectHeld = Effect.fnUntraced(function* (world: World) {
  const server = yield* world.start({ threadId: world.threadId });
  yield* world.ready(server);
  const person = yield* world.person(server);
  const waiting = yield* world.eventually(
    server,
    "the wake was shown as waiting",
    person.listWatches.pipe(
      Effect.map(([watch]) => (watch?.waitingWake == null ? undefined : watch)),
    ),
  );
  expect(waiting.waitingWake).toMatchObject({ reason: "person", retryAt: null });
  expect(waiting.deliveries).toBe(0);
  yield* world.eventually(
    server,
    "the wake left the queue",
    world.queue.pipe(Effect.map((queue) => (queue.length === 0 ? true : undefined))),
  );
  expect(yield* world.wakeRuns).toEqual([{ status: "cancelled", hold: "restart_limit" }]);
  expect(yield* world.notices).toEqual([expect.stringContaining("may already have it")]);
  // A day of the engine's own retries does not send it.
  yield* person.advanceClock(24 * 60 * 60_000);
  yield* world.ready(server);
  expect((yield* person.listWatches)[0]?.waitingWake?.reason).toBe("person");
  expect(yield* world.promptsAtAgent(INSTRUCTION)).toBe(1);
  return { server, person, watchId: waiting.id };
});

const cases = (name: string, layer: typeof RealServer.layer) =>
  it.layer(layer.pipe(Layer.provideMerge(NodeServices.layer)), { excludeTestServices: true })(
    `a wake cut while ${name} takes its prompt`,
    (it) => {
      it.effect.each([true, false])(
        "reaches the agent once when the prompt had not left (continue after restart: %s)",
        (continueAfterRestart) =>
          Effect.gen(function* () {
            const world = yield* RealServer.RealServer;
            yield* killAt(world, BEFORE_IT_LEAVES, continueAfterRestart);
            yield* expectOneWake(world);
          }),
      );

      it.effect.each([
        ["Run", BEFORE_IT_LEAVES],
        ["a message", BEFORE_IT_IS_RECORDED],
      ] as const)("is not lost when a second server dies after %s, at %s", ([release, point]) =>
        Effect.gen(function* () {
          const world = yield* RealServer.RealServer;
          yield* killAt(world, BEFORE_IT_IS_RECORDED, true);
          const cut = yield* world.start({ threadId: world.threadId, holdAt: point });
          yield* world.ready(cut);
          const person = yield* world.person(cut);
          const { id } = yield* world.eventually(
            cut,
            "the wake was shown as waiting",
            person.listWatches.pipe(
              Effect.map(([watch]) => (watch?.waitingWake == null ? undefined : watch)),
            ),
          );
          yield* release === "Run" ? person.runWake(id) : person.say("Anything new?");
          yield* killOnceStoppedAt(world, cut, point);

          const server = yield* world.start({ threadId: world.threadId });
          yield* world.ready(server);
          if (point === BEFORE_IT_IS_RECORDED) {
            const again = yield* world.person(server);
            const waiting = yield* world.eventually(
              server,
              "the wake was shown as waiting again",
              again.listWatches.pipe(
                Effect.map(([watch]) => (watch?.waitingWake == null ? undefined : watch)),
              ),
            );
            expect(waiting).toMatchObject({ deliveries: 0, waitingWake: { reason: "person" } });
            expect(yield* world.promptsAtAgent(INSTRUCTION)).toBe(2);
            yield* again.runWake(id);
          }
          yield* settled(world, server);
          const sent = point === BEFORE_IT_IS_RECORDED ? 3 : 2;
          expect(yield* world.promptsAtAgent(INSTRUCTION)).toBe(sent);
          expect(yield* world.promptsAtAgent(REPEAT)).toBe(sent - 1);
        }),
      );

      it.effect.each([
        ["Run", true],
        ["a message", false],
        ["Drop", false],
      ] as const)(
        "waits for a person when the prompt had left, until %s (continue after restart: %s)",
        ([release, continueAfterRestart]) =>
          Effect.gen(function* () {
            const world = yield* RealServer.RealServer;
            yield* killAt(world, BEFORE_IT_IS_RECORDED, continueAfterRestart);
            const { server, person, watchId } = yield* expectHeld(world);

            if (release === "Run") yield* person.runWake(watchId);
            else if (release === "Drop") yield* person.cancelWatch(watchId);
            else yield* person.say("Anything new?");
            yield* world.eventually(
              server,
              "nothing was left waiting",
              Effect.gen(function* () {
                const { facts } = yield* world.watch;
                return facts.pending.length === 0 && (yield* world.openRuns) === 0
                  ? true
                  : undefined;
              }),
            );
            const again = release === "Drop" ? 0 : 1;
            expect(yield* world.promptsAtAgent(INSTRUCTION)).toBe(1 + again);
            expect(yield* world.promptsAtAgent(REPEAT)).toBe(again);
            if (again === 0) return;
            const shown = (yield* world.promptsTaken).filter(({ text }) => text.includes(LABEL));
            for (const { text } of shown) expect(text.startsWith(REPEAT)).toBe(true);
          }),
      );
    },
  );

cases("an ACP agent", RealServer.layer);
cases("Claude", RealServer.layerClaude);

it.layer(RealServer.layer.pipe(Layer.provideMerge(NodeServices.layer)), {
  excludeTestServices: true,
})("a wake the agent already had", (it) => {
  /** Restarts, lets the thread take a whole other turn, and looks for a second prompt. */
  const expectNoSecondPrompt = Effect.fnUntraced(function* (world: World) {
    const server = yield* world.start({ threadId: world.threadId });
    yield* world.ready(server);
    yield* settled(world, server);
    yield* world.mail(world.threadId, "Anything new?");
    yield* settled(world, server);
    expect(yield* world.promptsAtAgent(INSTRUCTION)).toBe(1);
    expect(yield* world.wakeReceipts).toEqual(["accepted"]);
  });
  const killMidTurn = Effect.fnUntraced(function* (world: World) {
    const fs = yield* FileSystem.FileSystem;
    yield* armMatched(world);
    yield* world.continueAfterRestart(false);
    yield* fs.writeFileString(world.holdPath, "");
    const server = yield* world.start({ threadId: world.threadId });
    yield* world.eventually(
      server,
      "the agent had the prompt and its turn was recorded",
      Effect.gen(function* () {
        const taken = (yield* world.wakesTaken).length;
        return taken === 1 && (yield* world.promptsAtAgent(INSTRUCTION)) === 1 ? true : undefined;
      }),
    );
    yield* server.kill;
    yield* fs.remove(world.holdPath);
  });

  // The first start after the update that began noting prompts must not send old wakes again.
  it.effect("is not sent again when it was over before prompts were noted", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      yield* armMatched(world);
      const server = yield* world.start({ threadId: world.threadId });
      yield* settled(world, server);
      yield* server.kill;
      yield* world.rewrite("awakes.sqlite", "DROP TABLE awakes_prompts");
      yield* expectNoSecondPrompt(world);
    }),
  );

  it.effect("is not sent again, and a new one arrives, when each message had one note", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      yield* killMidTurn(world);
      yield* world.rewrite(
        "awakes.sqlite",
        `ALTER TABLE awakes_prompts RENAME TO later;
         CREATE TABLE awakes_prompts (
           message_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL, state TEXT NOT NULL,
           at INTEGER NOT NULL
         );
         INSERT INTO awakes_prompts SELECT message_id, attempt_id, state, at FROM later;
         DROP TABLE later`,
      );
      yield* world.saveArmed({ label: "next", command: "true", instruction: "Do the next thing." });
      const server = yield* world.start({ threadId: world.threadId });
      yield* world.ready(server);
      const person = yield* world.person(server);
      yield* person.advanceClock(2 * 60_000);
      yield* world.eventually(
        server,
        "the next wake arrived",
        world
          .promptsAtAgent("Do the next thing.")
          .pipe(Effect.map((count) => (count === 1 ? true : undefined))),
      );
      expect(yield* world.promptsAtAgent(INSTRUCTION)).toBe(1);
    }),
  );

  it.effect("is not sent again when it was running before prompts were noted", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      yield* killMidTurn(world);
      yield* world.rewrite("awakes.sqlite", "DROP TABLE awakes_prompts");
      yield* expectNoSecondPrompt(world);
    }),
  );

  it.effect("is not sent again when its turn was never recorded", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      yield* killMidTurn(world);
      yield* world.rewrite("awakes.sqlite", "UPDATE awakes_prompts SET state = 'taken'");
      yield* world.rewrite(
        "statev2.sqlite",
        "DELETE FROM orchestration_v2_projection_provider_turns WHERE status = 'running'",
      );
      yield* expectNoSecondPrompt(world);
    }),
  );
});

it.layer(RealServer.layer.pipe(Layer.provideMerge(NodeServices.layer)), {
  excludeTestServices: true,
})("test 26: a wake that T3 Code can't tell about", (it) => {
  const SECOND = 1_000;
  const MINUTE = 60 * SECOND;
  const FIRST = "Look at the first marker.";
  const LATER = "Look at the later marker.";
  const touch = Effect.fnUntraced(function* (path: string) {
    yield* (yield* FileSystem.FileSystem).writeFileString(path, "");
  });
  const sensor = (path: string) => ({ condition: `test -f '${path}'`, intervalSeconds: 1 });
  const pendingOf = (world: World, label: string) =>
    world.watches.pipe(
      Effect.map((all) => all.find((watch) => watch.label === label)?.facts.pending ?? []),
    );
  const atAgent = (world: World, server: RealServer.Running, text: string, count: number) =>
    world.eventually(
      server,
      `the agent had "${text}" ${count} times`,
      world
        .promptsAtAgent(text)
        .pipe(Effect.map((prompts) => (prompts === count ? true : undefined))),
    );
  const idle = (world: World, server: RealServer.Running) =>
    world.eventually(
      server,
      "no turn was open",
      world.openRuns.pipe(Effect.map((open) => (open === 0 ? true : undefined))),
    );

  /**
   * A thread with one watch that wakes it several times, whose first wake was cut on its way to the
   * agent, and three that wake it once.
   */
  const startInDoubt = Effect.fnUntraced(function* (world: World) {
    yield* world.restore("thread");
    yield* world.saveArmed({
      label: "checker",
      machine: {
        initial: "waiting",
        sensors: { first: sensor(world.fileAt("first")), later: sensor(world.fileAt("later")) },
        states: {
          waiting: { on: { first: "checked" } },
          checked: { entry: [{ wake: FIRST }], on: { later: "done" } },
          done: { entry: [{ wake: LATER }], final: true },
        },
      },
    });
    for (const label of ["backstop", "other", "third"]) {
      yield* world.saveArmed({
        label,
        command: `test -f '${world.fileAt(label)}'`,
        instruction: `Act on the ${label} marker.`,
      });
    }
    yield* touch(world.fileAt("first"));
    const cut = yield* world.start({ threadId: world.threadId, holdAt: BEFORE_IT_IS_RECORDED });
    yield* atAgent(world, cut, FIRST, 1);
    yield* world.eventually(
      cut,
      "the prompt was on its way",
      (yield* FileSystem.FileSystem)
        .readFileString(world.killMarker)
        .pipe(Effect.map((marks) => (marks.includes(String(cut.pid)) ? true : undefined))),
    );
    yield* cut.kill;
    const server = yield* world.start({ threadId: world.threadId });
    yield* world.ready(server);
    const person = yield* world.person(server);
    const shown = world.eventually(
      server,
      "the wake was shown as waiting",
      person.listWatches.pipe(
        Effect.map((all) =>
          all.find(
            ({ label, waitingWake }) => label === "checker" && waitingWake?.reason === "person",
          ),
        ),
      ),
    );
    const { id } = yield* shown;
    yield* world.eventually(
      server,
      "the wake left the queue",
      world.queue.pipe(Effect.map((queue) => (queue.length === 0 ? true : undefined))),
    );
    return { server, person, shown, id };
  });

  it.effect("lets the thread's other watches pass, but not its own later wakes", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { server, person, shown, id } = yield* startInDoubt(world);
      const { since } = (yield* shown).waitingWake ?? {};
      yield* touch(world.fileAt("later"));
      yield* touch(world.fileAt("backstop"));
      yield* world.eventually(
        server,
        "both watches had fired again",
        Effect.gen(function* () {
          const [checker, backstop] = [
            yield* pendingOf(world, "checker"),
            yield* pendingOf(world, "backstop"),
          ];
          return checker.length === 2 && backstop.length === 1 ? true : undefined;
        }),
      );
      // Not at once: the turn in doubt counts as one, and wakes stay a minute apart.
      yield* person.advanceClock(30 * SECOND);
      expect(yield* world.promptsAtAgent("Act on the backstop marker.")).toBe(0);
      yield* person.advanceClock(40 * SECOND);
      yield* atAgent(world, server, "Act on the backstop marker.", 1);
      yield* idle(world, server);

      // Neither that turn, another agent's, nor a day lets the one in doubt or its next go on.
      yield* world.mail(world.threadId, "ordinary mail");
      yield* person.advanceClock(24 * 60 * MINUTE);
      yield* world.mail(world.threadId, "later mail");
      expect(yield* world.promptsAtAgent(FIRST)).toBe(1);
      expect(yield* world.promptsAtAgent(LATER)).toBe(0);
      expect(yield* shown).toMatchObject({
        id,
        waitingWake: { reason: "person", retryAt: null, since },
        failureMessage: expect.stringContaining("can't tell"),
      });
      expect(Date.parse(since ?? "")).toBeGreaterThan(0);
      expect(yield* pendingOf(world, "checker")).toHaveLength(2);

      // During an agent's turn nothing starts, and nothing is queued behind it either.
      yield* touch(world.holdPath);
      yield* world.mail(world.threadId, "agent job", false);
      yield* atAgent(world, server, "agent job", 1);
      yield* touch(world.fileAt("other"));
      yield* world.eventually(
        server,
        "the other watch had fired",
        pendingOf(world, "other").pipe(
          Effect.map(({ length }) => (length === 1 ? true : undefined)),
        ),
      );
      yield* person.advanceClock(5 * MINUTE);
      yield* person.advanceClock(5 * MINUTE);
      expect(yield* world.queue).toEqual([]);
      expect(yield* world.promptsAtAgent("Act on the other marker.")).toBe(0);
      yield* (yield* FileSystem.FileSystem).remove(world.holdPath);
      yield* idle(world, server);
      yield* person.advanceClock(MINUTE);
      yield* atAgent(world, server, "Act on the other marker.", 1);
      yield* idle(world, server);

      // A Stop holds the rest too, and a restart does not undo it.
      yield* person.stop;
      yield* touch(world.fileAt("third"));
      yield* world.eventually(
        server,
        "the third watch waited for the Stop",
        pendingOf(world, "third").pipe(
          Effect.map(([wake]) => (wake?.wait?.reason === "stop" ? true : undefined)),
        ),
      );
      yield* person.advanceClock(2 * 60 * MINUTE);
      yield* world.mail(world.threadId, "mail after the Stop");
      yield* server.kill;
      const again = yield* world.start({ threadId: world.threadId });
      yield* world.ready(again);
      const back = yield* world.person(again);
      yield* back.advanceClock(2 * 60 * MINUTE);
      yield* world.mail(world.threadId, "mail after the restart");
      expect(yield* world.promptsAtAgent("Act on the third marker.")).toBe(0);
      expect(yield* world.promptsAtAgent(FIRST)).toBe(1);
      expect(yield* back.listWatches).toHaveLength(2);

      // A person's message lets everything go, oldest first and each once.
      yield* back.say("carry on");
      yield* atAgent(world, again, FIRST, 2);
      yield* idle(world, again);
      yield* back.advanceClock(MINUTE + SECOND);
      // Before its turn opens the thread is idle too, and the gap after it would not start yet.
      yield* atAgent(world, again, LATER, 1);
      yield* idle(world, again);
      yield* back.advanceClock(MINUTE + SECOND);
      yield* atAgent(world, again, "Act on the third marker.", 1);
      yield* world.eventually(
        again,
        "nothing was left",
        back.listWatches.pipe(Effect.map(({ length }) => (length === 0 ? true : undefined))),
      );
      expect(yield* world.promptsAtAgent(FIRST)).toBe(2);
    }),
  );

  it.effect.each(["runs", "drops"] as const)("goes on or away when a person %s it", (act) =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { server, person, id } = yield* startInDoubt(world);
      yield* touch(world.fileAt("later"));
      yield* world.eventually(
        server,
        "the watch had fired again",
        pendingOf(world, "checker").pipe(
          Effect.map(({ length }) => (length === 2 ? true : undefined)),
        ),
      );
      if (act === "runs") {
        yield* person.runWake(id);
        yield* atAgent(world, server, FIRST, 2);
        yield* idle(world, server);
        yield* person.advanceClock(MINUTE + SECOND);
        yield* atAgent(world, server, LATER, 1);
      } else {
        yield* person.dropWake(id);
        // The watch has ended, and still owes the wake that waited behind the one dropped.
        yield* atAgent(world, server, LATER, 1);
        yield* idle(world, server);
        expect(yield* world.promptsAtAgent(FIRST)).toBe(1);
      }
    }),
  );

  it.effect("test 30: stays when a person runs another wake, which ends a Stop", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { server, person, shown, id } = yield* startInDoubt(world);
      const { since } = (yield* shown).waitingWake ?? {};
      yield* person.stop;
      yield* touch(world.fileAt("other"));
      const waitsForStop = (label: string) =>
        world.eventually(
          server,
          `the ${label} watch waited for the Stop`,
          world.watches.pipe(
            Effect.map((all) => {
              const watch = all.find((one) => one.label === label);
              return watch?.facts.pending[0]?.wait?.reason === "stop" ? watch.id : undefined;
            }),
          ),
        );
      const other = yield* waitsForStop("other");
      yield* touch(world.fileAt("third"));
      yield* world.eventually(
        server,
        "the third watch had fired",
        pendingOf(world, "third").pipe(
          Effect.map(({ length }) => (length === 1 ? true : undefined)),
        ),
      );
      yield* person.runWake(other);
      yield* atAgent(world, server, "Act on the other marker.", 1);
      yield* idle(world, server);

      // The Stop is over for the thread's other watches too.
      yield* person.advanceClock(MINUTE + 6 * SECOND);
      yield* atAgent(world, server, "Act on the third marker.", 1);
      yield* idle(world, server);
      yield* person.advanceClock(24 * 60 * MINUTE);
      yield* world.mail(world.threadId, "ordinary mail");
      expect(yield* world.promptsAtAgent(FIRST)).toBe(1);
      expect(
        (yield* person.listWatches).filter(({ waitingWake }) => waitingWake != null),
      ).toMatchObject([{ id, waitingWake: { reason: "person", retryAt: null, since } }]);

      yield* person.runWake(id);
      yield* atAgent(world, server, FIRST, 2);
      yield* world.eventually(
        server,
        "nothing waited any more",
        person.listWatches.pipe(
          Effect.map((all) => (all.every((watch) => watch.waitingWake == null) ? true : undefined)),
        ),
      );
    }),
  );
});

it.layer(RealServer.layerClaude.pipe(Layer.provideMerge(NodeServices.layer)), {
  excludeTestServices: true,
})("a subagent in Claude's own session", (it) => {
  it.effect("cannot arm a watch, which would wake its parent, but its parent can", () =>
    Effect.gen(function* () {
      const world = yield* RealServer.RealServer;
      const { threadId } = world;
      yield* world.restore("thread");
      // Every thread that may, as in a general release.
      const server = yield* world.start({ threadId: "" });
      yield* world.ready(server);
      const arming = { action: "start", label: "build", condition: "false" };
      const subagent = { agentId: "subagent-1" };
      const refused = yield* world.callTool(threadId, arming, "awakes_watch", subagent);
      expect(refused).toContain("never a subagent");
      // Without its hooks Claude refuses nobody, so T3 Code itself has to, whoever asks.
      for (const caller of [subagent, {}]) {
        const bare = { ...caller, bare: true };
        expect(yield* world.callTool(threadId, arming, "awakes_watch", bare)).toContain(
          "T3 Code armed no watch",
        );
      }
      const list = { action: "list" };
      expect(yield* world.callTool(threadId, list, "awakes_watch", subagent)).toContain(
        "activeCount",
      );
      expect(yield* world.watches).toEqual([]);
      yield* world.callTool(threadId, arming);
      expect((yield* world.watches).map(({ label }) => label)).toEqual(["build"]);
    }),
  );
});
