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
  expect(waiting.waitingWake).toEqual({ reason: "person", retryAt: null });
  expect(waiting.deliveries).toBe(0);
  expect(yield* world.wakeRuns).toEqual([{ status: "queued", hold: "restart_limit" }]);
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
