import type { AwakesMachineDefinition } from "@t3tools/contracts/awakes";
import { describe, expect, it } from "vite-plus/test";

import { machineProblem, step } from "./machineWatch.ts";

const deploy: AwakesMachineDefinition = {
  initial: "waiting",
  sensors: {
    built: { condition: "test -f built", intervalSeconds: 5 },
    live: { condition: "test -f live", intervalSeconds: 5 },
  },
  states: {
    waiting: { on: { built: "deploying" }, after: { seconds: 60, target: "stuck" } },
    deploying: { entry: [{ notify: "Build landed." }], on: { live: "done" } },
    stuck: { entry: [{ wake: "The build is stuck." }], final: true },
    done: { entry: [{ wake: "Check the site." }], final: true },
  },
};

describe("machineWatch", () => {
  it("moves on the sensors its state listens to and ignores the rest", () => {
    const start = step(deploy, null, { now: 0, fired: [] });
    expect(start).toMatchObject({ active: ["built"], done: false, actions: [] });
    const ignored = step(deploy, start.snapshot, { now: 1_000, fired: ["live"] });
    expect(ignored.snapshot).toEqual(start.snapshot);

    // One tick may cross several states, and every entry action on the way is reported.
    const landed = step(deploy, start.snapshot, { now: 2_000, fired: ["built", "live"] });
    expect(landed).toMatchObject({ active: [], done: true, snapshot: { state: "done" } });
    expect(landed.actions.map(({ kind, state, via }) => [kind, state, via])).toEqual([
      ["notify", "deploying", { kind: "sensor", sensor: "built" }],
      ["wake", "done", { kind: "sensor", sensor: "live" }],
    ]);
    expect(step(deploy, landed.snapshot, { now: 9_000_000, fired: ["built"] })).toMatchObject({
      actions: [],
      snapshot: landed.snapshot,
    });
  });

  it("takes a timer that ran out during downtime at its deadline, before late sensors", () => {
    const start = step(deploy, null, { now: 0, fired: [] });
    const saved = JSON.parse(JSON.stringify(start.snapshot)) as typeof start.snapshot;
    const late = step(deploy, saved, { now: 3_600_000, fired: ["built"] });
    expect(late).toMatchObject({ done: true, snapshot: { state: "stuck", enteredAt: 60_000 } });
    expect(late.actions).toEqual([
      {
        at: 60_000,
        kind: "wake",
        state: "stuck",
        text: "The build is stuck.",
        via: { kind: "after" },
      },
    ]);
  });

  it.each([
    [{ initial: "nope" }, 'initial: unknown state "nope"'],
    [{ states: { waiting: { on: { typo: "waiting" } } } }, 'unknown sensor "typo"'],
    [{ states: { waiting: { on: { built: "gone" } } } }, 'unknown target state "gone"'],
    [{ states: { waiting: { after: { seconds: 0, target: "waiting" } } } }, "after.seconds"],
    [
      { sensors: { ...deploy.sensors, built: { condition: "true", intervalSeconds: 86_401 } } },
      "sensors.built.intervalSeconds: must be between 1 and 86400",
    ],
    [
      { states: { waiting: { on: { built: "waiting" } }, done: { final: true as const } } },
      "no final state is reachable",
    ],
  ])("refuses a definition that cannot run: %j", (change, problem) => {
    expect(machineProblem({ ...deploy, ...change })).toContain(problem);
  });

  it("accepts a definition that can finish, with a sensor once a day and a timer of a month", () => {
    const { waiting, ...states } = deploy.states;
    expect(machineProblem(deploy)).toBeUndefined();
    expect(
      machineProblem({
        ...deploy,
        sensors: { ...deploy.sensors, live: { condition: "true", intervalSeconds: 86_400 } },
        states: {
          ...states,
          waiting: { ...waiting, after: { seconds: 30 * 86_400, target: "stuck" } },
        },
      }),
    ).toBeUndefined();
  });
});
