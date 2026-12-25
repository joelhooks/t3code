import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import type { AwakesHoldPoint, AwakesKillPoint } from "../src/awakes/faultInjection.ts";
import type { AwakesSendFault } from "../src/awakes/sendFault.ts";
import type * as RealServer from "./RealServer.ts";

type World = RealServer.RealServer["Service"];

export const SECOND = 1_000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;

export const EVERY_WAKE = "marker and carry on.";
export const instructionOf = (label: string) => `Read the ${label} ${EVERY_WAKE}`;

export const touch = Effect.fnUntraced(function* (path: string) {
  yield* (yield* FileSystem.FileSystem).writeFileString(path, "");
});
export const remove = Effect.fnUntraced(function* (path: string) {
  yield* (yield* FileSystem.FileSystem).remove(path);
});

export const arm = (world: World, label: string) =>
  world.arm(world.threadId, {
    action: "start",
    label,
    condition: `echo checked >> '${world.fileAt(`${label}-checks`)}'; test -f '${world.fileAt(label)}'`,
    intervalSeconds: 1,
    instruction: instructionOf(label),
  });

/** A server on a fresh home, whose thread has armed one watch for each label. */
export const startArmed = Effect.fnUntraced(function* (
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

export const watchOf = (world: World, label: string) =>
  world.watches.pipe(
    Effect.map((all) => all.find((watch) => watch.label === label)),
    Effect.flatMap(Effect.fromNullishOr),
  );

export const takenOf = (world: World, text: string) =>
  world.promptsTaken.pipe(Effect.map((all) => all.filter((prompt) => prompt.text.includes(text))));

/** The person's message whose turn stays open until `endLongTurn`. */
export const startLongTurn = Effect.fnUntraced(function* (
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
export const endLongTurn = (world: World) => remove(world.holdPath);

export const awaitQueued = Effect.fnUntraced(function* (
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
export const queueWake = (world: World, server: RealServer.Running, label: string) =>
  touch(world.fileAt(label)).pipe(Effect.andThen(awaitQueued(world, server, label)));

/** Meets a watch's condition and waits until the engine keeps its wake back itself. */
export const raiseWake = Effect.fnUntraced(function* (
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

export const awaitWait = (
  world: World,
  server: RealServer.Running,
  label: string,
  reason: string,
) =>
  world.eventually(
    server,
    `the ${label} wake waited for: ${reason}`,
    watchOf(world, label).pipe(
      Effect.map(({ facts }) => (facts.pending[0]?.wait?.reason === reason ? true : undefined)),
    ),
  );

/** The watch alone keeps the wake: the thread's queue, which holds back mail, let it go. */
export const awaitSetAside = Effect.fnUntraced(function* (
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

export const wakeSettled = (world: World, label: string) =>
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
export const expectOneWake = Effect.fnUntraced(function* (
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

export const checksOf = (world: World, label: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.readFileString(world.fileAt(`${label}-checks`)),
  ).pipe(Effect.map((text) => text.trim().split("\n").length));

/** Lets another agent's turns complete and every timed release pass, and expects no wake. */
export const expectHeldForAPerson = Effect.fnUntraced(function* (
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

/** For a wake whose prompt may have been on its way when the server was killed. */
export const LABEL = "marker file";
export const INSTRUCTION = "Read the marker and carry on.";
export const BEFORE_IT_IS_RECORDED: AwakesHoldPoint = "before_prompt_recorded";

/** A stopped server with a watch that wakes its thread at once. */
export const armMatched = Effect.fnUntraced(function* (world: World) {
  yield* world.restore("thread");
  yield* (yield* FileSystem.FileSystem).writeFileString(world.marker, "");
  yield* world.saveArmed({
    label: LABEL,
    command: `test -f '${world.marker}'`,
    instruction: INSTRUCTION,
  });
});

/** Waits until the wake is delivered and nothing is owed, queued or running. */
export const settled = (world: World, server: RealServer.Running) =>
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
