import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  PHONE_PAGE_SAVES,
  startIdleThreadPageSaver,
  threadsThatWentIdle,
} from "./idleThreadPages.ts";
import { setPollingPaused } from "./polling.ts";
import type { EnvironmentThreadShell } from "./models.ts";

const environmentId = EnvironmentId.make("environment-1");
const now = "2026-06-01T01:00:00.000Z";

function thread(
  id: string,
  state: "working" | "idle",
  options: {
    readonly run?: string;
    readonly status?: "running" | "waiting";
    readonly hasPendingApprovals?: boolean;
    readonly settled?: boolean;
    readonly snoozedUntil?: string;
    readonly completedAt?: string;
    readonly lastVisitedAt?: string;
  } = {},
) {
  const working = state === "working";
  const runId = RunId.make(options.run ?? "run-1");
  return {
    id: ThreadId.make(id),
    environmentId,
    hasActionableProposedPlan: false,
    hasPendingApprovals: options.hasPendingApprovals ?? false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    settledOverride: options.settled ? ("settled" as const) : null,
    snoozedUntil: options.snoozedUntil ?? null,
    lastVisitedAt: options.lastVisitedAt ?? null,
    latestRun: {
      runId,
      status: options.status ?? (working ? ("running" as const) : ("completed" as const)),
      requestedAt: null,
      startedAt: null,
      completedAt: working ? null : (options.completedAt ?? "2026-06-01T00:30:00.000Z"),
      assistantMessageId: null,
    },
    runtime: {
      status: working ? ("running" as const) : ("completed" as const),
      activeRunId: working ? runId : null,
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerName: "Codex",
      lastError: null,
      updatedAt: "2026-06-01T00:00:00.000Z",
    },
  };
}

const ids = (result: ReturnType<typeof threadsThatWentIdle>) =>
  result.idle.map((ref) => ref.threadId);

describe("threadsThatWentIdle", () => {
  it("returns a thread that stopped working or appeared since its environment was first listed", () => {
    const first = threadsThatWentIdle(
      new Map(),
      [thread("a", "working"), thread("b", "idle")],
      now,
    );
    expect(ids(first)).toEqual([]);

    const second = threadsThatWentIdle(
      first.seen,
      [thread("a", "idle"), thread("b", "idle"), thread("new", "idle")],
      now,
    );
    expect(ids(second)).toEqual(["a", "new"]);

    expect(ids(threadsThatWentIdle(second.seen, [thread("a", "idle")], now))).toEqual([]);
  });

  it("returns a thread that finished while it was off the list, and only then", () => {
    const rows = [thread("a", "working"), thread("b", "idle")];
    const first = threadsThatWentIdle(new Map(), rows, now);
    const away = threadsThatWentIdle(first.seen, [], now);
    const back = [thread("a", "idle"), thread("b", "idle")];
    expect(ids(threadsThatWentIdle(away.seen, back, now))).toEqual(["a"]);
  });

  it("waits for the run to finish while a guest request is pending", () => {
    const first = threadsThatWentIdle(new Map(), [thread("a", "working")], now);
    const waiting = threadsThatWentIdle(
      first.seen,
      [{ ...thread("a", "working"), pendingGuestMessageCount: 1 }],
      now,
    );
    expect(ids(waiting)).toEqual([]);
    expect(ids(threadsThatWentIdle(waiting.seen, [thread("a", "idle")], now))).toEqual(["a"]);
  });

  it("returns an idle thread whose run changed between updates", () => {
    const first = threadsThatWentIdle(new Map(), [thread("a", "idle", { run: "run-1" })], now);
    expect(
      ids(threadsThatWentIdle(first.seen, [thread("a", "idle", { run: "run-2" })], now)),
    ).toEqual(["a"]);
  });

  it("skips settled and snoozed threads", () => {
    const first = threadsThatWentIdle(
      new Map(),
      [thread("settled", "working"), thread("snoozed", "working"), thread("listed", "working")],
      now,
    );
    const second = threadsThatWentIdle(
      first.seen,
      [
        thread("settled", "idle", { settled: true }),
        thread("snoozed", "idle", { snoozedUntil: "2026-06-02T00:00:00.000Z" }),
        thread("listed", "idle"),
      ],
      now,
    );
    expect(ids(second)).toEqual(["listed"]);
  });

  it("returns a paused thread once its run finishes between updates", () => {
    const paused = threadsThatWentIdle(
      new Map(),
      [thread("a", "working", { hasPendingApprovals: true })],
      now,
    );
    const stillPaused = threadsThatWentIdle(
      paused.seen,
      [thread("a", "working", { hasPendingApprovals: true, status: "waiting" })],
      now,
    );
    expect(ids(stillPaused)).toEqual([]);
    expect(ids(threadsThatWentIdle(stillPaused.seen, [thread("a", "idle")], now))).toEqual(["a"]);
  });
});

describe("startIdleThreadPageSaver on a phone", () => {
  afterEach(() => {
    setPollingPaused(false);
    vi.useRealTimers();
  });

  function setup(names: ReadonlyArray<string>, saves?: typeof PHONE_PAGE_SAVES) {
    vi.useFakeTimers({ now: Date.parse(now) });
    const registry = AtomRegistry.make();
    const rows = Atom.make<ReadonlyArray<ReturnType<typeof thread>>>(
      names.map((name) => thread(name, "working")),
    ).pipe(Atom.keepAlive);
    const saved: string[] = [];
    const stop = startIdleThreadPageSaver({
      registry,
      threadsAtom: rows as never,
      save: (ref) => saved.push(ref.threadId),
      ...(saves === undefined ? {} : { saves }),
    });
    return {
      rows: (next: ReadonlyArray<ReturnType<typeof thread>>) => registry.set(rows, next),
      saved,
      stop,
    };
  }
  const at = (minute: number) => `2026-06-01T00:${String(minute).padStart(2, "0")}:00.000Z`;

  it("waits ten seconds, then saves the chat opened last and the newest two", () => {
    const { rows, saved } = setup(["a", "b", "c", "d", "e"], PHONE_PAGE_SAVES);
    const finished = [
      thread("a", "idle", { completedAt: at(10), lastVisitedAt: at(50) }),
      thread("b", "idle", { completedAt: at(40) }),
      thread("c", "idle", { completedAt: at(20), lastVisitedAt: at(45) }),
      thread("d", "idle", { completedAt: at(30) }),
      thread("e", "idle", { completedAt: at(25) }),
    ];
    rows(finished.slice(0, 3));
    vi.advanceTimersByTime(4_000);
    rows(finished);
    vi.advanceTimersByTime(5_999);
    expect(saved).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(saved).toEqual(["a", "b", "d"]);

    // The others load when they are opened.
    rows([...finished]);
    vi.advanceTimersByTime(60_000);
    expect(saved).toHaveLength(3);
  });

  it("does not count a chat opened long ago as opened", () => {
    const { rows, saved } = setup(["a", "b", "c"], PHONE_PAGE_SAVES);
    rows([
      thread("a", "idle", { completedAt: at(10), lastVisitedAt: at(1) }),
      thread("b", "idle", { completedAt: at(40) }),
      thread("c", "idle", { completedAt: at(20) }),
    ]);
    vi.advanceTimersByTime(10_000);
    expect(saved).toEqual(["b", "c"]);
  });

  it("starts the wait again when the app slept through it", () => {
    const { rows, saved } = setup(["a"], PHONE_PAGE_SAVES);
    rows([thread("a", "idle")]);
    // iOS freezes the app: its overdue timer fires as soon as the person is back.
    vi.setSystemTime(Date.parse(now) + 5 * 60_000);
    vi.advanceTimersByTime(10_000);
    expect(saved).toEqual([]);
    vi.advanceTimersByTime(10_000);
    expect(saved).toEqual(["a"]);
  });

  it("fetches nothing while the app is off the screen", () => {
    const { rows, saved } = setup(["a"], PHONE_PAGE_SAVES);
    rows([thread("a", "idle")]);
    setPollingPaused(true);
    vi.advanceTimersByTime(25_000);
    expect(saved).toEqual([]);
    setPollingPaused(false);
    expect(saved).toEqual([]);
    vi.advanceTimersByTime(10_000);
    expect(saved).toEqual(["a"]);
  });

  it("leaves out a chat that went back to work or was settled meanwhile", () => {
    const { rows, saved } = setup(["a", "b", "c"], PHONE_PAGE_SAVES);
    rows([thread("a", "idle"), thread("b", "idle"), thread("c", "idle")]);
    vi.advanceTimersByTime(3_000);
    rows([
      thread("a", "working", { run: "run-2" }),
      thread("b", "idle", { settled: true }),
      thread("c", "idle"),
    ]);
    vi.advanceTimersByTime(7_000);
    expect(saved).toEqual(["c"]);
  });

  it("stops waiting once it is stopped", () => {
    const { rows, saved, stop } = setup(["a"], PHONE_PAGE_SAVES);
    rows([thread("a", "idle")]);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(saved).toEqual([]);
  });

  it("saves up to eight at once elsewhere", () => {
    const names = Array.from({ length: 10 }, (_, index) => `t${index}`);
    const { rows, saved } = setup(names);
    rows(names.map((name) => thread(name, "idle")));
    expect(saved).toHaveLength(8);
  });
});

describe("startIdleThreadPageSaver", () => {
  it("saves each finished thread once while rows keep their object, move and leave the list", () => {
    const row = (...args: Parameters<typeof thread>) =>
      thread(...args) as unknown as EnvironmentThreadShell;
    const registry = AtomRegistry.make();
    const [a, b, c] = [row("a", "working"), row("b", "working"), row("c", "idle")];
    const threadsAtom = Atom.make<ReadonlyArray<EnvironmentThreadShell>>([a, b, c]);
    const saved: string[] = [];
    const stop = startIdleThreadPageSaver({
      registry,
      threadsAtom,
      save: (ref) => saved.push(ref.threadId),
    });

    const finishedB = row("b", "idle");
    registry.set(threadsAtom, [a, finishedB, c]);
    expect(saved).toEqual(["b"]);

    registry.set(threadsAtom, [finishedB, c]);
    registry.set(threadsAtom, [c, finishedB]);
    expect(saved).toEqual(["b"]);

    registry.set(threadsAtom, [c, finishedB, row("a", "idle")]);
    expect(saved).toEqual(["b", "a"]);
    stop();
    registry.dispose();
  });
});
