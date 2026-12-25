import { describe, expect, it } from "@effect/vitest";
import type { AwakesWatchRecord } from "@t3tools/contracts/awakes";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { mSource } from "gt-i18n";

import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  PrimaryConnectionTarget,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import {
  awakeCountdownTick,
  awakesForThread,
  createAwakesEnvironmentCommands,
  awakesPillFocus,
  filterActiveAwakes,
  formatAwakeCountdown,
  groupAwakes,
  canRunWake,
  pausedAwakesLabel,
  runLetsOthersThrough,
  threadAwakesMaxAgeMs,
} from "./awakes.ts";

const watch = (id: string, threadId: string, status: AwakesWatchRecord["status"]) =>
  ({
    id,
    threadId: ThreadId.make(threadId),
    label: id,
    kind: "until",
    status,
    sensorSummary: "test -f ready",
    intervalMs: 30_000,
    deliveries: 0,
    createdAt: "2026-06-01T12:00:00.000Z",
    updatedAt: "2026-06-01T12:00:00.000Z",
  }) satisfies AwakesWatchRecord;

const NOW = Date.parse("2026-06-01T12:00:00.000Z");

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("awakes"),
  label: "Awakes",
  httpBaseUrl: "https://awakes.example.test",
  wsBaseUrl: "wss://awakes.example.test",
});

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: TARGET,
};

describe("awakes", () => {
  it.effect("lists, cancels, completes and runs over the environment's HTTP API", () =>
    Effect.gen(function* () {
      const requests: Array<string> = [];
      const listed = { watches: [watch("a", "thread-1", "active")], activeCount: 1 };
      const httpClient = HttpClient.make((request, url) =>
        Effect.sync(() => {
          requests.push(`${request.method} ${url.pathname}${url.search}`);
          return HttpClientResponse.fromWeb(
            request,
            Response.json(
              request.method === "GET"
                ? { ...listed, observedAt: "2026-06-01T12:00:00.000Z" }
                : { watch: watch("a", "thread-1", "cancelled") },
            ),
          );
        }),
      );
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>()),
        prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      });
      const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
        _environmentId,
        effect,
      ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const commands = createAwakesEnvironmentCommands(
        Atom.runtime(
          Layer.merge(
            Layer.succeed(HttpClient.HttpClient, httpClient),
            Layer.succeed(
              EnvironmentRegistry.EnvironmentRegistry,
              EnvironmentRegistry.EnvironmentRegistry.of({
                run,
              } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
            ),
          ),
        ),
      );
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const { environmentId } = TARGET;
      const threadId = ThreadId.make("thread-1");

      const list = yield* commands.list.run(registry, {
        environmentId,
        input: { threadId, includeCompleted: true },
      });
      expect(list).toMatchObject(listed);
      yield* commands.list.run(registry, { environmentId, input: {} });
      const cancelled = yield* commands.cancel.run(registry, {
        environmentId,
        input: { watchId: "a" },
      });
      expect(cancelled).toMatchObject({ watch: { status: "cancelled" } });
      yield* commands.complete.run(registry, { environmentId, input: { watchId: "a" } });
      yield* commands.run.run(registry, { environmentId, input: { watchId: "a" } });
      expect(requests).toEqual([
        "GET /api/awakes?threadId=thread-1&includeCompleted=true",
        "GET /api/awakes",
        "POST /api/awakes/cancel",
        "POST /api/awakes/complete",
        "POST /api/awakes/run",
      ]);
    }),
  );

  it("narrows watches to the active ones and to one thread", () => {
    const watches = [
      watch("a", "thread-1", "active"),
      watch("b", "thread-1", "satisfied"),
      watch("c", "thread-2", "active"),
    ];
    expect(filterActiveAwakes(watches).map(({ id }) => id)).toEqual(["a", "c"]);
    expect(awakesForThread(watches, "thread-1").map(({ id }) => id)).toEqual(["a", "b"]);
  });

  it.each([
    ["a read that has not succeeded", null, false, 15],
    ["a busy thread, whose agent may arm one", [], true, 15],
    ["an active watch", [watch("w", "t", "active")], false, 15],
    [
      "an ended watch whose wake waits",
      [
        {
          ...watch("w", "t", "satisfied"),
          updatedAt: "2026-06-01T11:00:00.000Z",
          waitingWake: { reason: "stop", retryAt: null },
        },
      ],
      false,
      15,
    ],
    ["a watch that ended a minute ago", [watch("w", "t", "satisfied")], false, 15],
    [
      "one that ended an hour ago",
      [{ ...watch("w", "t", "satisfied"), updatedAt: "2026-06-01T11:00:00.000Z" }],
      false,
      120,
    ],
    ["an idle thread without one", [], false, 120],
  ] as const)("reads %s again after the right time", (_, watches, threadBusy, seconds) => {
    const response = watches && {
      watches,
      activeCount: 0,
      observedAt: "2026-06-01T12:01:00.000Z",
    };
    expect(threadAwakesMaxAgeMs({ response, threadBusy })).toBe(seconds * 1_000);
  });

  it("keeps an ended watch in sight while its wake waits", () => {
    const waitingWake = { reason: "stop", retryAt: null } as const;
    // It fired again since, but the wake it shows is the one that has waited longest.
    const since = "2026-06-01T11:00:00.000Z";
    const updatedAt = "2026-06-01T13:00:00.000Z";
    const { waiting, active, ended } = groupAwakes([
      watch("ran", "thread-1", "satisfied"),
      { ...watch("repeat", "thread-1", "active"), waitingWake },
      {
        ...watch("held", "thread-1", "satisfied"),
        updatedAt,
        waitingWake: { ...waitingWake, since },
      },
      watch("running", "thread-1", "active"),
    ]);
    expect(waiting.map(({ id }) => id)).toEqual(["held", "repeat"]);
    expect(active.map(({ id }) => id)).toEqual(["repeat", "running"]);
    expect(ended.map(({ id }) => id)).toEqual(["ran"]);
  });

  it("offers no Run while the thread moves, and offers it on an older server", () => {
    const held = watch("held", "thread-1", "satisfied");
    const waitingWake = { reason: "held", retryAt: null } as const;
    expect(canRunWake(held)).toBe(false);
    expect(canRunWake({ ...held, waitingWake })).toBe(true);
    expect(canRunWake({ ...held, waitingWake: { ...waitingWake, canRun: false } })).toBe(false);
  });

  it("puts what a person can act on first in the pill", () => {
    const active = (id: string, expiresAt: string) => ({
      ...watch(id, "thread-1", "active"),
      expiresAt,
    });
    const running = active("running", "2026-06-01T13:00:00.000Z");
    const paused = {
      ...active("paused", "2026-06-01T15:00:00.000Z"),
      pausedAt: "2026-06-01T11:50:00.000Z",
      failureMessage: "Paused: its thread is in plan mode.",
    };
    const longer = { ...paused, id: "longer", pausedAt: "2026-06-01T11:00:00.000Z" };
    const held = {
      ...paused,
      id: "held",
      waitingWake: { reason: "person", retryAt: null } as const,
    };
    // Paused when it ran out, which it no longer is.
    const ended = { ...paused, id: "ended", status: "expired" as const };
    // Before the server said so in a field, it was only in the notice.
    const { pausedAt: _pausedAt, ...older } = paused;
    const focusOf = (...watches: ReadonlyArray<AwakesWatchRecord>) => {
      const focus = awakesPillFocus(groupAwakes(watches));
      return focus && [focus.kind, focus.watch.id, focus.count];
    };
    expect(focusOf()).toBeNull();
    expect(focusOf(ended)).toBeNull();
    expect(focusOf(running)).toEqual(["watching", "running", 1]);
    expect(focusOf(older)).toEqual(["watching", "paused", 1]);
    expect(focusOf(running, paused, longer)).toEqual(["paused", "longer", 2]);
    expect(focusOf(running, paused, held)).toEqual(["wake", "held", 1]);
    expect(groupAwakes([running, paused, longer]).active.map(({ id }) => id)).toEqual([
      "longer",
      "paused",
      "running",
    ]);
  });

  it.each([
    [1, 1, "Paused"],
    [2, 2, "2 paused"],
    [1, 2, "1 of 2 paused"],
  ])("says of %i paused out of %i: %s", (paused, active, label) => {
    expect(mSource(pausedAwakesLabel(paused, active))).toBe(label);
  });

  it.each([
    ["a Stop", { reason: "stop", retryAt: null, holdsOthers: true }, true],
    ["a wake in doubt", { reason: "person", retryAt: null, holdsOthers: false }, false],
    ["a retry", { reason: "failed", retryAt: "2026-06-01T12:05:00.000Z" }, false],
    // Servers from before `holdsOthers` held every other wake back until a person acted.
    ["an older server's hold", { reason: "person", retryAt: null }, true],
  ] as const)("knows whether running %s lets other wakes through", (_name, waitingWake, lets) => {
    expect(runLetsOthersThrough({ ...watch("held", "thread-1", "active"), waitingWake })).toBe(
      lets,
    );
  });

  it.each([
    ["2026-06-01T12:00:44.200Z", "45s"],
    ["2026-06-01T12:01:00.000Z", "1m"],
    ["2026-06-01T12:59:30.000Z", "1h"],
    ["2026-06-01T15:05:00.000Z", "3h 5m"],
    ["2026-06-03T16:00:00.000Z", "2d 4h"],
    ["2026-06-01T11:00:00.000Z", "0s"],
    [null, null],
    ["soon", null],
  ])("counts down to %s as %s", (target, expected) => {
    expect(formatAwakeCountdown(target, NOW)).toBe(expected);
    if (target === null || expected === null) return;
    const tick = awakeCountdownTick({ kind: "next", at: target, startedAtMs: 0 }, NOW);
    expect(formatAwakeCountdown(target, tick)).toBe(expected);
  });
});
