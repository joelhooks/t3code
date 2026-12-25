import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { AWAKES_LIMITS, type AwakesArmInput } from "@t3tools/contracts/awakes";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ServerConfig from "../config.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { OrchestratorDispatchError } from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as AwakesService from "./AwakesService.ts";
import * as AwakesStore from "./AwakesStore.ts";
import * as WakeAlerts from "./WakeAlerts.ts";
import { wakeMessageId } from "./wakeMessage.ts";
import { CHECK_COMMAND, CHECK_STARTED } from "./checkRunner.ts";
import type { StoredWatch } from "./watchState.ts";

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
/** Lets the thread arm watches on this file's provider, whose callers T3 Code cannot check. */
const nameThread = () => {
  process.env.T3CODE_AWAKES_ALLOWED_THREADS = threadId;
};
const START = Date.parse("2026-06-01T12:00:00.000Z");
const MINUTE = 60_000;
const BRIDGE_ENV = { T3CODE_AWAKES_BRIDGE_COMMAND: "notify-bus" };

const commandOf = ({ env }: ProcessRunner.ProcessRunInput) => env?.[CHECK_COMMAND];

type Threads = ThreadManagementService.ThreadManagementService["Service"];

/** A prompt the provider took: the only thing that counts as one wake. */
interface Prompt {
  readonly text: string;
  readonly end: (failure?: OrchestrationV2ProviderFailure) => Effect.Effect<void>;
  /** Fails the turn and reports that its prompt never reached the agent after all. */
  readonly drop: (failure: OrchestrationV2ProviderFailure) => Effect.Effect<void>;
}

/**
 * What outlives a server: its database files, the provider and the shell. Each `server` call is one
 * lifetime of the real orchestrator, effect worker and startup recovery over those files.
 */
const makeWorld = Effect.gen(function* () {
  // First, or the support layer's scheduler would replay every tick since 1970.
  yield* TestClock.setTime(START);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-awakes-" });
  const folder = path.join(home, "work");
  yield* fileSystem.makeDirectory(folder);
  const databasePath = path.join(home, "thread.sqlite");

  const prompts = yield* Queue.unbounded<Prompt>();
  /** Starts that reached the provider, taken or not. */
  const starts = yield* Queue.unbounded<string>();
  const provider: {
    /**
     * With `silent`, the agent shows no sign of a prompt that was sent to it. With `unsent`, the
     * turn is announced and its prompt never leaves.
     */
    mode: "take" | "hang" | "silent" | "unsent" | OrchestrationV2ProviderFailure["class"];
    /** Fails a start after the prompt was offered, and before any turn is announced. */
    failsWith?: unknown;
    neverOpens?: boolean;
    /** Ends a turn that is interrupted, as a provider does. */
    endsOnInterrupt?: boolean;
  } = { mode: "take" };
  const opens = yield* Queue.unbounded<void>();
  const passing = new Set<string>();
  /** Commands that time out, whose launcher fails, or that cannot run at all. */
  const broken = new Map<string, "hangs" | "never starts" | "cannot run">();
  const ran = yield* Queue.unbounded<ProcessRunner.ProcessRunInput>();
  const bridged = yield* Queue.unbounded<string>();
  const saved = yield* Queue.unbounded<StoredWatch>();
  /** When each phone alert was given. */
  const alerted = yield* Queue.unbounded<number>();

  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    model: "gpt-5",
    cwd: folder,
    capabilities: CodexProviderCapabilities,
    turns,
    onStart: (turn) =>
      Effect.gen(function* () {
        yield* Queue.offer(starts, turn.message.text);
        if (provider.mode === "hang") return yield* Effect.never;
        if (provider.failsWith !== undefined) {
          yield* turn.onPromptOffer ?? Effect.void;
          return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
            driver: ProviderDriverKind.make("codex"),
            threadId: turn.threadId,
            providerThreadId: turn.providerThread.id,
            runId: turn.runId,
            cause: provider.failsWith,
          });
        }
        if (provider.mode === "unsent") return;
        if (provider.mode === "take" || provider.mode === "silent") {
          return yield* turn.onPromptOffer ?? Effect.void;
        }
        return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
          driver: ProviderDriverKind.make("codex"),
          threadId: turn.threadId,
          providerThreadId: turn.providerThread.id,
          runId: turn.runId,
          refusedBeforePrompt: true,
          cause: new Error("The provider is down."),
        });
      }),
  });
  const takePrompt = (input: ProviderAdapter.ProviderAdapterTurnInput): Effect.Effect<void> =>
    Effect.suspend(() => {
      const started = turns.at(-1);
      if (started === undefined) return Effect.die("the turn did not start");
      const driver = ProviderDriverKind.make("codex");
      const providerTurnId = ProviderTurnId.make(`provider-turn:${input.attemptId}`);
      const end: Prompt["end"] = (failure) =>
        Queue.offer(started.events, {
          type: "turn.terminal",
          driver,
          providerThreadId: input.providerThread.id,
          providerTurnId,
          runOrdinal: input.runOrdinal,
          threadDisposition: "reusable",
          ...(failure === undefined
            ? { status: "completed", failure: null }
            : { status: "failed", failure, failureItemOrdinal: input.runOrdinal * 100 + 99 }),
        }).pipe(Effect.asVoid);
      const drop: Prompt["drop"] = Effect.fnUntraced(function* (failure) {
        const now = yield* DateTime.now;
        yield* Queue.offer(started.events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: {
            id: providerTurnId,
            providerThreadId: input.providerThread.id,
            nodeId: input.rootNodeId,
            runAttemptId: input.attemptId,
            nativeTurnRef: null,
            ordinal: input.providerTurnOrdinal,
            status: "failed",
            promptDropped: true,
            startedAt: now,
            completedAt: now,
          },
        });
        yield* end(failure);
      });
      return Queue.offer(prompts, { text: input.message.text, end, drop }).pipe(Effect.asVoid);
    });
  let nativeSessions = 0;
  const recordingAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
    ...adapter,
    openSession: (input) =>
      Queue.offer(opens, undefined).pipe(
        Effect.andThen(
          Effect.suspend(() => (provider.neverOpens ? Effect.never : adapter.openSession(input))),
        ),
        Effect.map((session) => ({
          ...session,
          // As a real provider does, so that two sessions of one thread are told apart.
          ensureThread: (thread) =>
            session.ensureThread(thread).pipe(
              Effect.map((row) => ({
                ...row,
                nativeThreadRef: {
                  driver: row.driver,
                  nativeId: `native-session-${++nativeSessions}`,
                  strength: "strong" as const,
                },
              })),
            ),
          ...(provider.mode === "silent" || provider.mode === "unsent"
            ? { reportsPromptHandover: true as const }
            : {}),
          startTurn: (turn) =>
            session.startTurn(turn).pipe(
              Effect.tap(() =>
                provider.mode === "unsent"
                  ? Effect.void
                  : (turn.promptHandover?.sending ?? Effect.void),
              ),
              Effect.tap(() =>
                provider.mode === "silent" || provider.mode === "unsent"
                  ? Effect.void
                  : (turn.promptHandover?.taken ?? Effect.void),
              ),
              Effect.tap(() => takePrompt(turn)),
            ),
          steerTurn: () => Effect.void,
          interruptTurn: (interrupt) =>
            Effect.suspend(() => {
              const started = turns.at(-1);
              if (provider.endsOnInterrupt !== true || started === undefined) return Effect.void;
              return Queue.offer(started.events, {
                type: "turn.terminal",
                driver: ProviderDriverKind.make("codex"),
                providerThreadId: interrupt.providerThread.id,
                providerTurnId: interrupt.providerTurnId,
                runOrdinal: started.turn.runOrdinal,
                threadDisposition: "reusable",
                status: "interrupted",
                failure: null,
              }).pipe(Effect.asVoid);
            }),
        })),
      ),
  };

  /** With `real`, checks run as real processes, and `ran` hears of each once it has ended. */
  const shell: {
    real: boolean;
    hold?: (
      command: string,
      timeout: ProcessRunner.ProcessRunInput["timeout"],
    ) => Effect.Effect<void>;
  } = { real: false };
  const realShell = yield* ProcessRunner.make();
  const layerShell = Layer.succeed(ProcessRunner.ProcessRunner, {
    run: (input) =>
      Effect.gen(function* () {
        if (shell.real) {
          return yield* realShell.run(input).pipe(Effect.ensuring(Queue.offer(ran, input)));
        }
        const command = commandOf(input) ?? "";
        if (shell.hold !== undefined) yield* shell.hold(command, input.timeout);
        yield* input.stdin === undefined
          ? Queue.offer(ran, input)
          : Queue.offer(bridged, input.stdin);
        if (broken.get(command) === "cannot run") {
          return yield* new ProcessRunner.ProcessSpawnError({
            command: input.command,
            argumentCount: input.args.length,
            cwd: input.cwd,
            cause: new Error("Its folder is gone."),
          });
        }
        const neverStarts = broken.get(command) === "never starts";
        if (!neverStarts) input.onStdoutChunk?.(new TextEncoder().encode(CHECK_STARTED));
        const timedOut = broken.get(command) === "hangs";
        const passes = input.stdin !== undefined || passing.has(command);
        return {
          stdout: "",
          stderr: "",
          code: timedOut ? null : ChildProcessSpawner.ExitCode(passes && !neverStarts ? 0 : 1),
          timedOut,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });
  /** States of a watch that cannot be saved. */
  const disk = { refuses: (_watch: StoredWatch): boolean => false };
  const layerStore = Layer.effect(
    AwakesStore.AwakesStore,
    Effect.map(AwakesStore.AwakesStore, (store) =>
      AwakesStore.AwakesStore.of({
        ...store,
        save: (watch) =>
          disk.refuses(watch)
            ? new AwakesStore.AwakesStoreError({ operation: "save", cause: "The disk is full." })
            : store.save(watch).pipe(Effect.tap(() => Queue.offer(saved, watch))),
        saveAlert: (alert) =>
          store.saveAlert(alert).pipe(Effect.tap(() => Queue.offer(alerted, alert.since))),
      }),
    ),
  ).pipe(
    Layer.provide(AwakesStore.layer),
    Layer.provide(ServerConfig.layerTest(import.meta.dirname, home)),
  );

  const server = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    options: {
      readonly env?: Record<string, string>;
      readonly dispatch?: (real: Threads["dispatch"]) => Threads["dispatch"];
    } = {},
  ) => {
    const layerThreads = Layer.effect(
      ThreadManagementService.ThreadManagementService,
      Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
        ThreadManagementService.ThreadManagementService.of({
          ...real,
          dispatch: options.dispatch?.(real.dispatch) ?? real.dispatch,
        }),
      ),
    );
    return effect.pipe(
      Effect.provide(
        AwakesService.layerWithoutStore.pipe(
          Layer.provide(WakeAlerts.layerWithoutStore),
          Layer.provide(Layer.mergeAll(layerThreads, layerShell, layerStore)),
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(options.env ?? {}))),
          Layer.provideMerge(
            McpToolkitSupport.makeMcpTestBaseLayer({
              name: "awakes",
              // Where the config above puts it, so both keep one watch file across restarts.
              stateDir: path.join(home, "userdata"),
              adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([recordingAdapter]),
              databaseLayer: SqlitePersistence.layerFromPath(databasePath).pipe(
                Layer.provide(NodeServices.layer),
              ),
              recoverOnStartup: true,
            }),
          ),
          Layer.fresh,
        ),
      ),
    );
  };

  /** The next saved state of a watch that matches, so a test moves the clock only after it. */
  const awaitSaved = (matches: (watch: StoredWatch) => boolean) =>
    Stream.fromQueue(saved).pipe(Stream.filter(matches), Stream.runHead);
  const awaitWait = (reason: string, tries?: number) =>
    awaitSaved(({ facts }) => {
      const wait = facts.pending[0]?.wait;
      return wait?.reason === reason && (tries === undefined || wait.tries === tries);
    });
  /** A watch's `count`th wake was taken, and its turn ended. */
  const awaitTurnEnd = (count = 1) =>
    awaitSaved(
      ({ facts }) =>
        facts.deliveries === count && facts.turn === null && facts.lastTurnEndedAt !== null,
    );
  /** A watch was paused, or went on or ended where it should have been. */
  const awaitPause = awaitSaved(
    ({ status, facts }) => facts.paused !== undefined || facts.checks > 1 || status !== "active",
  );
  const nextBridged = Queue.take(bridged).pipe(
    Effect.map((line) => JSON.parse(line) as { event: string; watch: { status: string } }),
  );
  /** Keeps a copy of the thread database, to put back as a power cut could. */
  const backupPath = path.join(home, "backup.sqlite");
  const backUpThreads = fileSystem.copyFile(databasePath, backupPath);
  const loseLastSaves = Effect.gen(function* () {
    yield* fileSystem.remove(`${databasePath}-wal`, { force: true });
    yield* fileSystem.remove(`${databasePath}-shm`, { force: true });
    yield* fileSystem.copyFile(backupPath, databasePath);
  });
  const rewriteWatch = (watchId: string, change: (watch: StoredWatch) => StoredWatch) =>
    Effect.gen(function* () {
      const store = yield* AwakesStore.AwakesStore;
      const stored = (yield* store.load).find(({ id }) => id === watchId);
      if (stored === undefined) return yield* Effect.die(`missing saved watch ${watchId}`);
      yield* store.save(change(stored));
    }).pipe(Effect.provide(layerStore));
  /** Threads whose phone alert is on record. */
  const alerts = Effect.flatMap(AwakesStore.AwakesStore, (store) => store.loadAlerts).pipe(
    Effect.provide(layerStore),
  );
  return {
    folder,
    server,
    provider,
    shell,
    disk,
    passing,
    broken,
    prompts,
    starts,
    opens,
    ran,
    nextBridged,
    awaitSaved,
    awaitWait,
    awaitTurnEnd,
    awaitPause,
    alerts,
    alerted,
    backUpThreads,
    loseLastSaves,
    rewriteWatch,
  };
});

const threadRuns = Effect.flatMap(ThreadManagementService.ThreadManagementService, (threads) =>
  threads.getThreadRecords(threadId, ["runs", "messages"]),
);
const wakeMessages = Effect.map(threadRuns, ({ messages }) =>
  messages.filter(({ id }) => id.startsWith("message:awakes:")),
);
const wakeRuns = Effect.map(threadRuns, ({ runs }) =>
  runs.filter(({ userMessageId }) => userMessageId.startsWith("message:awakes:")),
);

/** What watches show in the thread without waking it. */
const notices = Effect.map(threadRuns, ({ messages }) =>
  messages.flatMap(({ id, text, delivery, runId }) =>
    id.startsWith("notice:awakes:") && delivery?.wake === "never" && runId === null ? [text] : [],
  ),
);
const awaitShown = (world: Effect.Success<typeof makeWorld>, count = 1) =>
  world.awaitSaved(({ facts }) => facts.notices.length === 0 && facts.deliveries === count);

/** A folder outside any repository, so turns take no checkpoints in the checkout running this. */
const seed = Effect.fnUntraced(function* (
  folder: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
) {
  const shell = {
    ...McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null }),
    worktreePath: folder,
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

const say = Effect.fnUntraced(function* (
  text: string,
  from: "user" | "agent" = "user",
  schedule: { readonly freshContext?: true; readonly scheduledTaskId?: ScheduledTaskId } = {},
) {
  yield* (yield* ThreadManagementService.ThreadManagementService).dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`say:${text}`),
    threadId,
    messageId: MessageId.make(`say:${text}`),
    text,
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: from,
    creationSource: from === "user" ? "web" : "server",
    ...schedule,
  });
});

const stop = Effect.flatMap(ThreadManagementService.ThreadManagementService, (threads) =>
  threads.dispatch({ type: "thread.stop", commandId: CommandId.make("stop"), threadId }),
);

const setMode = (mode: "full-access" | "approval-required" | "default" | "plan") =>
  Effect.flatMap(ThreadManagementService.ThreadManagementService, (threads) =>
    threads.dispatch(
      mode === "plan" || mode === "default"
        ? {
            type: "thread.interaction-mode.set",
            commandId: CommandId.make(`mode:${mode}`),
            threadId,
            interactionMode: mode,
          }
        : {
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(`mode:${mode}`),
            threadId,
            runtimeMode: mode,
          },
    ),
  );

const moveThread = (
  expected: "pending" | "departing" | null,
  state: "pending" | "departing" | "departed" | "failed" | null,
) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const move = {
      handoffId: "move",
      environmentId: EnvironmentId.make("desk"),
      label: "Desk",
    };
    const states = {
      pending: { ...move, state: "pending" },
      departing: { ...move, state: "departing" },
      departed: { ...move, state: "departed", threadId: ThreadId.make("thread:there") },
      failed: { ...move, state: "failed", lastError: "It stopped answering." },
    } as const;
    yield* threads.dispatch({
      type: "thread.handoff.update",
      commandId: CommandId.make(`move:${expected}:${state}`),
      threadId,
      expected,
      handoff: state === null ? null : states[state],
    });
  });

/** T3 repeats a completed run's last update once its checkpoint settles; until then it is busy. */
const awaitRunEnd = Effect.fnUntraced(function* (messageId: string) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  yield* threads
    .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType: "run.updated" })
    .pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "run.updated" &&
          event.payload.userMessageId === messageId &&
          ThreadManagementService.isTerminalRunStatus(event.payload.status),
      ),
      Stream.drop(1),
      Stream.runHead,
    );
});

const awaitHeld = Effect.fnUntraced(function* (messageId: string) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  yield* threads
    .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType: "run.updated" })
    .pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "run.updated" &&
          event.payload.userMessageId === messageId &&
          event.payload.queueHeld === true,
      ),
      Stream.runHead,
    );
});

const until = (label = "Build", command = "test -f ready") =>
  ({
    action: "start",
    label,
    condition: command,
    intervalSeconds: 60,
    instruction: `Read the ${label} log.`,
  }) satisfies AwakesArmInput;

const arm = (input: AwakesArmInput, nativeSessionId?: string) =>
  Effect.flatMap(AwakesService.AwakesService, (awakes) =>
    awakes.arm(threadId, input, { nativeSessionId }),
  );

/** What the Codex adapter reports of an app-server that does not reply in time. */
class Unanswered extends Schema.TaggedError<Unanswered>()("CodexAppServerUnresponsiveError", {}) {}

/** The wake of a watch that matched, set aside for a person when the server started. */
const setAside =
  (cause: "unconfirmed" | "error") =>
  (watch: StoredWatch): StoredWatch => ({
    ...watch,
    status: "satisfied",
    facts: {
      ...watch.facts,
      pending: [
        {
          key: "satisfied",
          outcome: "completed",
          summary: `${watch.label}: satisfied`,
          text: `Watch "${watch.label}" is satisfied.`,
          raisedAt: START,
          accepted: false,
          ...(cause === "unconfirmed" ? { unconfirmed: true } : {}),
          wait: { reason: "person", since: START, until: null, tries: 0, cause },
        },
      ],
    },
  });

const failure = (failureClass: OrchestrationV2ProviderFailure["class"], resetAt?: string) => ({
  class: failureClass,
  message: "Provider failed.",
  code: null,
  retryable: false,
  ...(resetAt === undefined ? {} : { resetAt }),
});

describe("AwakesService", () => {
  it.effect("wakes the thread once its command passes, across a restart", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* world.server(
        Effect.gen(function* () {
          yield* seed(world.folder);
          expect(yield* arm(until())).toMatchObject({ status: "active", kind: "until", threadId });
          expect(yield* Queue.take(world.ran)).toMatchObject({
            cwd: world.folder,
            env: { T3CODE_THREAD_ID: threadId, [CHECK_COMMAND]: "test -f ready" },
            extendEnv: false,
          });
        }),
      );
      world.passing.add("test -f ready");
      yield* TestClock.adjust("1 hour");
      yield* world.server(
        Effect.gen(function* () {
          const awakes = yield* AwakesService.AwakesService;
          const prompt = yield* Queue.take(world.prompts);
          expect(prompt.text).toContain('Watch "Build" is satisfied');
          expect(prompt.text).toContain("Read the Build log.");
          yield* prompt.end();
          yield* world.awaitTurnEnd();
          expect(yield* awakes.list({})).toMatchObject({ activeCount: 0, watches: [] });
          // The message names itself as a watch's, so clients do not show it as the user's.
          expect(yield* wakeMessages).toMatchObject([
            {
              notification: { source: { kind: "monitor" }, outcome: "completed" },
              createdBy: "agent",
            },
          ]);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([{ restarts: false }, { restarts: true }])(
    "wakes the scheduled job that armed it, not the conversation (restart: $restarts)",
    ({ restarts }) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const turn = Effect.fnUntraced(function* (
          text: string,
          during: Effect.Effect<void, never, AwakesService.AwakesService> = Effect.void,
        ) {
          const prompt = yield* Queue.take(world.prompts);
          expect(prompt.text).toContain(text);
          yield* during;
          yield* prompt.end();
          yield* awaitRunEnd(`say:${text}`);
        });
        const wakes = Effect.gen(function* () {
          world.passing.add("test -f ready");
          yield* TestClock.adjust("2 minutes");
          expect((yield* Queue.take(world.prompts)).text).toContain("Read the Build log.");
          const { runs } = yield* threadRuns;
          const sessionOf = (messageId: string) =>
            runs.find(({ userMessageId }) => userMessageId === messageId)?.providerThreadId;
          const [wake] = yield* wakeRuns;
          expect(wake?.providerThreadId).toBe(sessionOf("say:daily job"));
          expect(wake?.providerThreadId).not.toBe(sessionOf("say:carry on"));
        });
        yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder);
            yield* say("hello");
            yield* turn("hello");
            yield* say("daily job", "agent", {
              freshContext: true,
              scheduledTaskId: ScheduledTaskId.make("task:daily"),
            });
            yield* turn(
              "daily job",
              arm(until()).pipe(
                Effect.andThen(world.awaitSaved(({ facts }) => facts.checks === 1)),
                Effect.orDie,
                Effect.asVoid,
              ),
            );
            yield* say("carry on");
            yield* turn("carry on");
            if (!restarts) yield* wakes;
          }),
        );
        if (restarts) yield* world.server(wakes);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["job", "conversation"] as const)(
    "wakes the %s that armed it by itself while the other one's turn ran",
    (caller) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.server(
          Effect.gen(function* () {
            const threads = yield* ThreadManagementService.ThreadManagementService;
            const daily = {
              freshContext: true,
              scheduledTaskId: ScheduledTaskId.make("task:daily"),
            } as const;
            const sessionOf = Effect.fnUntraced(function* (messageId: string) {
              const { runs, providerThreads } = yield* threads.getThreadRecords(threadId, [
                "runs",
                "providerThreads",
              ]);
              const run = runs.find(({ userMessageId }) => userMessageId === messageId);
              return providerThreads.find(({ id }) => id === run?.providerThreadId);
            });
            const armedDuring = Effect.fnUntraced(function* (text: string, by?: string) {
              const prompt = yield* Queue.take(world.prompts);
              expect(prompt.text).toContain(text);
              if (by !== undefined) {
                yield* arm(until(), (yield* sessionOf(by))?.nativeThreadRef?.nativeId ?? undefined);
                yield* world.awaitSaved(({ facts }) => facts.checks === 1);
              }
              yield* prompt.end();
              yield* awaitRunEnd(`say:${text}`);
            });
            yield* seed(world.folder);
            yield* say("hello");
            yield* armedDuring("hello");
            yield* say("daily job", "agent", daily);
            yield* armedDuring("daily job", caller === "conversation" ? "say:hello" : undefined);
            yield* say("carry on");
            yield* armedDuring("carry on", caller === "job" ? "say:daily job" : undefined);

            world.passing.add("test -f ready");
            yield* TestClock.adjust("2 minutes");
            expect((yield* Queue.take(world.prompts)).text).toContain("Read the Build log.");
            const [wake] = yield* wakeRuns;
            const own = yield* sessionOf(caller === "job" ? "say:daily job" : "say:hello");
            expect(own).toBeDefined();
            expect(wake?.providerThreadId).toBe(own?.id);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("waits behind a busy turn and counts only once the provider takes the prompt", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      world.passing.add("test -f ready");
      yield* world.server(
        Effect.gen(function* () {
          const awakes = yield* AwakesService.AwakesService;
          yield* seed(world.folder);
          yield* say("busy");
          const busy = yield* Queue.take(world.prompts);
          const { id } = yield* arm(until());
          yield* world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === true);
          expect(yield* awakes.get(id)).toMatchObject({ status: "satisfied", deliveries: 0 });
          expect((yield* awakes.list({ threadId })).watches).toHaveLength(1);
          yield* busy.end();
          expect((yield* Queue.take(world.prompts)).text).toContain('"Build"');
          yield* world.awaitSaved(({ facts }) => facts.deliveries === 1);
          expect(yield* Queue.size(world.prompts)).toBe(0);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  describe("restarts", () => {
    it.effect.each(["before", "after"] as const)(
      "sends one wake when the server stops right %s the thread accepts it",
      (when) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          world.passing.add("test -f ready");
          const died = yield* Deferred.make<void>();
          const die = Deferred.succeed(died, undefined).pipe(Effect.andThen(Effect.never));
          yield* world.server(
            Effect.gen(function* () {
              yield* seed(world.folder);
              yield* say("busy");
              yield* Queue.take(world.prompts);
              yield* arm(until());
              yield* Deferred.await(died);
            }),
            {
              dispatch: (real) => (command) =>
                command.type !== "message.dispatch" || !command.messageId.includes(":awakes:")
                  ? real(command)
                  : when === "before"
                    ? die
                    : real(command).pipe(Effect.andThen(die)),
            },
          );
          yield* world.server(
            Effect.gen(function* () {
              // Nothing else starts a queue that a restart left idle.
              if (when === "after") yield* world.awaitWait("idle");
              yield* TestClock.adjust("10 seconds");
              yield* (yield* Queue.take(world.prompts)).end();
              yield* world.awaitTurnEnd();
              expect(yield* wakeMessages).toHaveLength(1);
              expect(yield* wakeRuns).toHaveLength(1);
              expect(yield* Queue.size(world.prompts)).toBe(0);
            }),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("sends a wake again until a restart no longer cuts it, up to three times", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.passing.add("test -f ready");
        world.provider.mode = "hang";
        yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder);
            yield* arm(until());
            yield* Effect.all(
              [
                Queue.take(world.starts),
                world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === true),
              ],
              { concurrency: "unbounded" },
            );
          }),
        );
        yield* TestClock.adjust("1 second");
        yield* world.server(Queue.take(world.starts));
        yield* TestClock.adjust("1 second");
        yield* world.server(Queue.take(world.starts));
        yield* TestClock.adjust("1 second");
        yield* world.server(Queue.take(world.starts));
        yield* TestClock.adjust("1 second");
        world.provider.mode = "take";
        yield* world.server(
          Effect.gen(function* () {
            const awakes = yield* AwakesService.AwakesService;
            yield* world.awaitWait("person");
            yield* world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === false);
            expect(yield* wakeRuns).toMatchObject([
              { status: "cancelled", queueHoldReason: "restart_limit" },
            ]);
            const threads = yield* ThreadManagementService.ThreadManagementService;
            const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
              turnItemTypes: ["system_notice"],
            });
            expect(turnItems).toMatchObject([
              { title: "Wake set aside", message: expect.stringContaining("stopped 3 times") },
            ]);
            const [watch] = (yield* awakes.list({ threadId })).watches;
            expect(watch?.failureMessage).toContain("waiting for you");
            expect(yield* Queue.size(world.starts)).toBe(0);
            // A person can still run it.
            yield* TestClock.adjust("1 second");
            yield* say("go on");
            const texts = [
              (yield* Queue.take(world.prompts).pipe(Effect.tap((prompt) => prompt.end()))).text,
              (yield* Queue.take(world.prompts)).text,
            ];
            expect(texts.filter((text) => text.includes('"Build"'))).toHaveLength(1);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("delivers a wake once when a restart cuts it before the prompt lands", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.passing.add("test -f ready");
        world.provider.mode = "hang";
        yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder);
            yield* arm(until());
            yield* Effect.all(
              [
                Queue.take(world.starts),
                world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === true),
              ],
              { concurrency: "unbounded" },
            );
          }),
        );
        yield* TestClock.adjust("1 second");
        world.provider.mode = "take";
        yield* world.server(
          Effect.gen(function* () {
            yield* (yield* Queue.take(world.prompts)).end();
            yield* world.awaitTurnEnd();
            expect(yield* wakeRuns).toMatchObject([{ status: "completed" }]);
          }),
        );
        expect(yield* Queue.size(world.prompts)).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("runs a queued wake after a restart that left an approval open", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.passing.add("test -f ready");
        yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder);
            yield* say("busy");
            yield* Queue.take(world.prompts);
            yield* arm(until());
            yield* world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === true);
            const [run] = (yield* threadRuns).runs;
            const now = yield* DateTime.now;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("approval"),
                  type: "runtime-request.updated",
                  threadId,
                  occurredAt: now,
                  payload: {
                    id: RuntimeRequestId.make("approval"),
                    nodeId: run?.rootNodeId ?? NodeId.make("missing"),
                    providerTurnId: null,
                    nativeRequestRef: null,
                    kind: "command",
                    status: "pending",
                    responseCapability: {
                      type: "live",
                      providerSessionId: ProviderSessionId.make("session:missing"),
                    },
                    createdAt: now,
                    resolvedAt: null,
                  },
                },
              ],
            });
          }),
        );
        yield* world.server(
          Effect.gen(function* () {
            yield* world.awaitWait("idle");
            expect((yield* wakeRuns)[0]?.queueHeld).not.toBe(true);
            yield* TestClock.adjust("10 seconds");
            expect((yield* Queue.take(world.prompts)).text).toContain('"Build"');
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("sends a wake again when a power cut lost the thread's copy of it", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder);
            yield* arm(until());
            yield* Queue.take(world.ran);
          }),
        );
        yield* world.backUpThreads;
        world.passing.add("test -f ready");
        yield* TestClock.adjust("2 minutes");
        yield* world.server(
          Effect.gen(function* () {
            yield* (yield* Queue.take(world.prompts)).end();
            yield* world.awaitTurnEnd();
          }),
        );
        yield* world.loseLastSaves;
        yield* world.server(
          Effect.gen(function* () {
            yield* TestClock.adjust("2 minutes");
            const prompt = yield* Queue.take(world.prompts);
            expect(prompt.text).toContain('"Build"');
            yield* prompt.end();
            yield* world.awaitTurnEnd();
            expect(yield* wakeMessages).toHaveLength(1);
          }),
        );
        // Nothing was lost this time, so nothing is sent.
        yield* world.server(TestClock.adjust("2 minutes"));
        expect(yield* Queue.size(world.prompts)).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  describe("a wake the agent may already have", () => {
    const REPEAT = "This wake may have reached you before.";
    const isWake = ({ text }: { readonly text: string }) => text.includes("is satisfied");

    /** Sends a wake whose turn is announced and fails without a sign that the agent has it. */
    const untilHeld = Effect.fnUntraced(function* (
      world: Effect.Success<typeof makeWorld>,
      watch = until(),
    ) {
      world.provider.mode = "silent";
      world.passing.add("test -f ready");
      yield* seed(world.folder);
      const { id } = yield* arm(watch);
      const prompt = yield* Queue.take(world.prompts);
      expect(prompt.text).not.toContain(REPEAT);
      yield* prompt.end(failure("provider_error"));
      yield* world.awaitWait("person");
      expect(yield* (yield* AwakesService.AwakesService).get(id)).toMatchObject({
        deliveries: 0,
        waitingWake: { reason: "person", retryAt: null },
      });
      world.provider.mode = "take";
      return id;
    });
    const refuse = (
      command: Parameters<Threads["dispatch"]>[0],
      kind: "recorded" | "thrown",
      real: Threads["dispatch"],
    ) =>
      kind === "thrown" || command.type !== "message.dispatch"
        ? new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The thread was busy.",
          })
        : real({
            ...command,
            dispatchMode: { type: "steer_active", targetRunId: RunId.make("run:missing") },
          });
    /** The wake's prompt, with the warning, and the same text in the thread. */
    const expectWarnedWake = Effect.fnUntraced(function* (world: Effect.Success<typeof makeWorld>) {
      const prompt = yield* Queue.take(world.prompts);
      expect(prompt.text).toContain('"Build"');
      expect(prompt.text).toContain(REPEAT);
      const [message, ...others] = yield* wakeMessages;
      expect(others).toEqual([]);
      expect(message?.text.startsWith(REPEAT)).toBe(true);
      expect(prompt.text).toContain(message?.text);
      yield* prompt.end();
      yield* world.awaitTurnEnd();
      expect(yield* Queue.size(world.prompts)).toBe(0);
    });

    it.effect.each([
      ["a message", undefined],
      ["Run", undefined],
      ["a message", "recorded"],
      ["Run", "recorded"],
      ["a message", "thrown"],
      ["Run", "thrown"],
    ] as const)(
      "reaches it with a warning after %s, though the send is first refused: %s",
      ([by, kind]) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          let refusals = 0;
          yield* world.server(
            Effect.gen(function* () {
              const awakes = yield* AwakesService.AwakesService;
              const id = yield* untilHeld(world);
              refusals = kind === undefined ? 0 : 1;
              if (by === "Run") yield* awakes.run(id);
              else {
                yield* TestClock.adjust("1 second");
                yield* say("Anything new?");
                const mine = yield* Queue.take(world.prompts);
                expect(isWake(mine)).toBe(false);
                if (kind !== undefined) yield* world.awaitWait("refused");
                yield* mine.end();
              }
              if (kind !== undefined) {
                if (by === "Run") yield* world.awaitWait("refused");
                expect(yield* awakes.get(id)).toMatchObject({ deliveries: 0 });
                yield* TestClock.adjust("5 seconds");
              }
              yield* expectWarnedWake(world);
              expect(yield* awakes.get(id)).toMatchObject({ deliveries: 1 });
            }),
            {
              dispatch: (real) => (command) => {
                const isResend =
                  refusals > 0 &&
                  command.type === "message.dispatch" &&
                  command.messageId.startsWith("message:awakes:");
                if (!isResend || kind === undefined) return real(command);
                refusals -= 1;
                return refuse(command, kind, real);
              },
            },
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("reaches it once when the server stops right before the resend", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const reached = yield* Deferred.make<void>();
        let stops = false;
        yield* world.server(
          Effect.gen(function* () {
            const id = yield* untilHeld(world);
            stops = true;
            yield* (yield* AwakesService.AwakesService).run(id);
            yield* Deferred.await(reached);
          }),
          {
            dispatch: (real) => (command) =>
              stops && command.type === "message.dispatch"
                ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
                : real(command),
          },
        );
        yield* world.server(expectWarnedWake(world));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect.each(["before", "after"] as const)(
      "is not lost when the send is refused once and the server then stops just %s its prompt",
      (when) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          let refusals = 0;
          const id = yield* world.server(
            Effect.gen(function* () {
              const held = yield* untilHeld(world);
              refusals = 1;
              world.provider.mode = when === "before" ? "hang" : "silent";
              yield* Queue.takeAll(world.starts);
              yield* (yield* AwakesService.AwakesService).run(held);
              yield* world.awaitWait("refused");
              yield* TestClock.adjust("5 seconds");
              yield* Queue.take(world.starts);
              if (when === "after") yield* Queue.take(world.prompts);
              return held;
            }),
            {
              dispatch: (real) => (command) => {
                if (refusals === 0 || command.type !== "message.dispatch") return real(command);
                refusals -= 1;
                return refuse(command, "recorded", real);
              },
            },
          );
          world.provider.mode = "take";
          yield* world.server(
            Effect.gen(function* () {
              if (when === "after") {
                yield* world.awaitWait("person");
                yield* (yield* AwakesService.AwakesService).run(id);
              }
              yield* expectWarnedWake(world);
            }),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect.each([
      ["silent", undefined],
      ["silent", "recorded"],
      ["silent", "thrown"],
      ["unsent", undefined],
      ["unsent", "recorded"],
      ["unsent", "thrown"],
    ] as const)(
      "is not taken for another message that restarts its turn (prompt: %s, resend first refused: %s)",
      ([mode, kind]) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          world.provider.mode = mode;
          world.provider.endsOnInterrupt = true;
          world.passing.add("test -f ready");
          let refusals = 0;
          yield* world.server(
            Effect.gen(function* () {
              yield* seed(world.folder);
              const { id } = yield* arm(until());
              yield* Queue.take(world.prompts);
              const [run] = yield* wakeRuns;
              if (run === undefined) return yield* Effect.die("the wake has no run");
              const threads = yield* ThreadManagementService.ThreadManagementService;
              // Until the provider's turn reads as running, a restart is refused.
              yield* threads
                .streamStoredEventsFrom({
                  threadId,
                  afterSequence: 0,
                  eventType: "provider-turn.updated",
                })
                .pipe(Stream.runHead);
              yield* TestClock.adjust("1 second");
              yield* threads.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("restart"),
                threadId,
                messageId: MessageId.make("restart"),
                text: "Do this instead",
                attachments: [],
                dispatchMode: { type: "restart_active", targetRunId: run.id },
                createdBy: "user",
                creationSource: "web",
              });
              const instead = yield* Queue.take(world.prompts);
              expect(isWake(instead)).toBe(false);
              const awakes = yield* AwakesService.AwakesService;
              expect(yield* awakes.get(id)).toMatchObject({ deliveries: 0 });
              yield* TestClock.adjust("1 second");
              refusals = kind === undefined ? 0 : 1;
              yield* instead.end();
              if (mode === "silent") {
                yield* world.awaitWait("person");
                world.provider.mode = "take";
                yield* awakes.run(id);
              } else world.provider.mode = "take";
              if (kind !== undefined) {
                yield* world.awaitWait("refused");
                expect(yield* awakes.get(id)).toMatchObject({ deliveries: 0 });
                yield* TestClock.adjust("5 seconds");
              }
              if (mode === "silent") return yield* expectWarnedWake(world);
              const wake = yield* Queue.take(world.prompts);
              expect(isWake(wake)).toBe(true);
              expect(wake.text).not.toContain(REPEAT);
              yield* wake.end();
              yield* world.awaitTurnEnd();
              expect(yield* Queue.size(world.prompts)).toBe(0);
            }),
            {
              dispatch: (real) => (command) => {
                const isResend =
                  refusals > 0 &&
                  command.type === "message.dispatch" &&
                  command.messageId.startsWith("message:awakes:");
                if (!isResend || kind === undefined) return real(command);
                refusals -= 1;
                return refuse(command, kind, real);
              },
            },
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("still waits when a power cut loses only its later run", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const id = yield* world.server(untilHeld(world));
        yield* world.backUpThreads;
        yield* world.server(
          Effect.gen(function* () {
            yield* (yield* AwakesService.AwakesService).run(id);
            yield* expectWarnedWake(world);
          }),
        );
        yield* world.loseLastSaves;
        yield* TestClock.adjust("2 minutes");
        yield* world.server(
          Effect.gen(function* () {
            yield* world.awaitWait("person");
            const awakes = yield* AwakesService.AwakesService;
            expect(yield* awakes.get(id)).toMatchObject({ deliveries: 0 });
            yield* awakes.run(id);
            yield* expectWarnedWake(world);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("is not taken for a lost run whose place its new run got", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder);
            yield* arm(until());
            yield* Queue.take(world.ran);
          }),
        );
        yield* world.backUpThreads;
        world.passing.add("test -f ready");
        yield* TestClock.adjust("2 minutes");
        yield* world.server(
          Effect.gen(function* () {
            yield* (yield* Queue.take(world.prompts)).end();
            yield* world.awaitTurnEnd();
          }),
        );
        yield* world.loseLastSaves;
        yield* Queue.takeAll(world.opens);
        // The new run gets the lost one's ids, and the server stops before it notes anything.
        world.provider.neverOpens = true;
        yield* world.server(
          TestClock.adjust("2 minutes").pipe(Effect.andThen(Queue.take(world.opens))),
        );
        world.provider.neverOpens = false;
        yield* world.server(expectWarnedWake(world));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect.each([
      ["Codex never answers", new Unanswered(), "person"],
      [
        "Codex refuses",
        CodexErrors.CodexAppServerRequestError.fromProtocolError(
          { code: -32000, message: "No." },
          "turn/start",
          "1",
        ),
        "failed",
      ],
    ] as const)("waits for %s only if the prompt may have landed", ([, cause, wait]) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.provider.failsWith = cause;
        world.passing.add("test -f ready");
        yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder);
            const { id } = yield* arm(until());
            yield* world.awaitWait(wait);
            delete world.provider.failsWith;
            // A longer jump would also run out the deadlines of the start it sets off.
            yield* TestClock.adjust(wait === "failed" ? "5 seconds" : "10 minutes");
            const awakes = yield* AwakesService.AwakesService;
            if (wait === "failed") {
              const prompt = yield* Queue.take(world.prompts);
              expect(prompt.text).not.toContain(REPEAT);
              return;
            }
            expect(yield* Queue.size(world.prompts)).toBe(0);
            yield* awakes.run(id);
            yield* expectWarnedWake(world);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  describe("failures", () => {
    it.effect.each(["recorded", "thrown"] as const)(
      "sends one wake after a %s refusal, under the same message id",
      (kind) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          world.passing.add("test -f ready");
          const sent: Array<{ readonly commandId: string; readonly messageId: string }> = [];
          yield* world.server(
            Effect.gen(function* () {
              yield* seed(world.folder);
              yield* arm(until());
              yield* world.awaitWait("refused");
              yield* TestClock.adjust("5 seconds");
              yield* (yield* Queue.take(world.prompts)).end();
              yield* world.awaitTurnEnd();
              expect(yield* wakeMessages).toHaveLength(1);
              expect(new Set(sent.map(({ messageId }) => messageId)).size).toBe(1);
              // Only a refusal on record makes the old command id useless.
              expect(new Set(sent.map(({ commandId }) => commandId)).size).toBe(
                kind === "recorded" ? 2 : 1,
              );
            }),
            {
              dispatch: (real) => (command) => {
                if (command.type !== "message.dispatch") return real(command);
                sent.push(command);
                if (sent.length > 1) return real(command);
                return kind === "recorded"
                  ? // Steering a run that does not exist is refused, and the refusal is recorded.
                    real({
                      ...command,
                      dispatchMode: {
                        type: "steer_active",
                        targetRunId: RunId.make("run:missing"),
                      },
                    })
                  : new OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause: "The thread was busy.",
                    });
              },
            },
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect(
      "keeps trying a wake the provider fails before taking it, for as long as it takes",
      () =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          world.passing.add("test -f ready");
          world.provider.mode = "provider_error";
          yield* world.server(
            Effect.gen(function* () {
              const awakes = yield* AwakesService.AwakesService;
              yield* seed(world.folder);
              const { id } = yield* arm(until());
              yield* world.awaitWait("failed", 1);
              yield* TestClock.adjust("5 seconds");
              yield* world.awaitWait("failed", 2);
              yield* TestClock.adjust("30 seconds");
              yield* world.awaitWait("failed", 3);
              yield* TestClock.adjust("5 minutes");
              yield* world.awaitWait("failed", 4);
              expect(yield* awakes.get(id)).toMatchObject({ status: "satisfied", deliveries: 0 });
              expect((yield* awakes.get(id)).failureMessage).toContain("tries again");
              yield* TestClock.adjust("59 minutes");
              expect(yield* Queue.size(world.starts)).toBe(4);
              world.provider.mode = "take";
              yield* TestClock.adjust("1 minute");
              yield* (yield* Queue.take(world.prompts)).end();
              yield* world.awaitTurnEnd();
              expect(yield* awakes.get(id)).toMatchObject({ deliveries: 1, failureMessage: null });
              expect(yield* wakeMessages).toHaveLength(1);
            }),
          );
          expect(yield* Queue.size(world.prompts)).toBe(0);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect.each(["usage_limit", "validation_error"] as const)(
      "keeps a wake whose turn started but dropped its prompt on a %s",
      (failureClass) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          world.passing.add("test -f ready");
          yield* world.server(
            Effect.gen(function* () {
              const awakes = yield* AwakesService.AwakesService;
              yield* seed(world.folder);
              const { id } = yield* arm(until());
              const resetAt = DateTime.formatIso(DateTime.makeUnsafe(START + 180 * MINUTE));
              yield* (yield* Queue.take(world.prompts)).drop(failure(failureClass, resetAt));
              if (failureClass === "usage_limit") {
                yield* world.awaitWait("usage_limit");
                yield* TestClock.adjust("179 minutes");
              } else {
                // It would fail the same way each time, so it waits for someone to look.
                const waiting = Option.getOrThrow(yield* world.awaitWait("person"));
                expect(waiting.facts.pending[0]?.wait?.cause).toBe("error");
                yield* TestClock.adjust("1 day");
              }
              expect(yield* Queue.size(world.prompts)).toBe(0);
              expect(yield* awakes.get(id)).toMatchObject({ deliveries: 0 });
              yield* TestClock.adjust("2 minutes");
              if (failureClass === "validation_error") {
                yield* say("fixed it");
                yield* (yield* Queue.take(world.prompts)).end();
              }
              expect((yield* Queue.take(world.prompts)).text).toContain('"Build"');
              expect(yield* wakeMessages).toHaveLength(1);
            }),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect.each(["before", "after"] as const)(
      "sends a held wake when due and unchanged, with an agent's mail queued %s it",
      (order) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          world.passing.add("test -f ready");
          yield* world.server(
            Effect.gen(function* () {
              yield* seed(world.folder);
              yield* say("busy", "agent");
              const busy = yield* Queue.take(world.prompts);
              if (order === "before") {
                yield* say("agent mail", "agent");
                // The queue orders the two by the time they were asked for.
                yield* TestClock.adjust("1 second");
              }
              yield* arm(until());
              yield* world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === true);
              if (order === "after") yield* say("agent mail", "agent");
              const [raised] = yield* wakeMessages;
              yield* busy.end(failure("provider_error"));
              yield* world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === false);
              yield* TestClock.adjust("4 minutes");
              expect(yield* Queue.size(world.prompts)).toBe(0);
              expect(yield* wakeRuns).toMatchObject([
                { status: "cancelled", queueHoldReason: "provider_failure" },
              ]);

              yield* TestClock.adjust("1 minute");
              const wake = yield* Queue.take(world.prompts);
              expect(wake.text).toContain('"Build"');
              expect(yield* wakeMessages).toMatchObject([{ text: raised?.text }]);
              yield* wake.end();
              expect((yield* Queue.take(world.prompts)).text).toContain("agent mail");
            }),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("delivers a dropped wake once after the agent's mail behind it failed too", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.passing.add("test -f ready");
        yield* world.server(
          Effect.gen(function* () {
            const awakes = yield* AwakesService.AwakesService;
            yield* seed(world.folder);
            const { id } = yield* arm(until());
            const wake = yield* Queue.take(world.prompts);
            yield* say("agent mail", "agent");
            yield* wake.drop(failure("provider_error"));
            const mail = yield* Queue.take(world.prompts);
            expect(mail.text).toContain("agent mail");
            expect(yield* awakes.get(id)).toMatchObject({ deliveries: 0 });
            yield* mail.drop(failure("provider_error"));
            yield* awaitHeld("say:agent mail");
            yield* world.awaitWait("failed", 1);
            expect(yield* awakes.get(id)).toMatchObject({ deliveries: 0 });

            // The provider is back, and a watch leaves a minute between two turns.
            yield* TestClock.adjust("1 minute");
            const again = yield* Queue.take(world.prompts);
            expect(again.text).toContain('"Build"');
            yield* again.end();
            yield* world.awaitTurnEnd();
            const mailAgain = yield* Queue.take(world.prompts);
            expect(mailAgain.text).toBe("agent mail");
            yield* mailAgain.end();
            yield* TestClock.adjust("2 hours");
            expect(yield* Queue.size(world.prompts)).toBe(0);
            expect(yield* awakes.get(id)).toMatchObject({ deliveries: 1 });
            expect(yield* wakeMessages).toHaveLength(1);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("takes its own wake from a queue a provider failure held, not the user's", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.passing.add("test -f ready");
        yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder);
            yield* say("busy");
            const busy = yield* Queue.take(world.prompts);
            yield* say("user follow-up");
            yield* arm(until());
            yield* world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === true);
            yield* busy.end(failure("provider_error"));
            yield* world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === false);
            expect(yield* wakeRuns).toMatchObject([
              { status: "cancelled", queueHoldReason: "provider_failure" },
            ]);
            yield* TestClock.adjust("5 minutes");
            expect((yield* Queue.take(world.prompts)).text).toContain('"Build"');
            const { runs } = yield* threadRuns;
            expect(runs.find((run) => run.userMessageId === "say:user follow-up")).toMatchObject({
              status: "queued",
              queueHeld: true,
            });
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  describe("Stop", () => {
    it.effect.each(["queued", "already held by a provider failure"] as const)(
      "keeps every wake of the thread until a person acts, with the first one %s",
      (state) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          yield* world.server(
            Effect.gen(function* () {
              yield* seed(world.folder);
              yield* say("busy");
              const busy = yield* Queue.take(world.prompts);
              world.passing.add("first");
              yield* arm(until("First", "first"));
              yield* world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === true);
              world.passing.add("second");
              yield* arm(until("Second", "second"));
              yield* world.awaitSaved(
                ({ label, facts }) => label === "Second" && facts.pending.length === 1,
              );
              if (state !== "queued") {
                yield* busy.end(failure("provider_error"));
                yield* world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === false);
              }
              yield* stop;
              yield* world.awaitSaved(({ facts: { pending } }) => {
                return pending[0]?.accepted === false && pending[0].wait?.reason === "stop";
              });
              expect(yield* wakeRuns).toMatchObject([{ status: "cancelled" }]);
              if (state === "queued") {
                yield* busy.end();
                yield* awaitRunEnd("say:busy");
              }

              // Another agent's turn completing releases other holds, but never a Stop.
              yield* say("from another agent", "agent");
              const other = yield* Queue.take(world.prompts);
              expect(other.text).toContain("from another agent");
              yield* other.end();
              yield* awaitRunEnd("say:from another agent");
              yield* TestClock.adjust("5 minutes");
              yield* TestClock.adjust("2 hours");
              expect(yield* Queue.size(world.prompts)).toBe(0);
              expect(yield* wakeRuns).toHaveLength(1);

              yield* say("carry on");
              const texts: Array<string> = [];
              const next = Effect.gen(function* () {
                const prompt = yield* Queue.take(world.prompts);
                texts.push(prompt.text);
                yield* prompt.end();
              });
              yield* next;
              yield* next;
              yield* world.awaitTurnEnd();
              yield* TestClock.adjust("1 minute");
              yield* next;
              expect(texts.filter((text) => text.includes('"First"'))).toHaveLength(1);
              expect(texts.at(-1)).toContain('"Second"');
            }),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  describe("Stop on a wake that is not in the queue", () => {
    const resumedBy = {
      "a message": say("carry on"),
      "resuming the queue": Effect.flatMap(
        ThreadManagementService.ThreadManagementService,
        (threads) =>
          threads.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("resume"),
            threadId,
          }),
      ),
    };
    it.effect.each(["a message", "resuming the queue"] as const)(
      "keeps back a wake its watch had not sent yet, until %s",
      (action) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          world.passing.add("a").add("b");
          yield* world.server(
            Effect.gen(function* () {
              const awakes = yield* AwakesService.AwakesService;
              yield* seed(world.folder);
              yield* arm(until("A", "a"));
              const first = yield* Queue.take(world.prompts);
              yield* arm(until("B", "b"));
              yield* world.awaitSaved(
                ({ label, facts }) => label === "B" && facts.pending.length > 0,
              );
              yield* first.end();
              yield* world.awaitTurnEnd();
              yield* stop;
              yield* world.awaitWait("stop");
              const waiting = (yield* awakes.list({ threadId })).watches;
              expect(waiting).toMatchObject([{ label: "B", status: "satisfied" }]);
              expect(waiting[0]?.failureMessage).toContain("a person stopped this thread");
              yield* TestClock.adjust("2 hours");
              yield* TestClock.adjust("2 hours");
              expect(yield* Queue.size(world.prompts)).toBe(0);
              expect(yield* wakeRuns).toHaveLength(1);

              yield* resumedBy[action];
              if (action === "a message") yield* (yield* Queue.take(world.prompts)).end();
              yield* TestClock.adjust("2 minutes");
              expect((yield* Queue.take(world.prompts)).text).toContain('"B"');
            }),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("keeps back a wake stopped on its way to the provider, then sends it once", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.passing.add("test -f ready");
        world.provider.mode = "hang";
        yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder);
            yield* arm(until());
            yield* Effect.all(
              [
                Queue.take(world.starts),
                world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === true),
              ],
              { concurrency: "unbounded" },
            );
            yield* stop;
            world.provider.mode = "take";
            yield* world.awaitWait("stop");
            yield* TestClock.adjust("2 hours");
            yield* TestClock.adjust("2 hours");
            expect(yield* Queue.size(world.prompts)).toBe(0);
            yield* say("carry on");
            yield* (yield* Queue.take(world.prompts)).end();
            expect((yield* Queue.take(world.prompts)).text).toContain('"Build"');
          }),
        );
        expect(yield* Queue.size(world.prompts)).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  describe("Stop with nothing waiting", () => {
    const actions = {
      "sending a message": () => say("carry on"),
      "resuming the queue": () =>
        Effect.flatMap(ThreadManagementService.ThreadManagementService, (threads) =>
          threads.dispatch({
            type: "queue.resume",
            commandId: CommandId.make("resume"),
            threadId,
          }),
        ),
      "running the wake": (watchId: string) =>
        Effect.flatMap(AwakesService.AwakesService, (awakes) => awakes.run(watchId)),
    };
    it.effect.each(["sending a message", "resuming the queue", "running the wake"] as const)(
      "holds a wake raised later, in sight, until a person acts by %s",
      (action) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          yield* world.server(
            Effect.gen(function* () {
              const awakes = yield* AwakesService.AwakesService;
              yield* seed(world.folder);
              yield* say("hello");
              yield* (yield* Queue.take(world.prompts)).end();
              yield* awaitRunEnd("say:hello");
              const first = yield* arm(until("First", "first"));
              const second = yield* arm(until("Second", "second"));
              yield* Queue.take(world.ran);
              yield* Queue.take(world.ran);
              yield* stop;
              expect((yield* awakes.list({ threadId })).watches).toMatchObject([
                { status: "active", waitingWake: null },
                { status: "active", waitingWake: null },
              ]);

              yield* TestClock.adjust("5 minutes");
              world.passing.add("first");
              yield* TestClock.adjust("2 minutes");
              yield* world.awaitWait("stop");
              world.passing.add("second");
              yield* TestClock.adjust("2 minutes");
              yield* world.awaitSaved(({ label, status }) => {
                return label === "Second" && status === "satisfied";
              });
              const held = {
                status: "satisfied",
                deliveries: 0,
                waitingWake: { reason: "stop", retryAt: null },
                failureMessage: expect.stringContaining("a person stopped this thread"),
              };
              const isHeld = Effect.gen(function* () {
                expect(yield* Queue.size(world.prompts)).toBe(0);
                expect(yield* wakeRuns).toHaveLength(0);
                expect((yield* awakes.list({ threadId })).watches).toMatchObject([held, held]);
              });
              yield* isHeld;
              yield* say("from another agent", "agent");
              yield* (yield* Queue.take(world.prompts)).end();
              yield* awaitRunEnd("say:from another agent");
              yield* TestClock.adjust("2 hours");
              yield* isHeld;

              // Running one goes before an older one, which the same act lets through.
              const [next, last] =
                action === "running the wake" ? [second, first] : [first, second];
              yield* actions[action](next.id);
              if (action === "sending a message") {
                yield* (yield* Queue.take(world.prompts)).end();
              }
              const prompt = yield* Queue.take(world.prompts);
              expect(prompt.text).toContain(`"${next.label}"`);
              yield* world.awaitSaved(({ facts }) => facts.deliveries === 1);
              expect((yield* awakes.list({ threadId })).watches).toMatchObject([
                { id: last.id, waitingWake: null },
              ]);
              yield* prompt.end();
              yield* world.awaitTurnEnd();
              yield* TestClock.adjust("1 minute");
              expect((yield* Queue.take(world.prompts)).text).toContain(`"${last.label}"`);
              expect(yield* awakes.run(next.id).pipe(Effect.flip)).toMatchObject({
                _tag: "AwakesWakeNotWaitingError",
              });
            }),
          );
          expect(yield* Queue.size(world.prompts)).toBe(0);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("lets wakes through once a person steers the turn another agent started", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.server(
          Effect.gen(function* () {
            const threads = yield* ThreadManagementService.ThreadManagementService;
            yield* seed(world.folder);
            yield* stop;
            yield* say("from another agent", "agent");
            const turn = yield* Queue.take(world.prompts);
            world.passing.add("test -f ready");
            yield* arm(until());
            yield* world.awaitWait("stop");
            // Until the provider's turn reads as running, a steer is queued instead.
            yield* threads
              .streamStoredEventsFrom({
                threadId,
                afterSequence: 0,
                eventType: "provider-turn.updated",
              })
              .pipe(Stream.runHead);
            const [run] = (yield* threadRuns).runs;
            yield* threads.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("steer"),
              threadId,
              messageId: MessageId.make("steer"),
              text: "also check the logs",
              attachments: [],
              dispatchMode: {
                type: "steer_active",
                targetRunId: run?.id ?? RunId.make("run:missing"),
              },
              createdBy: "user",
              creationSource: "web",
            });
            yield* world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === true);
            yield* turn.end();
            expect((yield* Queue.take(world.prompts)).text).toContain('"Build"');
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("runs or drops one wake without touching the user's own held messages", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.server(
          Effect.gen(function* () {
            const awakes = yield* AwakesService.AwakesService;
            yield* seed(world.folder);
            yield* say("busy");
            yield* Queue.take(world.prompts);
            yield* say("not yet");
            const { id } = yield* arm({
              action: "repeat",
              label: "Sweep",
              intervalSeconds: 600,
              timeoutSeconds: 36_000,
              instruction: "Sweep the queue.",
              immediate: true,
            });
            yield* world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === true);
            yield* stop;
            yield* world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === false);
            expect(yield* awakes.cancel(id, { wakeOnly: true })).toMatchObject({
              status: "active",
              waitingWake: null,
            });
            expect(yield* wakeRuns).toMatchObject([{ status: "cancelled" }]);
            expect(yield* awakes.cancel(id, { wakeOnly: true }).pipe(Effect.flip)).toMatchObject({
              _tag: "AwakesWakeNotWaitingError",
            });

            yield* TestClock.adjust("20 minutes");
            yield* world.awaitWait("stop");
            expect(yield* awakes.get(id)).toMatchObject({
              status: "active",
              waitingWake: { reason: "stop" },
            });
            // An agent's turn is running, so the wake joins the queue the user's message is held in.
            yield* say("from another agent", "agent");
            const other = yield* Queue.take(world.prompts);
            expect(yield* awakes.run(id)).toMatchObject({ waitingWake: null });
            yield* world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === true);
            yield* other.end();
            const wake = yield* Queue.take(world.prompts);
            expect(wake.text).toContain("Sweep the queue.");
            yield* wake.end();
            yield* world.awaitTurnEnd();
            const { runs } = yield* threadRuns;
            expect(runs.find((run) => run.userMessageId === "say:not yet")).toMatchObject({
              status: "queued",
              queueHeld: true,
              queueHoldReason: "stop",
            });
          }),
        );
        expect(yield* Queue.size(world.prompts)).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  it.effect("runs a wake right after a turn that began just as it was sent", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { doubted, other } = yield* world.server(
        Effect.gen(function* () {
          yield* seed(world.folder);
          return {
            doubted: yield* arm(until("Doubted", "a")),
            other: yield* arm(until("Other", "b")),
          };
        }),
      );
      yield* world.rewriteWatch(doubted.id, setAside("unconfirmed"));
      world.passing.add("b");
      // Another agent's turn begins once the thread was seen idle, and before the wake gets there.
      let collided = false;
      const collide =
        (real: Threads["dispatch"]): Threads["dispatch"] =>
        (command) => {
          if (command.type !== "message.dispatch" || collided) return real(command);
          collided = true;
          return real({
            type: "message.dispatch",
            commandId: CommandId.make("say:busy"),
            threadId,
            messageId: MessageId.make("say:busy"),
            text: "busy",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          }).pipe(Effect.andThen(real(command)));
        };
      yield* world.server(
        Effect.gen(function* () {
          const awakes = yield* AwakesService.AwakesService;
          yield* world.awaitSaved(({ id, facts }) => id === other.id && facts.pending.length === 1);
          yield* awakes.run(other.id);
          const busy = yield* Queue.take(world.prompts);
          expect(busy.text).toBe("busy");
          const refused = yield* world.awaitSaved(({ facts }) => facts.pending[0]?.attempt === 1);
          const [wake] = Option.getOrThrow(refused).facts.pending;
          expect([wake?.runNow, wake?.failures, wake?.wait]).toEqual([true, undefined, undefined]);
          yield* busy.end();
          yield* awaitRunEnd("say:busy");
          // Neither the delay of a refusal nor the minute between wakes, which a person's Run skips.
          yield* TestClock.adjust("6 seconds");
          expect((yield* Queue.take(world.prompts)).text).toContain('"Other"');
        }),
        { dispatch: collide },
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  describe("the phone alert for an agent's Stop", () => {
    const agent = ThreadId.make("thread:other-agent");
    const send = (command: Parameters<Threads["dispatch"]>[0]) =>
      Effect.flatMap(ThreadManagementService.ThreadManagementService, (threads) =>
        threads.dispatch(command),
      );
    /** A wake that began to wait for the Stop now. The other watch never matches. */
    const stopped = Effect.fnUntraced(function* (world: Effect.Success<typeof makeWorld>) {
      yield* seed(world.folder);
      const other = yield* arm(until("Other", "never"));
      yield* send({
        type: "thread.stop",
        commandId: CommandId.make("agent-stop"),
        threadId,
        stoppedBy: { threadId: agent },
      });
      world.passing.add("test -f ready");
      yield* arm(until());
      yield* world.awaitWait("stop");
      return other;
    });

    it.effect("comes a minute after the wake began to wait, across a restart, and once", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.server(
          Effect.gen(function* () {
            yield* stopped(world);
            yield* TestClock.adjust("40 seconds");
            expect(yield* Queue.size(world.alerted)).toBe(0);
          }),
        );
        yield* world.server(
          Effect.gen(function* () {
            yield* TestClock.adjust("19 seconds");
            expect(yield* Queue.size(world.alerted)).toBe(0);
            yield* TestClock.adjust("1 second");
            expect(yield* Queue.take(world.alerted)).toBe(START + MINUTE);
            yield* TestClock.adjust("1 hour");
          }),
        );
        yield* world.server(TestClock.adjust("1 hour"));
        expect(yield* Queue.size(world.alerted)).toBe(0);
        expect(yield* world.alerts).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("never comes when the agent writes again within the minute", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.server(
          Effect.gen(function* () {
            yield* stopped(world);
            yield* TestClock.adjust("50 seconds");
            yield* send({
              type: "message.dispatch",
              commandId: CommandId.make("agent-says"),
              threadId,
              messageId: MessageId.make("agent-says"),
              text: "Do this instead",
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
              senderThreadId: agent,
            });
            yield* (yield* Queue.take(world.prompts)).end();
            yield* TestClock.adjust("2 minutes");
            expect((yield* Queue.take(world.prompts)).text).toContain('"Build"');
            yield* TestClock.adjust("1 hour");
          }),
        );
        expect(yield* Queue.size(world.alerted)).toBe(0);
        expect(yield* world.alerts).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("waits until a move ends, during which nobody could run the wake", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.server(
          Effect.gen(function* () {
            const other = yield* stopped(world);
            yield* moveThread(null, "pending");
            yield* moveThread("pending", "departing");
            yield* world.awaitSaved(({ facts }) => facts.movingTo !== undefined);
            // It keeps no trace of a move that it did not see the end of.
            yield* (yield* AwakesService.AwakesService).cancel(other.id);
            yield* TestClock.adjust("1 hour");
            expect(yield* Queue.size(world.alerted)).toBe(0);
            yield* moveThread("departing", "failed");
            yield* Queue.take(world.alerted);
            yield* TestClock.adjust("1 hour");
            expect(yield* Queue.size(world.alerted)).toBe(0);
            expect(yield* world.alerts).toHaveLength(1);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect(
      "comes at once when another wake needs a person for its own sake, and stays one",
      () =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          const other = yield* world.server(
            Effect.gen(function* () {
              const watch = yield* stopped(world);
              yield* TestClock.adjust("20 seconds");
              expect(yield* Queue.size(world.alerted)).toBe(0);
              return watch;
            }),
          );
          yield* world.rewriteWatch(other.id, setAside("error"));
          yield* world.server(
            Effect.gen(function* () {
              expect(yield* Queue.take(world.alerted)).toBe(START + 20_000);
              // The other still waits, so this alert stands, though its own minute is not over.
              yield* (yield* AwakesService.AwakesService).cancel(other.id, {
                wakeOnly: true,
                byPerson: true,
              });
              yield* TestClock.adjust("1 hour");
            }),
          );
          expect(yield* Queue.size(world.alerted)).toBe(0);
          expect(yield* world.alerts).toEqual([
            expect.objectContaining({ threadId, since: START + 20_000 }),
          ]);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  describe("test 28: a thread that sets aside two wakes for the same cause", () => {
    const armed = (...labels: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const ids = new Map<string, string>();
        for (const label of labels) ids.set(label, (yield* arm(until(label, label))).id);
        return (label: string) => ids.get(label) ?? "missing";
      });

    it.effect.each(["runs one", "drops one", "writes to the thread"] as const)(
      "holds the others untried, in sight, until a person %s",
      (act) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          const idOf = yield* world.server(
            seed(world.folder).pipe(Effect.andThen(armed("One", "Two", "Three"))),
          );
          for (const label of ["One", "Two"]) {
            yield* world.rewriteWatch(idOf(label), setAside("error"));
          }
          world.passing.add("Three");
          yield* world.server(
            Effect.gen(function* () {
              const awakes = yield* AwakesService.AwakesService;
              yield* world.awaitSaved(
                ({ facts }) => facts.pending[0]?.wait?.cause === "broken_thread",
              );
              yield* TestClock.adjust("3 hours");
              yield* say("from another agent", "agent");
              yield* (yield* Queue.take(world.prompts)).end();
              yield* awaitRunEnd("say:from another agent");
              yield* TestClock.adjust("3 hours");
              expect(yield* Queue.size(world.prompts)).toBe(0);
              const waitingWake = { reason: "person", retryAt: null, holdsOthers: true };
              expect(
                (yield* awakes.list({ threadId })).watches.toSorted((left, right) =>
                  left.label.localeCompare(right.label),
                ),
              ).toMatchObject([
                { label: "One", waitingWake },
                {
                  label: "Three",
                  waitingWake,
                  failureMessage: expect.stringContaining("waiting behind a broken thread"),
                },
                { label: "Two", waitingWake },
              ]);

              if (act === "runs one") yield* awakes.run(idOf("One"));
              else if (act === "drops one") {
                yield* awakes.cancel(idOf("One"), { wakeOnly: true, byPerson: true });
              } else yield* say("carry on");
              const expected = {
                "runs one": ['"One"', '"Three"'],
                "drops one": ['"Three"'],
                "writes to the thread": ["carry on", '"One"', '"Two"', '"Three"'],
              }[act];
              for (const text of expected) {
                yield* TestClock.adjust("70 seconds");
                const prompt = yield* Queue.take(world.prompts);
                expect(prompt.text).toContain(text);
                yield* prompt.end();
                if (text.startsWith('"')) {
                  yield* world.awaitSaved(({ facts }) => facts.lastTurnEndedAt !== null);
                }
              }
              const left = (yield* awakes.list({ threadId })).watches;
              expect(left.map(({ label }) => label)).toEqual(
                act === "writes to the thread" ? [] : ["Two"],
              );
              if (act !== "writes to the thread") {
                expect(left).toMatchObject([
                  { waitingWake: { reason: "person", holdsOthers: false } },
                ]);
              }
            }),
          );
          expect(yield* Queue.size(world.prompts)).toBe(0);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("counts again from none once a wake arrives, and counts each cause by itself", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const arrives = Effect.fnUntraced(function* (label: string) {
          world.passing.add(label);
          yield* TestClock.adjust("2 minutes");
          const prompt = yield* Queue.take(world.prompts);
          expect(prompt.text).toContain(`"${label}"`);
          yield* prompt.end();
          yield* world.awaitTurnEnd();
        });
        const idOf = yield* world.server(
          seed(world.folder).pipe(
            Effect.andThen(armed("One", "Two", "Three", "Four", "Five", "Six")),
          ),
        );
        yield* world.rewriteWatch(idOf("One"), setAside("error"));
        // Not two of a kind, so the thread still tries others.
        yield* world.rewriteWatch(idOf("Two"), setAside("unconfirmed"));
        yield* world.server(arrives("Three"));
        // With the one before, these would be two each.
        yield* world.rewriteWatch(idOf("Four"), setAside("error"));
        yield* world.rewriteWatch(idOf("Five"), setAside("unconfirmed"));
        yield* world.server(arrives("Six"));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  describe("a deadline that passed while the server was down", () => {
    const machine = {
      action: "machine",
      label: "Deploy",
      timeoutSeconds: 3_600,
      definition: {
        initial: "building",
        sensors: {
          built: { condition: "built", intervalSeconds: 60 },
          live: { condition: "live", intervalSeconds: 60 },
        },
        states: {
          building: { on: { built: "done" }, after: { seconds: 1_800, target: "slow" } },
          slow: { entry: [{ wake: "The build is slow." }], on: { live: "done" } },
          done: { entry: [{ wake: "Check the site." }], final: true },
        },
      },
    } satisfies AwakesArmInput;
    const repeat = {
      action: "repeat",
      label: "Sweep",
      intervalSeconds: 2_400,
      timeoutSeconds: 3_600,
      instruction: "Sweep the queue.",
    } satisfies AwakesArmInput;
    const expiring = { ...until("Build", "ready"), timeoutSeconds: 3_600 };

    it.effect.each([
      ["a check that passes by then", expiring, "passes", "satisfied", ["is satisfied"]],
      ["a check that still fails", expiring, "fails", "expired", ["last exit code was 1.\n"]],
      ["a check that times out", expiring, "hangs", "expired", ["after the deadline, timed out."]],
      ["a check that cannot run", expiring, "cannot run", "expired", ["could not run."]],
      ["a check that never starts", expiring, "never starts", "expired", ["could not run."]],
      ["a follow-up it still owed", repeat, "passes", "expired", ["so this is its last."]],
      [
        "a timer, and a check that passes by then",
        machine,
        "passes",
        "completed",
        ["The build is slow.", "Check the site."],
      ],
    ] as const)("ends with one last look: %s", ([_name, input, check, status, texts]) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { id } = yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder);
            const watch = yield* arm(input);
            if (input.action !== "repeat") yield* Queue.take(world.ran);
            return watch;
          }),
        );
        for (const command of ["ready", "live"]) {
          if (check === "passes") world.passing.add(command);
          else if (check !== "fails") world.broken.set(command, check);
        }
        yield* TestClock.adjust("10 hours");
        yield* world.server(
          Effect.gen(function* () {
            const awakes = yield* AwakesService.AwakesService;
            // What comes due before the first of them goes out joins it.
            let told = "";
            while (texts.some((text) => !told.includes(text))) {
              const prompt = yield* Queue.take(world.prompts);
              told += prompt.text;
              yield* prompt.end();
              yield* world.awaitSaved(({ facts }) => facts.lastTurnEndedAt !== null);
              yield* TestClock.adjust("70 seconds");
            }
            expect(yield* awakes.get(id)).toMatchObject({ status });
            yield* TestClock.adjust("2 hours");
          }),
        );
        expect(yield* Queue.size(world.prompts)).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  describe("a deadline of a watch whose thread may not have commands run", () => {
    const expiring = { ...until("Build", "ready"), timeoutSeconds: 3_600 };

    it.effect.each([
      { name: "paused before the server went down", mode: "plan", known: true },
      { name: "lost its access just before that", mode: "approval-required", known: false },
    ] as const)(
      "runs out without a last check, which would have passed: $name",
      ({ mode, known }) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          const { id } = yield* world.server(
            Effect.gen(function* () {
              yield* seed(world.folder);
              const watch = yield* arm(expiring);
              yield* Queue.take(world.ran);
              yield* world.awaitSaved(({ facts }) => facts.checks === 1);
              yield* setMode(mode);
              if (known) {
                yield* TestClock.adjust("2 minutes");
                yield* world.awaitPause;
              }
              return watch;
            }),
          );
          world.passing.add("ready");
          yield* TestClock.adjust("10 hours");
          yield* world.server(
            Effect.gen(function* () {
              const awakes = yield* AwakesService.AwakesService;
              const { text } = yield* Queue.take(world.prompts);
              expect(text).toContain('Watch "Build" expired after 1 check without finishing.');
              expect(text).toContain("It was paused since");
              expect(text).toContain(
                mode === "plan" ? "is in plan mode" : "no longer has full access",
              );
              expect(text).not.toContain("last check, after the deadline");
              expect(yield* awakes.get(id)).toMatchObject({ status: "expired" });
              yield* TestClock.adjust("1 hour");
            }),
          );
          expect(yield* Queue.size(world.ran)).toBe(0);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("still gets its last check when the thread may have it again by then", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder, { interactionMode: "plan" });
            yield* arm(expiring);
            yield* world.awaitPause;
            yield* setMode("default");
          }),
        );
        world.passing.add("ready");
        yield* TestClock.adjust("10 hours");
        yield* world.server(
          Effect.gen(function* () {
            const { text } = yield* Queue.take(world.prompts);
            expect(text).toContain("is satisfied");
            expect(text).not.toContain("paused");
          }),
        );
        expect(yield* Queue.size(world.ran)).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect.each([
      { name: "was killed", command: "test -e last && kill -KILL $$; exit 1", folderGone: false },
      { name: "had no folder any more", command: "exit 1", folderGone: true },
    ] as const)("says that a real last check could not run: it $name", ({ command, folderGone }) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        world.shell.real = true;
        const folder = path.join(world.folder, "checks");
        yield* fileSystem.makeDirectory(folder);
        yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder);
            yield* arm({ ...expiring, condition: command, cwd: folder });
            yield* world.awaitSaved(({ facts }) => facts.checks === 1);
          }),
        );
        if (folderGone) yield* fileSystem.remove(folder, { recursive: true });
        else yield* fileSystem.writeFileString(path.join(folder, "last"), "");
        yield* TestClock.adjust("10 hours");
        yield* world.server(
          Effect.gen(function* () {
            const { text } = yield* Queue.take(world.prompts);
            expect(text).toContain("Its last check, after the deadline, could not run.");
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  describe("a watch that is paused twice", () => {
    it.effect(
      "tells of the move first, then of what its thread lacks, and goes on after both",
      () =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          yield* world.server(
            Effect.gen(function* () {
              const awakes = yield* AwakesService.AwakesService;
              yield* seed(world.folder);
              yield* stop;
              world.passing.add("fired");
              const fired = yield* arm(until("Fired", "fired"));
              const dropped = yield* arm(until("Dropped", "fired"));
              const waiting = yield* arm(until("Waiting", "waiting"));
              const late = yield* arm({
                ...until("Late", "waiting"),
                timeoutSeconds: 1_800,
              });
              const checked = new Set<string>();
              yield* world.awaitSaved(({ id, facts }) => {
                if (facts.checks > 0) checked.add(id);
                return checked.size === 4;
              });
              yield* Queue.takeAll(world.ran);
              yield* setMode("plan");
              world.passing.add("waiting");
              const paused = new Set<string>();
              yield* TestClock.adjust("2 minutes");
              yield* world.awaitSaved(({ id, facts }) => {
                if (facts.paused !== undefined) paused.add(id);
                return paused.size === 2;
              });

              const { pausedAt } = yield* awakes.get(waiting.id);
              expect(pausedAt).toMatch(/^2026-06-01T12:0/u);
              yield* TestClock.adjust("5 minutes");
              yield* moveThread(null, "pending");
              yield* moveThread("pending", "departing");
              const report = yield* awakes.movingOut(threadId, "Desk");
              const section = report?.sections.find((text) => text.includes('"Waiting"'));
              expect(section).toMatch(
                /It was still waiting\. It was paused since .*, because this thread is in plan mode/u,
              );
              expect(yield* awakes.get(waiting.id)).toMatchObject({
                nextDueAt: null,
                // It has run no checks since the first of the two.
                pausedAt,
                failureMessage: expect.stringMatching(
                  /^Paused while this thread moves to Desk\. If the move fails, it stays paused here, because this thread is in plan mode/u,
                ),
              });
              expect(yield* awakes.get(fired.id)).toMatchObject({
                waitingWake: { reason: "held", canRun: false },
                pausedAt: null,
                failureMessage: expect.stringContaining("it goes on here"),
              });
              expect(
                yield* awakes.cancel(dropped.id, { wakeOnly: true, byPerson: true }),
              ).toMatchObject({ waitingWake: null, failureMessage: null });
              // Its deadline passes meanwhile.
              yield* TestClock.adjust("1 hour");
              expect(yield* Queue.size(world.ran)).toBe(0);
              expect(yield* awakes.get(late.id)).toMatchObject({ status: "active" });

              yield* moveThread("departing", "failed");
              // The last of the watches to hear of it.
              yield* world.awaitSaved(
                ({ id, facts }) => id === late.id && facts.movingTo === undefined,
              );
              yield* TestClock.adjust("2 minutes");
              yield* world.awaitSaved(({ id, status }) => id === late.id && status === "expired");
              expect(yield* awakes.get(waiting.id)).toMatchObject({
                status: "active",
                pausedAt,
                failureMessage: expect.stringMatching(/^Paused: this thread is in plan mode/u),
              });
              expect(yield* awakes.get(fired.id)).toMatchObject({
                waitingWake: { reason: "stop" },
              });
              expect((yield* awakes.get(fired.id)).waitingWake).not.toHaveProperty("canRun");
              expect(yield* Queue.size(world.ran)).toBe(0);

              yield* setMode("default");
              yield* TestClock.adjust("2 minutes");
              yield* world.awaitSaved(
                ({ id, status }) => id === waiting.id && status === "satisfied",
              );
              yield* TestClock.adjust("1 hour");
              expect(yield* world.alerts).toEqual([]);
              expect(yield* Queue.size(world.alerted)).toBe(0);
              expect(yield* Queue.size(world.prompts)).toBe(0);
            }),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("says so when it runs out behind its own waiting wake, also after a restart", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder);
            yield* stop;
            yield* arm({
              action: "machine",
              label: "Release",
              timeoutSeconds: 1_800,
              definition: {
                initial: "building",
                sensors: { built: { condition: "built", intervalSeconds: 60 } },
                states: {
                  building: { entry: [{ wake: "It began." }], on: { built: "done" } },
                  done: { final: true },
                },
              },
            });
            // The next check is planned from when this one ends, which must not be after the clock moved.
            yield* world.awaitSaved(
              ({ facts }) => facts.checks > 0 && facts.pending[0]?.wait?.reason === "stop",
            );
            yield* setMode("plan");
            yield* TestClock.adjust("2 minutes");
            yield* world.awaitPause;
          }),
        );
        world.passing.add("built");
        yield* Queue.takeAll(world.ran);
        yield* world.server(
          Effect.gen(function* () {
            yield* TestClock.adjust("1 hour");
            yield* world.awaitSaved(({ status }) => status === "expired");
            yield* say("carry on");
            yield* (yield* Queue.take(world.prompts)).end();
            yield* TestClock.adjust("2 minutes");
            const { text } = yield* Queue.take(world.prompts);
            expect(text).toContain("came due 2 times");
            expect(text).toContain("It began.");
            expect(text).toContain('Watch "Release" expired');
            expect(text).toMatch(/It was paused since .*, because this thread is in plan mode/u);
          }),
        );
        expect(yield* Queue.size(world.ran)).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  it.effect("alerts once for a wake behind a broken thread, however much joins it", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const ids = yield* world.server(
        Effect.gen(function* () {
          yield* seed(world.folder);
          return [(yield* arm(until("One", "one"))).id, (yield* arm(until("Two", "two"))).id];
        }),
      );
      for (const id of ids) yield* world.rewriteWatch(id, setAside("error"));
      yield* world.server(
        Effect.gen(function* () {
          const awakes = yield* AwakesService.AwakesService;
          yield* Queue.take(world.alerted);
          const { id } = yield* arm({
            action: "machine",
            label: "Steps",
            definition: {
              initial: "a",
              sensors: {},
              states: {
                a: { entry: [{ wake: "First." }], after: { seconds: 60, target: "b" } },
                b: {
                  entry: [{ wake: "Second." }, { notify: "Halfway." }],
                  after: { seconds: 60, target: "c" },
                },
                c: { entry: [{ wake: "Third." }], final: true },
              },
            },
          });
          yield* world.awaitSaved(({ facts }) => facts.pending[0]?.wait?.cause === "broken_thread");
          yield* TestClock.adjust("1 minute");
          yield* awaitShown(world);
          yield* TestClock.adjust("1 minute");
          yield* world.awaitSaved(({ status }) => status === "completed");
          yield* TestClock.adjust("1 hour");
          expect(yield* Queue.size(world.alerted)).toBe(0);
          expect(yield* world.alerts).toHaveLength(1);
          expect(yield* awakes.get(id)).toMatchObject({
            waitingWake: { reason: "person", holdsOthers: true },
            failureMessage: expect.stringContaining("waiting behind a broken thread"),
          });
          yield* awakes.run(id);
          const { text } = yield* Queue.take(world.prompts);
          for (const step of ["came due 3 times", "First.", "Second.", "Third."]) {
            expect(text).toContain(step);
          }
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  describe("a thread that moves to another machine", () => {
    const awaitPaused = (world: Effect.Success<typeof makeWorld>, label: string) =>
      world.awaitSaved((watch) => watch.label === label && watch.facts.movingTo === "Desk");

    it.effect.each(["fails", "is called off"] as const)(
      "pauses its watches in sight, and lets them go on when the move %s",
      (outcome) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          yield* world.server(
            Effect.gen(function* () {
              const awakes = yield* AwakesService.AwakesService;
              yield* seed(world.folder);
              yield* say("busy");
              const busy = yield* Queue.take(world.prompts);
              world.passing.add("queued");
              const queued = yield* arm(until("Queued", "queued"));
              yield* world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === true);
              const waiting = yield* arm(until("Waiting", "waiting"));
              yield* Queue.takeAll(world.ran);

              yield* moveThread(null, "pending");
              yield* world.awaitSaved(
                ({ label, facts }) => label === "Queued" && facts.pending[0]?.accepted === false,
              );
              // Behind the turn the move waits for, it would call the move off.
              expect(yield* wakeRuns).toMatchObject([{ status: "cancelled" }]);
              yield* busy.end();
              yield* awaitRunEnd("say:busy");
              if (outcome === "fails") yield* moveThread("pending", "departing");
              world.passing.add("waiting");
              yield* TestClock.adjust("2 hours");
              expect(yield* Queue.size(world.prompts)).toBe(0);
              const paused = expect.stringContaining("Paused while this thread moves to Desk.");
              expect(yield* awakes.get(waiting.id)).toMatchObject({
                status: "active",
                nextDueAt: null,
                pausedAt: expect.stringMatching(/^2026-06-01T12:0/u),
                failureMessage: paused,
              });
              expect(yield* awakes.get(queued.id)).toMatchObject({
                waitingWake: { reason: "held", retryAt: null },
                failureMessage: paused,
              });
              expect(yield* awakes.run(queued.id).pipe(Effect.flip)).toMatchObject({
                message: expect.stringContaining("moving to Desk"),
              });

              yield* moveThread(
                outcome === "fails" ? "departing" : "pending",
                outcome === "fails" ? "failed" : null,
              );
              yield* world.awaitSaved(
                ({ id, facts }) => id === waiting.id && facts.movingTo === undefined,
              );
              expect(yield* awakes.get(waiting.id)).toMatchObject({ pausedAt: null });
              for (const label of ["Queued", "Waiting"]) {
                yield* TestClock.adjust("2 minutes");
                const prompt = yield* Queue.take(world.prompts);
                expect(prompt.text).toContain(`"${label}"`);
                yield* prompt.end();
                yield* world.awaitSaved(({ facts }) => facts.lastTurnEndedAt !== null);
              }
            }),
          );
          expect(yield* Queue.size(world.prompts)).toBe(0);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("does not report a wake as lost that the agent took and nobody noted yet", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.passing.add("fired");
        world.disk.refuses = ({ facts }) => facts.deliveries > 0;
        yield* world.server(
          Effect.gen(function* () {
            const awakes = yield* AwakesService.AwakesService;
            yield* seed(world.folder);
            const { id } = yield* arm(until("Fired", "fired"));
            yield* (yield* Queue.take(world.prompts)).end();
            yield* awaitRunEnd(wakeMessageId(id, "satisfied"));
            yield* moveThread(null, "departing");
            yield* awaitPaused(world, "Fired");
            expect(yield* awakes.get(id)).toMatchObject({ deliveries: 0 });

            world.disk.refuses = () => false;
            expect(yield* awakes.movingOut(threadId, "Desk")).toBeUndefined();
            expect(yield* awakes.get(id)).toMatchObject({ deliveries: 1 });
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("ends its watches once it has moved, also when a restart comes between", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.passing.add("fired");
        const ids = yield* world.server(
          Effect.gen(function* () {
            const awakes = yield* AwakesService.AwakesService;
            yield* seed(world.folder);
            yield* stop;
            const fired = yield* arm(until("Fired", "fired"));
            yield* world.awaitWait("stop");
            const waiting = yield* arm({
              ...until("Waiting", "waiting"),
              timeoutSeconds: 5_400,
            });
            yield* moveThread(null, "departing");
            yield* awaitPaused(world, "Waiting");
            const report = yield* awakes.movingOut(threadId, "Desk");
            expect(report?.sections.join("\n")).toContain("Read the Fired log.");
            expect(report?.sections.join("\n")).toContain("Read the Waiting log.");
            return [fired.id, waiting.id];
          }),
        );
        // Neither the check nor the deadline counts while nobody knows how the move ended.
        world.passing.add("waiting");
        yield* TestClock.adjust("3 hours");
        yield* world.server(
          Effect.gen(function* () {
            const awakes = yield* AwakesService.AwakesService;
            yield* TestClock.adjust("2 hours");
            expect((yield* awakes.list({ threadId })).activeCount).toBe(1);
            yield* moveThread("departing", "departed");
            yield* world.awaitSaved(({ label, status }) => {
              return label === "Waiting" && status === "cancelled";
            });
            const ended = (yield* awakes.list({ threadId, includeCompleted: true })).watches;
            expect(ended.map(({ id }) => id).toSorted()).toEqual(ids.toSorted());
            for (const watch of ended) {
              expect(watch).toMatchObject({
                waitingWake: null,
                failureMessage: expect.stringContaining("moved to Desk, and was told there"),
              });
            }
            yield* TestClock.adjust("2 hours");
          }),
        );
        expect(yield* Queue.size(world.prompts)).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  describe("a watch that only notifies", () => {
    const notify = (label: string) =>
      ({ ...until(label, `test -f ${label}`), wake: "notify" }) satisfies AwakesArmInput;

    it.effect("shows in a busy or a stopped thread, and starts, queues and holds nothing", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.provider.endsOnInterrupt = true;
        yield* world.server(
          Effect.gen(function* () {
            const awakes = yield* AwakesService.AwakesService;
            yield* seed(world.folder);
            yield* say("work");
            yield* Queue.take(world.prompts);

            world.passing.add("test -f Busy");
            const busy = yield* arm(notify("Busy"));
            yield* awaitShown(world);
            const met = (label: string) =>
              `Watch "${label}" is satisfied: its check exited 0 after 1 check.\n\nRead the ${label} log.`;
            expect(yield* notices).toEqual([met("Busy")]);
            expect(yield* awakes.get(busy.id)).toMatchObject({
              status: "satisfied",
              waitingWake: null,
            });

            yield* stop;
            world.passing.add("test -f Stopped");
            yield* arm(notify("Stopped"));
            yield* awaitShown(world);
            const expiring = yield* arm({ ...notify("Late"), timeoutSeconds: 120 });
            yield* Queue.take(world.ran);
            yield* world.awaitSaved(({ id, facts }) => id === expiring.id && facts.checks === 1);
            yield* TestClock.adjust("3 minutes");
            yield* awaitShown(world);
            const shown = yield* notices;
            expect(shown.slice(0, 2)).toEqual([met("Busy"), met("Stopped")]);
            expect(shown[2]).toContain('Watch "Late" expired');
            expect(shown[2]).not.toContain("Follow the instruction");

            const { runs } = yield* threadRuns;
            expect(runs).toHaveLength(1);
            yield* say("carry on");
            expect((yield* Queue.take(world.prompts)).text).toBe("carry on");
            expect(yield* wakeMessages).toEqual([]);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("tries again until the thread shows it, once, and wakes go on meanwhile", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.passing.add("test -f Note");
        world.passing.add("test -f ready");
        let refusals = 2;
        yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder);
            yield* arm(notify("Note"));
            yield* world.awaitSaved(({ facts }) => facts.notices[0]?.tries === 1);
            yield* arm(until());
            yield* (yield* Queue.take(world.prompts)).end();
            yield* world.awaitTurnEnd();
            expect(yield* notices).toEqual([]);
            yield* Effect.raceFirst(
              awaitShown(world),
              TestClock.adjust("1 minute").pipe(Effect.forever),
            );
            expect(refusals).toBe(-1);
            expect(yield* notices).toHaveLength(1);
          }),
          {
            dispatch: (real) => (command) =>
              command.type === "message.record" && refusals-- > 0
                ? Effect.fail(
                    new OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause: "The database is busy.",
                    }),
                  )
                : real(command),
          },
        );
        yield* world.server(
          Effect.gen(function* () {
            yield* say("later");
            yield* Queue.take(world.prompts);
            expect(yield* notices).toHaveLength(1);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("takes over what an older server still owed, unless the thread has it", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const { id } = yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder);
            return yield* arm(notify("Old"));
          }),
        );
        yield* world.rewriteWatch(id, (watch) => ({
          ...watch,
          status: "satisfied",
          facts: {
            ...watch.facts,
            pending: [
              { key: "satisfied", outcome: "updated", summary: "Old", text: "It is done." },
            ],
          },
        }));
        yield* world.server(
          Effect.gen(function* () {
            yield* awaitShown(world);
            expect(yield* notices).toEqual(["It is done."]);
            expect((yield* threadRuns).runs).toEqual([]);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  describe("pacing", () => {
    it.effect("sends one wake at a time and leaves 60 idle seconds for other messages", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.passing.add("a").add("b").add("c");
        yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder);
            yield* say("long turn");
            const long = yield* Queue.take(world.prompts);
            yield* arm(until("A", "a"));
            yield* world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === true);
            yield* arm(until("B", "b"));
            yield* arm(until("C", "c"));
            yield* world.awaitSaved(
              ({ label, facts }) => label === "C" && facts.pending.length > 0,
            );
            expect(yield* wakeRuns).toHaveLength(1);
            yield* long.end();

            const first = yield* Queue.take(world.prompts);
            expect(first.text).toContain('"A"');
            yield* TestClock.adjust("10 minutes");
            yield* first.end();
            yield* world.awaitTurnEnd();
            yield* TestClock.adjust("59 seconds");
            expect(yield* wakeRuns).toHaveLength(1);
            // The gap is what lets this in. Its own turn is not idle time.
            yield* say("urgent", "agent");
            const urgent = yield* Queue.take(world.prompts);
            expect(urgent.text).toContain("urgent");
            yield* TestClock.adjust("30 seconds");
            yield* urgent.end();
            yield* awaitRunEnd("say:urgent");
            expect(yield* wakeRuns).toHaveLength(1);
            yield* TestClock.adjust("1 second");
            const second = yield* Queue.take(world.prompts);
            expect(second.text).toContain('"B"');
            yield* second.end();
            yield* world.awaitTurnEnd();
            yield* TestClock.adjust("1 minute");
            expect((yield* Queue.take(world.prompts)).text).toContain('"C"');
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("counts a repeat's interval from the end of its last turn, then expires", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.server(
          Effect.gen(function* () {
            const awakes = yield* AwakesService.AwakesService;
            yield* seed(world.folder);
            const { id } = yield* arm({
              action: "repeat",
              label: "Sweep",
              intervalSeconds: 600,
              timeoutSeconds: 3_900,
              instruction: "Sweep the queue.",
              immediate: true,
            });
            expect((yield* world.nextBridged).event).toBe("armed");
            const first = yield* Queue.take(world.prompts);
            expect(first.text).toContain("Sweep the queue.");
            expect((yield* world.nextBridged).event).toBe("fired");
            // The turn outlasts three intervals, and none of them queues behind it.
            yield* TestClock.adjust("35 minutes");
            expect(yield* wakeRuns).toHaveLength(1);
            yield* first.end();
            yield* world.awaitTurnEnd();
            yield* TestClock.adjust("8 minutes");
            expect(yield* wakeRuns).toHaveLength(1);
            yield* TestClock.adjust("4 minutes");
            yield* (yield* Queue.take(world.prompts)).end();
            expect((yield* world.nextBridged).event).toBe("fired");
            yield* world.awaitTurnEnd(2);
            yield* TestClock.adjust("8 minutes");
            yield* TestClock.adjust("20 minutes");
            yield* world.awaitSaved(({ status }) => status === "expired");
            expect((yield* awakes.get(id)).status).toBe("expired");
            expect((yield* wakeMessages).some(({ text }) => text.includes("expired"))).toBe(false);
          }),
          { env: BRIDGE_ENV },
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  describe("a watch that comes due again before its wake could go", () => {
    const loop = {
      action: "machine",
      label: "Loop",
      timeoutSeconds: 270,
      definition: {
        initial: "ping",
        sensors: { stop: { condition: "stop", intervalSeconds: 600 } },
        states: {
          ping: {
            entry: [{ wake: "Ping." }],
            after: { seconds: 60, target: "pong" },
            on: { stop: "done" },
          },
          pong: { entry: [{ wake: "Pong." }], after: { seconds: 60, target: "ping" } },
          done: { final: true },
        },
      },
    } satisfies AwakesArmInput;
    const long = (letter: string) => letter.repeat(AWAKES_LIMITS.maxInstructionChars);
    const steps = ["a", "b", "c", "d", "e", "f"];
    const chain = {
      action: "machine",
      label: "Chain",
      definition: {
        initial: "a",
        sensors: {},
        states: Object.fromEntries(
          steps.map((step, index) => {
            const target = steps[index + 1];
            const entry = [{ wake: long(step) }];
            return [
              step,
              target === undefined
                ? { entry, final: true as const }
                : { entry, after: { seconds: 60, target } },
            ];
          }),
        ),
      },
    } satisfies AwakesArmInput;

    /** The two wakes of a machine whose first one waited in the queue of a busy thread. */
    const wakesAfterBusyTurn = Effect.fnUntraced(function* (
      input: AwakesArmInput,
      /** Its first check is out until long after the deadline, as when the machine sleeps. */
      checkOutlastsDeadline = false,
    ) {
      const world = yield* makeWorld;
      const released = yield* Deferred.make<void>();
      const began = yield* Deferred.make<void>();
      if (checkOutlastsDeadline) {
        world.shell.hold = () =>
          Deferred.succeed(began, undefined).pipe(Effect.andThen(Deferred.await(released)));
      }
      const texts = yield* world.server(
        Effect.gen(function* () {
          yield* seed(world.folder);
          yield* say("busy");
          const busy = yield* Queue.take(world.prompts);
          yield* arm(input);
          yield* world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === true);
          if (checkOutlastsDeadline) {
            yield* Deferred.await(began);
            yield* TestClock.adjust("10 minutes");
            yield* Deferred.succeed(released, undefined);
          }
          yield* Effect.raceFirst(
            world.awaitSaved(({ status }) => status !== "active"),
            TestClock.adjust("30 seconds").pipe(Effect.forever),
          );
          expect(yield* wakeMessages).toHaveLength(1);
          yield* busy.end();
          const first = yield* Queue.take(world.prompts);
          yield* first.end();
          yield* world.awaitTurnEnd();
          yield* TestClock.adjust("70 seconds");
          const second = yield* Queue.take(world.prompts);
          yield* second.end();
          yield* TestClock.adjust("1 hour");
          return [first.text, second.text];
        }),
      );
      expect(yield* Queue.size(world.prompts)).toBe(0);
      return texts;
    });

    it.effect.each([
      { check: "ends in time", late: false },
      { check: "outlasts the deadline", late: true },
    ])("tells the agent all of it in one more wake, when a check $check", ({ late }) =>
      Effect.gen(function* () {
        const [first, second] = yield* wakesAfterBusyTurn(loop, late);
        expect(first).toContain("Ping.");
        expect(second?.split("\n\n")).toEqual([
          'Watch "Loop" came due 5 times before it could wake you. This is all of it, the latest last.',
          "## 1 (2 times)",
          'Watch "Loop" entered state "pong" (its timer ended).',
          "Pong.",
          "## 2 (2 times)",
          'Watch "Loop" entered state "ping" (its timer ended).',
          "Ping.",
          "## 3",
          expect.stringContaining('Watch "Loop" expired'),
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("leaves out the oldest of more than a turn can take, and says so", () =>
      Effect.gen(function* () {
        const [, second = ""] = yield* wakesAfterBusyTurn(chain);
        expect(second).toContain("came due 5 times");
        expect(second).toContain("The oldest 3 are left out, and this is the rest");
        expect(steps.filter((step) => second.includes(long(step)))).toEqual(["e", "f"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("adds nothing to a wake that is already on its way", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const offered = yield* Deferred.make<void>();
        const goOn = yield* Deferred.make<void>();
        yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder);
            yield* arm(loop);
            yield* Deferred.await(offered);
            yield* Effect.raceFirst(
              world.awaitSaved(({ facts }) => facts.pending.length === 2),
              TestClock.adjust("30 seconds").pipe(Effect.forever),
            );
            yield* Deferred.succeed(goOn, undefined);
            const first = yield* Queue.take(world.prompts);
            expect(first.text).not.toContain("Pong.");
            yield* first.end();
            yield* world.awaitTurnEnd();
            yield* TestClock.adjust("70 seconds");
            const second = yield* Queue.take(world.prompts);
            expect(second.text).toContain("Pong.");
          }),
          {
            dispatch: (real) => (command) =>
              command.type === "message.dispatch" && command.notification !== undefined
                ? Deferred.succeed(offered, undefined).pipe(
                    Effect.andThen(Deferred.await(goOn)),
                    Effect.andThen(real(command)),
                  )
                : real(command),
          },
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  it.effect("warns once in the thread when watches wake it more than 12 times in an hour", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* world.server(
        Effect.gen(function* () {
          yield* seed(world.folder);
          yield* arm({
            action: "repeat",
            label: "Sweep",
            intervalSeconds: AWAKES_LIMITS.minRepeatIntervalMs / 1_000,
            timeoutSeconds: 7_200,
            instruction: "Sweep the queue.",
            immediate: true,
          });
          const warnings: Array<number> = [];
          for (let wake = 1; wake <= 15; wake += 1) {
            const prompt = yield* Queue.take(world.prompts);
            expect(prompt.text).toContain("Sweep the queue.");
            yield* prompt.end();
            yield* world.awaitTurnEnd(wake);
            warnings.push((yield* notices).length);
            yield* TestClock.adjust("70 seconds");
          }
          expect(warnings).toEqual([...Array(12).fill(0), 1, 1, 1]);
          expect((yield* notices)[0]).toContain("Watches woke this thread 13 times");
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  describe("endings", () => {
    it.effect("stops checking once cancelled, and a watch ends only once", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.server(
          Effect.gen(function* () {
            const awakes = yield* AwakesService.AwakesService;
            yield* seed(world.folder);
            const { id } = yield* arm(until());
            yield* Queue.take(world.ran);
            const endings = yield* Effect.all(
              [Effect.result(awakes.cancel(id)), Effect.result(awakes.complete(id))],
              { concurrency: "unbounded" },
            );
            expect(endings.map(({ _tag }) => _tag)).toEqual(["Success", "Failure"]);
            expect(yield* awakes.complete(id).pipe(Effect.flip)).toMatchObject({
              _tag: "AwakesWatchNotActiveError",
              status: "cancelled",
            });
            world.passing.add("test -f ready");
            yield* TestClock.adjust("1 hour");
            expect(yield* Queue.size(world.ran)).toBe(0);
            expect((yield* awakes.list({ threadId })).watches).toEqual([]);
            expect((yield* awakes.list({ threadId, includeCompleted: true })).watches).toHaveLength(
              1,
            );
            expect(yield* wakeMessages).toEqual([]);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("cancels a matched watch's wake wherever it waits, until the agent has it", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.passing.add("a").add("b").add("c");
        yield* world.server(
          Effect.gen(function* () {
            const awakes = yield* AwakesService.AwakesService;
            yield* seed(world.folder);
            yield* say("busy");
            const busy = yield* Queue.take(world.prompts);
            const queued = yield* arm(until("A", "a"));
            yield* world.awaitSaved(({ facts }) => facts.pending[0]?.accepted === true);
            const waiting = yield* arm(until("B", "b"));
            yield* world.awaitSaved(
              ({ label, facts }) => label === "B" && facts.pending.length > 0,
            );
            const kept = yield* arm(until("C", "c"));
            yield* world.awaitSaved(
              ({ label, facts }) => label === "C" && facts.pending.length > 0,
            );

            expect(yield* awakes.cancel(waiting.id)).toMatchObject({ status: "cancelled" });
            expect(yield* awakes.cancel(queued.id)).toMatchObject({ status: "cancelled" });
            expect((yield* wakeRuns).find(({ status }) => status !== "cancelled")).toSatisfy(
              (run) => run === undefined || run.userMessageId.includes(kept.id),
            );
            yield* busy.end();
            const prompt = yield* Queue.take(world.prompts);
            expect(prompt.text).toContain('"C"');
            yield* world.awaitSaved(({ facts }) => facts.deliveries === 1);
            expect(yield* awakes.cancel(kept.id).pipe(Effect.flip)).toMatchObject({
              _tag: "AwakesWatchNotActiveError",
              status: "satisfied",
            });
            yield* prompt.end();
            yield* world.awaitTurnEnd();
            yield* TestClock.adjust("1 hour");
          }),
        );
        expect(yield* Queue.size(world.prompts)).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect.each([
      { thread: "may arm watches", named: true },
      { thread: "may not, as its provider cannot be checked", named: false },
    ])("ends an expired wake with what fits a thread that $thread", ({ named }) =>
      Effect.gen(function* () {
        if (named) nameThread();
        const world = yield* makeWorld;
        yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder);
            for (const [input, ending, again] of [
              [
                until("Build", "never"),
                "Read the Build log.\n\nIt is no longer running. Follow the instruction above.",
                " If it doesn't say what to do on expiry, arm it again only if it's still needed.",
              ],
              [
                { ...until("Release", "never"), instruction: undefined },
                "It is no longer running.",
                " Arm it again only if it's still needed.",
              ],
            ] as const) {
              yield* arm({ ...input, timeoutSeconds: 60 });
              yield* world.awaitSaved(({ facts }) => facts.checks > 0);
              yield* TestClock.adjust("2 minutes");
              const wake = yield* Queue.take(world.prompts);
              expect(wake.text.endsWith(named ? `${ending}${again}` : ending)).toBe(true);
              yield* wake.end();
              yield* world.awaitTurnEnd();
              yield* TestClock.adjust("2 minutes");
            }
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect(
      "tells the thread when a watch expires, carrying its instruction and cutting any oversized saved one",
      () =>
        Effect.gen(function* () {
          nameThread();
          const closing =
            "It is no longer running. Follow the instruction above. If it doesn't say what to do on expiry, arm it again only if it's still needed.";

          const normalWorld = yield* makeWorld;
          yield* normalWorld.server(
            Effect.gen(function* () {
              const awakes = yield* AwakesService.AwakesService;
              yield* seed(normalWorld.folder);
              const { id } = yield* arm({ ...until("Build"), timeoutSeconds: 90 });
              yield* Queue.take(normalWorld.ran);
              yield* TestClock.adjust("2 minutes");
              const prompt = yield* Queue.take(normalWorld.prompts);
              expect(prompt.text).toContain('Watch "Build" expired after');
              expect(prompt.text).toContain("without finishing. The last exit code was 1.");
              expect(prompt.text).toContain("\n\nRead the Build log.\n\n");
              expect(prompt.text).not.toMatch(/truncat|cut/i);
              expect(prompt.text.endsWith(closing)).toBe(true);
              yield* prompt.end();
              yield* normalWorld.awaitTurnEnd();
              expect(yield* awakes.get(id)).toMatchObject({ status: "expired", deliveries: 1 });
              expect(yield* wakeMessages).toHaveLength(1);
              expect(yield* Queue.size(normalWorld.prompts)).toBe(0);
            }),
          );

          const exact = `Start-${"x".repeat(AWAKES_LIMITS.maxInstructionChars - 10)}-End`;
          expect(exact).toHaveLength(AWAKES_LIMITS.maxInstructionChars);
          const exactWorld = yield* makeWorld;
          yield* exactWorld.server(
            Effect.gen(function* () {
              const awakes = yield* AwakesService.AwakesService;
              yield* seed(exactWorld.folder);
              const { id } = yield* arm({
                ...until("Exact"),
                instruction: exact,
                timeoutSeconds: 90,
              });
              yield* Queue.take(exactWorld.ran);
              yield* TestClock.adjust("2 minutes");
              const prompt = yield* Queue.take(exactWorld.prompts);
              expect(prompt.text).toContain('Watch "Exact" expired after');
              expect(prompt.text).toContain("without finishing. The last exit code was 1.");
              expect(prompt.text).toContain(`\n\n${exact}\n\n`);
              expect(prompt.text).not.toMatch(/truncat|cut/i);
              expect(prompt.text.endsWith(closing)).toBe(true);
              yield* prompt.end();
              yield* exactWorld.awaitTurnEnd();
              expect(yield* awakes.get(id)).toMatchObject({ status: "expired", deliveries: 1 });
              expect(yield* wakeMessages).toHaveLength(1);
              expect(yield* Queue.size(exactWorld.prompts)).toBe(0);
            }),
          );

          // The tool schema rejects > 20,000 chars, so rewrite the saved row directly to test the guard.
          const prefix = `Start-${"y".repeat(AWAKES_LIMITS.maxInstructionChars - 11)}-Keep`;
          const tail = "-OverflowTail";
          const oversized = `${prefix}${tail}`;
          expect(prefix).toHaveLength(AWAKES_LIMITS.maxInstructionChars);
          const oversizedWorld = yield* makeWorld;
          const oversizedId = yield* oversizedWorld.server(
            Effect.gen(function* () {
              yield* seed(oversizedWorld.folder);
              const { id } = yield* arm({ ...until("Oversized"), timeoutSeconds: 90 });
              yield* Queue.take(oversizedWorld.ran);
              return id;
            }),
          );
          yield* oversizedWorld.rewriteWatch(oversizedId, (watch) =>
            watch.definition.kind === "until"
              ? { ...watch, definition: { ...watch.definition, instruction: oversized } }
              : watch,
          );
          yield* oversizedWorld.server(
            Effect.gen(function* () {
              const awakes = yield* AwakesService.AwakesService;
              yield* TestClock.adjust("2 minutes");
              const prompt = yield* Queue.take(oversizedWorld.prompts);
              expect(prompt.text).toContain('Watch "Oversized" expired after');
              expect(prompt.text).toContain("without finishing. The last exit code was 1.");
              expect(prompt.text).toContain(`\n\n${prefix}\n\n`);
              expect(prompt.text).not.toContain(tail);
              expect(prompt.text).toContain(
                "truncated to its first 20,000 characters (13 characters cut)",
              );
              expect(prompt.text.endsWith(closing)).toBe(true);
              yield* prompt.end();
              yield* oversizedWorld.awaitTurnEnd();
              expect(yield* awakes.get(oversizedId)).toMatchObject({
                status: "expired",
                deliveries: 1,
              });
              expect(yield* wakeMessages).toHaveLength(1);
              expect(yield* Queue.size(oversizedWorld.prompts)).toBe(0);
            }),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect(
      "tells the thread which state an expired machine was in, without instruction guidance",
      () =>
        Effect.gen(function* () {
          nameThread();
          const world = yield* makeWorld;
          yield* world.server(
            Effect.gen(function* () {
              const awakes = yield* AwakesService.AwakesService;
              yield* seed(world.folder);
              const { id } = yield* arm({
                action: "machine",
                label: "Release",
                timeoutSeconds: 90,
                definition: {
                  initial: "building",
                  sensors: { built: { condition: "built", intervalSeconds: 30 } },
                  states: {
                    building: { on: { built: "done" } },
                    done: { entry: [{ wake: "Ship it." }], final: true },
                  },
                },
              });
              yield* Queue.take(world.ran);
              yield* TestClock.adjust("2 minutes");
              const prompt = yield* Queue.take(world.prompts);
              expect(prompt.text).toContain('Watch "Release" expired after');
              expect(prompt.text).toContain('without finishing. It was in state "building".');
              expect(prompt.text).not.toContain("Follow the instruction above.");
              expect(
                prompt.text.endsWith(
                  "It is no longer running. Arm it again only if it's still needed.",
                ),
              ).toBe(true);
              yield* prompt.end();
              yield* world.awaitTurnEnd();
              expect(yield* awakes.get(id)).toMatchObject({ status: "expired", deliveries: 1 });
              expect(yield* wakeMessages).toHaveLength(1);
              expect(yield* Queue.size(world.prompts)).toBe(0);
            }),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect.each([
      { lost: "full access", says: "no longer has full access", mode: "approval-required" },
      { lost: "its default mode", says: "is in plan mode", mode: "plan" },
    ] as const)(
      "pauses while its thread is without $lost, says why, and goes on after",
      ({ mode, says }) =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          const { id } = yield* world.server(
            Effect.gen(function* () {
              const awakes = yield* AwakesService.AwakesService;
              yield* seed(world.folder);
              const watch = yield* arm(until());
              yield* Queue.take(world.ran);
              yield* world.awaitSaved(({ facts }) => facts.checks === 1);

              yield* setMode(mode);
              world.passing.add("test -f ready");
              yield* TestClock.adjust("2 minutes");
              yield* world.awaitPause;
              expect(yield* awakes.get(watch.id)).toMatchObject({
                status: "active",
                nextDueAt: null,
                pausedAt: expect.stringMatching(/^2026-06-01T12:0/u),
                failureMessage: expect.stringContaining(says),
              });
              return watch;
            }),
          );
          yield* world.server(
            Effect.gen(function* () {
              const awakes = yield* AwakesService.AwakesService;
              yield* TestClock.adjust("10 minutes");
              expect(yield* awakes.get(id)).toMatchObject({
                status: "active",
                failureMessage: expect.stringContaining(says),
              });
              expect(yield* Queue.size(world.ran)).toBe(0);
              expect(yield* wakeMessages).toHaveLength(0);

              yield* setMode(mode === "plan" ? "default" : "full-access");
              yield* TestClock.adjust("1 minute");
              expect((yield* Queue.take(world.prompts)).text).toContain("Read the Build log.");
              expect(yield* Queue.size(world.ran)).toBe(1);
              expect(yield* awakes.get(id)).toMatchObject({
                status: "satisfied",
                pausedAt: null,
                failureMessage: null,
              });
            }),
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("wakes the thread when its checks cannot start, though the condition is met", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        world.shell.real = true;
        yield* world
          .server(
            Effect.gen(function* () {
              const awakes = yield* AwakesService.AwakesService;
              yield* seed(world.folder);
              const { id } = yield* arm(until("Build", "true"));
              // The clock stops with the watch, or it would time out the turn the wake starts.
              yield* Effect.raceFirst(
                world.awaitSaved(({ status, facts }) => status !== "active" || facts.checks > 0),
                Effect.forever(TestClock.adjust("10 seconds")),
              );
              expect(yield* awakes.get(id)).toMatchObject({ status: "failed", lastExitCode: null });
              const { text } = yield* Queue.take(world.prompts);
              expect(text).toContain('Watch "Build" stopped: its check could not run 8 times');
              expect(text).toContain("that this server can start commands");
              expect(text).not.toContain(CHECK_STARTED);
            }),
          )
          .pipe(
            // As `systemd-run` does without a service manager to ask.
            Effect.provideService(AgentScope, {
              ...AgentScope.defaultValue(),
              wrap: () => Effect.succeed({ command: "/bin/sh", args: ["-c", "exit 1"] }),
            }),
          );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("wakes the thread when a paused watch runs out, repeats included", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* world.server(
          Effect.gen(function* () {
            yield* seed(world.folder, { interactionMode: "plan" });
            yield* arm({
              action: "repeat",
              label: "Sweep",
              intervalSeconds: 60,
              timeoutSeconds: 600,
              instruction: "Sweep the queue.",
              condition: "test -f dirty",
              immediate: true,
            });
            yield* world.awaitPause;
            yield* TestClock.adjust("10 minutes");
            const { text } = yield* Queue.take(world.prompts);
            expect(text).toContain('Watch "Sweep" expired after 0 checks');
            expect(text).toContain("was paused since 2026-06-01T12:00:00.000Z");
            expect(text).toContain("is in plan mode");
            expect(text).toContain("Sweep the queue.");
            expect(yield* Queue.size(world.ran)).toBe(0);
          }),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  it.effect("tells a pause apart from a wake that waits for a person, in a broken thread too", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const ids = yield* world.server(
        Effect.gen(function* () {
          yield* seed(world.folder, { interactionMode: "plan" });
          const release = yield* arm({
            action: "machine",
            label: "Release",
            definition: {
              initial: "building",
              sensors: { built: { condition: "built", intervalSeconds: 30 } },
              states: { building: { on: { built: "done" } }, done: { final: true } },
            },
          });
          const sweep = yield* arm({
            action: "repeat",
            label: "Sweep",
            intervalSeconds: 60,
            timeoutSeconds: 600,
            instruction: "Sweep the queue.",
            condition: "dirty",
            immediate: true,
          });
          const build = yield* arm(until());
          const paused = new Set<string>();
          yield* world.awaitSaved(({ id, facts }) => {
            if (facts.paused !== undefined) paused.add(id);
            return paused.size === 3;
          });
          yield* TestClock.adjust("2 minutes");
          // A pause waits for the thread, not for an answer, so no phone hears of it.
          expect(yield* world.alerts).toEqual([]);
          return { release: release.id, sweep: sweep.id, build: build.id };
        }),
      );
      yield* world.rewriteWatch(ids.build, setAside("error"));
      yield* world.rewriteWatch(ids.release, (watch) => ({
        ...setAside("error")(watch),
        status: "active",
      }));
      yield* world.server(
        Effect.gen(function* () {
          const awakes = yield* AwakesService.AwakesService;
          expect(yield* awakes.get(ids.release)).toMatchObject({
            status: "active",
            nextDueAt: null,
            waitingWake: { reason: "person" },
            // The wake first: it is what the panel's buttons act on.
            failureMessage: expect.stringMatching(
              /^A wake is waiting for you\..* Paused: this thread is in plan mode/u,
            ),
          });
          yield* TestClock.adjust("8 minutes");
          yield* world.awaitSaved(({ facts }) => facts.pending[0]?.wait?.cause === "broken_thread");
          expect(yield* awakes.get(ids.sweep)).toMatchObject({
            status: "expired",
            waitingWake: { reason: "person", holdsOthers: true },
            failureMessage: expect.stringMatching(
              /^This wake is waiting behind a broken thread\.(?!.*Paused:)/u,
            ),
          });
          expect(yield* Queue.size(world.prompts)).toBe(0);
          yield* awakes.run(ids.sweep);
          const { text } = yield* Queue.take(world.prompts);
          expect(text).toContain('Watch "Sweep" expired');
          expect(text).toContain("It was paused since");
          expect(yield* Queue.size(world.ran)).toBe(0);
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { deadline: "is far off", timeoutSeconds: 3_600 },
    { deadline: "passes meanwhile", timeoutSeconds: 300 },
  ])("gives a check that waited for its turn its full time, when the deadline $deadline", (when) =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      world.passing.add("third");
      const began = yield* Queue.unbounded<void>();
      const released = yield* Deferred.make<void>();
      const timeouts: Array<unknown> = [];
      world.shell.hold = (command, timeout) =>
        command === "third"
          ? Effect.sync(() => timeouts.push(timeout))
          : Queue.offer(began, undefined).pipe(Effect.andThen(Deferred.await(released)));
      yield* world.server(
        Effect.gen(function* () {
          yield* seed(world.folder);
          const slow = { condition: "slow", intervalSeconds: 30 };
          const { id } = yield* arm({
            action: "machine",
            label: "Release",
            timeoutSeconds: when.timeoutSeconds,
            definition: {
              initial: "waiting",
              sensors: { slow, slower: slow, third: { condition: "third", intervalSeconds: 30 } },
              states: {
                waiting: { on: { slow: "done", slower: "done", third: "done" } },
                done: { entry: [{ wake: "Ship it." }], final: true },
              },
            },
          });
          // A thread runs two at a time, so the third waits for one of these.
          yield* Queue.take(began);
          yield* Queue.take(began);
          yield* TestClock.adjust("10 minutes");
          expect(timeouts).toEqual([]);
          yield* Deferred.succeed(released, undefined);
          expect((yield* Queue.take(world.prompts)).text).toContain('sensor "third" passed');
          expect(timeouts).toEqual([30_000]);
          const awakes = yield* AwakesService.AwakesService;
          expect(yield* awakes.get(id)).toMatchObject({ status: "completed", lastExitCode: 0 });
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("runs a repeat's check again in full when the deadline cut it short", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const timeouts: Array<unknown> = [];
      const began = yield* Deferred.make<void>();
      world.broken.set("dirty", "hangs");
      world.passing.add("dirty");
      world.shell.hold = (_command, timeout) =>
        Effect.suspend(() => {
          timeouts.push(timeout);
          if (timeouts.length === 1) {
            return Deferred.succeed(began, undefined).pipe(
              Effect.andThen(Effect.sleep(timeout ?? 0)),
            );
          }
          world.broken.delete("dirty");
          return Effect.void;
        });
      yield* world.server(
        Effect.gen(function* () {
          yield* seed(world.folder);
          yield* arm({
            action: "repeat",
            label: "Sweep",
            intervalSeconds: 60,
            timeoutSeconds: 60,
            checkTimeoutSeconds: 120,
            instruction: "Sweep the queue.",
            condition: "dirty",
            immediate: true,
          });
          yield* Deferred.await(began);
          yield* TestClock.adjust("1 minute");
          yield* world.awaitSaved(({ status }) => status !== "active");
          expect(timeouts).toEqual([MINUTE, 2 * MINUTE]);
          expect((yield* Queue.take(world.prompts)).text).toContain("so this is its last.");
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("runs a saved machine whose sensor is slower than one may be armed now", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const machine = (intervalSeconds: number) => ({
        initial: "waiting",
        sensors: { built: { condition: "built", intervalSeconds } },
        states: {
          waiting: { on: { built: "done" } },
          done: { entry: [{ wake: "Ship it." }], final: true as const },
        },
      });
      const twoDays = machine(2 * 86_400);
      const { id } = yield* world.server(
        Effect.gen(function* () {
          yield* seed(world.folder);
          const release = { action: "machine", label: "Release" } as const;
          expect(yield* Effect.flip(arm({ ...release, definition: twoDays }))).toMatchObject({
            problem: expect.stringContaining("between 1 and 86400"),
          });
          const armed = yield* arm({ ...release, definition: machine(86_400) });
          yield* world.awaitSaved(({ facts }) => facts.checks === 1);
          return armed;
        }),
      );
      yield* world.rewriteWatch(id, (watch) =>
        watch.definition.kind === "machine"
          ? { ...watch, definition: { ...watch.definition, machine: twoDays } }
          : watch,
      );
      world.passing.add("built");
      yield* world.server(
        Effect.gen(function* () {
          // Only up to the check: a clock that runs on times out the turn its wake starts.
          yield* TestClock.adjust("1 day");
          expect((yield* Queue.take(world.prompts)).text).toContain("Ship it.");
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("runs a machine's current sensors, keeps its state over a restart, and finishes", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      world.passing.add("built");
      const { id } = yield* world.server(
        Effect.gen(function* () {
          yield* seed(world.folder);
          const watch = yield* arm({
            action: "machine",
            label: "Release",
            definition: {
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
          expect(commandOf(yield* Queue.take(world.ran))).toBe("built");
          // The new state's sensor runs at once, and the old state's stops.
          expect(commandOf(yield* Queue.take(world.ran))).toBe("live");
          yield* awaitShown(world);
          expect(yield* notices).toEqual([
            'Watch "Release" entered state "deploying" (sensor "built" passed).\n\nBuilt.',
          ]);
          return watch;
        }),
      );
      yield* world.server(
        Effect.gen(function* () {
          const awakes = yield* AwakesService.AwakesService;
          expect(yield* awakes.get(id)).toMatchObject({
            status: "active",
            currentState: "deploying",
          });
          world.passing.add("live");
          yield* TestClock.adjust("1 minute");
          expect((yield* Queue.take(world.prompts)).text).toContain("Check the site.");
          expect(yield* awakes.get(id)).toMatchObject({
            status: "completed",
            currentState: "live",
          });
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
