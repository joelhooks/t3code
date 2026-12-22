import { afterEach, beforeEach, expect, it } from "@effect/vitest";
import {
  type AwakesArmInput,
  EventId,
  type OrchestrationV2ThreadShell,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as AwakesService from "./AwakesService.ts";

const previousAwakesEnabled = process.env.T3CODE_AWAKES_ENABLED;
beforeEach(() => {
  process.env.T3CODE_AWAKES_ENABLED = "1";
  delete process.env.T3CODE_AWAKES_ALLOWED_THREADS;
  delete process.env.T3CODE_AWAKES_ALLOWED_ACTIONS;
});
afterEach(() => {
  if (previousAwakesEnabled === undefined) delete process.env.T3CODE_AWAKES_ENABLED;
  else process.env.T3CODE_AWAKES_ENABLED = previousAwakesEnabled;
  delete process.env.T3CODE_AWAKES_ALLOWED_THREADS;
  delete process.env.T3CODE_AWAKES_ALLOWED_ACTIONS;
});

const threadId = ThreadId.make("thread:awakes");
const START = Date.parse("2026-06-01T12:00:00.000Z");
const MINUTE = 60_000;
const BRIDGE_ENV = { T3CODE_AWAKES_BRIDGE_COMMAND: "notify-bus" };

/** The shell: a command passes once the test puts it in `passing`. */
const makeShell = Effect.gen(function* () {
  const passing = new Set<string>();
  const ran = yield* Queue.unbounded<{ readonly command: string; readonly cwd?: string }>();
  const bridged = yield* Queue.unbounded<string>();
  const layer = Layer.succeed(ProcessRunner.ProcessRunner, {
    run: ({ args, cwd, stdin }) => {
      const command = args[0] ?? "";
      const seen =
        stdin === undefined
          ? Queue.offer(ran, { command, ...(cwd === undefined ? {} : { cwd }) })
          : Queue.offer(bridged, stdin);
      return seen.pipe(
        Effect.as({
          stdout: "",
          stderr: "",
          code: ChildProcessSpawner.ExitCode(stdin !== undefined || passing.has(command) ? 0 : 1),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        }),
      );
    },
  });
  const nextBridged = Queue.take(bridged).pipe(
    Effect.map((line) => JSON.parse(line) as { event: string; watch: { status: string } }),
  );
  return { passing, ran, nextBridged, layer };
});

const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  model: "gpt-5",
  cwd: import.meta.dirname,
  capabilities: CodexProviderCapabilities,
  turns: [],
});

/** The clock moves first: the support layer's scheduler would replay every tick since 1970. */
const layerSupport = Layer.unwrap(
  TestClock.setTime(START).pipe(
    Effect.as(
      McpToolkitSupport.makeMcpTestBaseLayer({
        name: "awakes",
        adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
      }),
    ),
  ),
);

interface RunOptions {
  readonly dispatched?: Queue.Queue<string>;
  /** Stops the server after a message is accepted and before the watch notes it. */
  readonly dieAfterDispatch?: Deferred.Deferred<void>;
  readonly env?: Record<string, string>;
}

/** One server lifetime. Calling it again over the same support is a restart. */
const serverRun =
  (shell: Layer.Layer<ProcessRunner.ProcessRunner>, options: RunOptions = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) => {
    const layerThreads = Layer.effect(
      ThreadManagementService.ThreadManagementService,
      Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          dispatch: (command) =>
            real.dispatch(command).pipe(
              Effect.tap(() =>
                command.type === "message.dispatch" && options.dispatched !== undefined
                  ? Queue.offer(options.dispatched, command.text)
                  : Effect.void,
              ),
              Effect.tap(() =>
                options.dieAfterDispatch === undefined
                  ? Effect.void
                  : Deferred.succeed(options.dieAfterDispatch, undefined).pipe(
                      Effect.andThen(Effect.never),
                    ),
              ),
            ),
        }),
      ),
    );
    return effect.pipe(
      Effect.provide(
        Layer.fresh(AwakesService.layer).pipe(
          Layer.provide(Layer.mergeAll(layerThreads, shell)),
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(options.env ?? {}))),
        ),
      ),
    );
  };

const messages = Effect.flatMap(ThreadManagementService.ThreadManagementService, (threads) =>
  threads.getThreadRecords(threadId, ["messages"]),
).pipe(Effect.map((records) => records.messages));

const seed = Effect.fnUntraced(function* (overrides: Partial<OrchestrationV2ThreadShell> = {}) {
  const shell = {
    ...McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null }),
    worktreePath: import.meta.dirname,
    ...overrides,
  };
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make(`seed:${shell.id}`),
        type: "thread.created",
        threadId: shell.id,
        occurredAt: shell.createdAt,
        payload: McpToolAccessTestkit.idleThreadProjection(shell).thread,
      },
    ],
  });
});

const until = (overrides: { readonly expiresInMs?: number } = {}) =>
  ({
    action: "start",
    label: "Build",
    command: "test -f ready",
    intervalMs: MINUTE,
    instruction: "Read the build log.",
    ...overrides,
  }) satisfies AwakesArmInput;

it.effect("wakes the thread once its command passes, across a restart", () =>
  Effect.gen(function* () {
    yield* seed();
    const shell = yield* makeShell;
    const dispatched = yield* Queue.unbounded<string>();
    const armed = yield* serverRun(shell.layer)(
      Effect.gen(function* () {
        const awakes = yield* AwakesService.AwakesService;
        const watch = yield* awakes.arm(threadId, until());
        expect(yield* Queue.take(shell.ran)).toEqual({
          command: "test -f ready",
          cwd: import.meta.dirname,
        });
        return watch;
      }),
    );
    expect(armed).toMatchObject({ status: "active", kind: "until", threadId });

    shell.passing.add("test -f ready");
    yield* TestClock.adjust("1 hour");
    yield* serverRun(shell.layer, { dispatched })(
      Effect.gen(function* () {
        const awakes = yield* AwakesService.AwakesService;
        const text = yield* Queue.take(dispatched);
        expect(text).toContain('Watch "Build" is satisfied');
        expect(text).toContain("Read the build log.");
        expect((yield* awakes.list({})).activeCount).toBe(0);
      }),
    );
    // The message names itself as a watch's, so clients do not show it as the user's.
    expect(yield* messages).toMatchObject([
      { notification: { source: { kind: "monitor" }, outcome: "completed" }, createdBy: "agent" },
    ]);
  }).pipe(Effect.provide(layerSupport)),
);

it.effect("does not send a message twice when the server stops right after sending it", () =>
  Effect.gen(function* () {
    yield* seed();
    const shell = yield* makeShell;
    shell.passing.add("test -f ready");
    const dieAfterDispatch = yield* Deferred.make<void>();
    const { id } = yield* serverRun(shell.layer, { dieAfterDispatch })(
      Effect.gen(function* () {
        const awakes = yield* AwakesService.AwakesService;
        const watch = yield* awakes.arm(threadId, until());
        yield* Deferred.await(dieAfterDispatch);
        expect(yield* awakes.get(watch.id)).toMatchObject({ status: "satisfied", deliveries: 0 });
        return watch;
      }),
    );
    yield* serverRun(shell.layer, { env: BRIDGE_ENV })(
      Effect.gen(function* () {
        const awakes = yield* AwakesService.AwakesService;
        expect((yield* shell.nextBridged).event).toBe("fired");
        expect(yield* awakes.get(id)).toMatchObject({ status: "satisfied", deliveries: 1 });
      }),
    );
    expect(yield* messages).toHaveLength(1);
  }).pipe(Effect.provide(layerSupport)),
);

it.effect("repeats on its interval, skips ticks a busy thread has not read, and expires", () =>
  Effect.gen(function* () {
    yield* seed();
    const shell = yield* makeShell;
    const dispatched = yield* Queue.unbounded<string>();
    yield* serverRun(shell.layer, { dispatched, env: BRIDGE_ENV })(
      Effect.gen(function* () {
        const awakes = yield* AwakesService.AwakesService;
        const { id } = yield* awakes.arm(threadId, {
          action: "repeat",
          label: "Sweep",
          intervalMs: 10 * MINUTE,
          expiresInMs: 65 * MINUTE,
          instruction: "Sweep the queue.",
          first: "now",
        });
        expect(yield* Queue.take(dispatched)).toContain("Sweep the queue.");
        expect((yield* shell.nextBridged).event).toBe("armed");
        expect((yield* shell.nextBridged).event).toBe("fired");

        // The first message starts the idle thread, the second waits behind it, and later ones
        // add nothing.
        yield* TestClock.adjust("12 minutes");
        yield* Queue.take(dispatched);
        expect((yield* shell.nextBridged).event).toBe("fired");
        yield* TestClock.adjust("60 minutes");
        expect(yield* shell.nextBridged).toMatchObject({
          event: "expired",
          watch: { status: "expired" },
        });
        expect(yield* awakes.get(id)).toMatchObject({ status: "expired", deliveries: 2 });
      }),
    );
    expect(yield* messages).toHaveLength(2);
  }).pipe(Effect.provide(layerSupport)),
);

it.effect("runs a machine's current sensors, keeps its state over a restart, and finishes", () =>
  Effect.gen(function* () {
    yield* seed();
    const shell = yield* makeShell;
    const dispatched = yield* Queue.unbounded<string>();
    const { id } = yield* serverRun(shell.layer, { dispatched })(
      Effect.gen(function* () {
        const awakes = yield* AwakesService.AwakesService;
        shell.passing.add("built");
        const watch = yield* awakes.arm(threadId, {
          action: "machine",
          label: "Release",
          machine: {
            initial: "building",
            sensors: {
              built: { condition: "built", intervalSeconds: 30 },
              live: { condition: "live", intervalSeconds: 30 },
            },
            states: {
              building: { on: { built: "deploying" } },
              deploying: { entry: [{ notify: "Built." }], on: { live: "live" } },
              live: { entry: [{ wake: "Check the site." }], final: true },
            },
          },
        });
        expect(yield* Queue.take(dispatched)).toContain('entered state "deploying"');
        expect((yield* Queue.take(shell.ran)).command).toBe("built");
        // The new state's sensor runs at once, and the old state's stops.
        expect((yield* Queue.take(shell.ran)).command).toBe("live");
        return watch;
      }),
    );
    yield* serverRun(shell.layer, { dispatched })(
      Effect.gen(function* () {
        const awakes = yield* AwakesService.AwakesService;
        expect(yield* awakes.get(id)).toMatchObject({
          status: "active",
          currentState: "deploying",
        });
        shell.passing.add("live");
        yield* TestClock.adjust("1 minute");
        expect(yield* Queue.take(dispatched)).toContain("Check the site.");
        expect(yield* awakes.get(id)).toMatchObject({ status: "completed", currentState: "live" });
      }),
    );
  }).pipe(Effect.provide(layerSupport)),
);

it.effect("stops checking once cancelled, and a watch ends only once", () =>
  Effect.gen(function* () {
    yield* seed();
    const shell = yield* makeShell;
    yield* serverRun(shell.layer)(
      Effect.gen(function* () {
        const awakes = yield* AwakesService.AwakesService;
        const { id } = yield* awakes.arm(threadId, until());
        yield* Queue.take(shell.ran);
        const endings = yield* Effect.all(
          [Effect.result(awakes.cancel(id)), Effect.result(awakes.complete(id))],
          { concurrency: "unbounded" },
        );
        expect(endings.map(({ _tag }) => _tag)).toEqual(["Success", "Failure"]);
        expect(yield* awakes.complete(id).pipe(Effect.flip)).toMatchObject({
          _tag: "AwakesWatchNotActiveError",
          status: "cancelled",
        });
        yield* TestClock.adjust("1 hour");
        expect(yield* Queue.size(shell.ran)).toBe(0);
        expect((yield* awakes.list({ threadId })).watches).toEqual([]);
        expect((yield* awakes.list({ threadId, includeCompleted: true })).watches).toHaveLength(1);
      }),
    );
    expect(yield* messages).toEqual([]);
  }).pipe(Effect.provide(layerSupport)),
);

it.effect("tells the thread when a watch expires without passing", () =>
  Effect.gen(function* () {
    yield* seed();
    const shell = yield* makeShell;
    const dispatched = yield* Queue.unbounded<string>();
    yield* serverRun(shell.layer, { dispatched })(
      Effect.gen(function* () {
        const awakes = yield* AwakesService.AwakesService;
        const { id } = yield* awakes.arm(threadId, until({ expiresInMs: 90_000 }));
        yield* Queue.take(shell.ran);
        yield* TestClock.adjust("2 minutes");
        expect(yield* Queue.take(dispatched)).toContain("expired after");
        expect(yield* awakes.get(id)).toMatchObject({ status: "expired" });
      }),
    );
  }).pipe(Effect.provide(layerSupport)),
);

it.effect("runs no commands for a thread without full access", () =>
  Effect.gen(function* () {
    yield* seed({ runtimeMode: "approval-required" });
    const shell = yield* makeShell;
    const dispatched = yield* Queue.unbounded<string>();
    yield* serverRun(shell.layer, { dispatched })(
      Effect.gen(function* () {
        const awakes = yield* AwakesService.AwakesService;
        const { id } = yield* awakes.arm(threadId, until());
        expect(yield* Queue.take(dispatched)).toContain("no longer has full access");
        expect(yield* awakes.get(id)).toMatchObject({ status: "failed" });
        expect(yield* Queue.size(shell.ran)).toBe(0);
      }),
    );
  }).pipe(Effect.provide(layerSupport)),
);
