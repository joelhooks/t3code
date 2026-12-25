import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import {
  BEFORE_IT_IS_RECORDED,
  INSTRUCTION,
  LABEL,
  armMatched,
  settled,
} from "../../testkit/AwakesWorld.ts";
import * as RealServer from "../../testkit/RealServer.ts";
import type { AwakesHoldPoint } from "./faultInjection.ts";

type World = RealServer.RealServer["Service"];

const REPEAT = "This wake may have reached you before.";
const BEFORE_IT_LEAVES: AwakesHoldPoint = "before_prompt_leaves";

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
      const armed = yield* world.watches;
      expect(armed.map(({ label }) => label)).toEqual(["build"]);
      // Its hook named the session that called, which is this thread's only one.
      expect(armed[0]?.armedBy).toBeDefined();
    }),
  );
});
