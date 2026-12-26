import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentThreadShell } from "../state/models.ts";
import {
  collectAnchoredHomeChildren,
  excludeAnchoredHomeThreads,
  formatHomeChildTrayStatus,
  formatHomeDockCompactSummary,
  formatHomeDockSummary,
  formatHomeTrayBadgeLabel,
  homeChildrenAtom,
  homeIdentityAtom,
  homeParentAtom,
  homeThreadIds,
  isHomeThreadChildOfIds,
  matchesAnchoredThread,
  nextHomeDockCompactState,
  normalizeHomeThreadVisualConfig,
  orderHomeThreadChildren,
  parseCachedHomeSummary,
  resolveEffectiveHomeThreadId,
  resolveHomeDisplayLabel,
  resolveHomeDockIndicator,
  serializeCachedHomeSummary,
  splitHomeDockSummaryAccent,
  summarizeHomeDockStatus,
} from "./homeThread.ts";

function makeShell(
  id: string,
  overrides: Partial<EnvironmentThreadShell> = {},
): EnvironmentThreadShell {
  const base: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    title: id,
    pullRequests: [],
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
    updatedAt: "2026-04-10T00:00:00.000Z",
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    runtime: null,
    remoteWorking: false,
    blockedOnThreadWait: false,
    connectionPhase: "connected",
    snoozedUntil: null,
  };
  return { ...base, ...overrides } as EnvironmentThreadShell;
}

describe("Home thread", () => {
  it("inherits only when the user has not explicitly removed the dock", () => {
    expect(resolveEffectiveHomeThreadId(undefined, undefined)).toBeNull();
    expect(resolveEffectiveHomeThreadId(undefined, "  default ")).toBe("default");
    expect(resolveEffectiveHomeThreadId(" ", "default")).toBe("default");
    expect(resolveEffectiveHomeThreadId(" chosen ", "default")).toBe("chosen");
    expect(resolveEffectiveHomeThreadId(null, "default")).toBeNull();
    expect(homeThreadIds(null)).toBeNull();
  });

  it("matches bare ids across environments and scopes user choices to one environment", () => {
    const thread = { id: "task:1", environmentId: EnvironmentId.make("local") };
    const other = { ...thread, environmentId: EnvironmentId.make("remote") };
    const scoped = new Set(["local:task:1"]);
    expect(matchesAnchoredThread(thread, scoped)).toBe(true);
    expect(matchesAnchoredThread(other, scoped)).toBe(false);
    expect(matchesAnchoredThread(other, new Set([thread.id]))).toBe(true);
  });

  it("normalizes optional visual config fields cleanly", () => {
    expect(
      normalizeHomeThreadVisualConfig({
        threadId: " env:home ",
        label: "  HQ ",
        iconSvgPath: " M0 0 L10 10 ",
        iconViewBox: " 0 0 24 24 ",
        iconFillRule: "evenodd",
      }),
    ).toEqual({
      threadId: "env:home",
      label: "HQ",
      iconSvgPath: "M0 0 L10 10",
      iconViewBox: "0 0 24 24",
      iconFillRule: "evenodd",
    });
    expect(
      normalizeHomeThreadVisualConfig({
        iconFillRule: "invalid",
      }).iconFillRule,
    ).toBeNull();
  });

  it("holds Home's identity through a turn, so the layout around every screen does not re-render", () => {
    const registry = AtomRegistry.make();
    try {
      const home = makeShell("home", { title: "Home Thread" });
      const shells = Atom.make<readonly EnvironmentThreadShell[]>([home]);
      const identity = homeIdentityAtom("env-a:home", shells);
      let parentChanges = 0;
      let identityChanges = 0;
      registry.subscribe(homeParentAtom("env-a:home", shells), () => (parentChanges += 1));
      registry.subscribe(identity, () => (identityChanges += 1));
      const turn: ReadonlyArray<Partial<EnvironmentThreadShell>> = [
        { hasPendingApprovals: false, updatedAt: "2026-01-01T00:00:01.000Z" },
        { hasPendingApprovals: true },
        { hasPendingApprovals: false },
        { hasPendingUserInput: true },
        { hasPendingUserInput: false },
        { updatedAt: "2026-01-01T00:00:09.000Z" },
      ];
      for (const change of turn) registry.set(shells, [{ ...home, ...change }]);
      expect({ parentChanges, identityChanges }).toEqual({ parentChanges: 6, identityChanges: 0 });

      registry.set(shells, [{ ...home, title: "Base" }]);
      expect(registry.get(identity)?.title).toBe("Base");
      registry.set(shells, []);
      expect(registry.get(identity)).toBeNull();
    } finally {
      registry.dispose();
    }
  });

  it("uses the configured visual label only for the matching Home thread", () => {
    const home = makeShell("home", { title: "Home Thread" });
    const other = makeShell("other", { title: "Other Thread" });
    const visualConfig = normalizeHomeThreadVisualConfig({
      threadId: "env-a:home",
      label: "HQ",
    });

    expect(resolveHomeDisplayLabel(home, visualConfig)).toBe("HQ");
    expect(resolveHomeDisplayLabel(other, visualConfig)).toBe("Other Thread");
    expect(resolveHomeDisplayLabel(home, normalizeHomeThreadVisualConfig({}))).toBe("Home Thread");
  });

  it("orders Home children with pending approvals first, then input, then running, then recent idle", () => {
    const idleOld = makeShell("idle-old", { updatedAt: "2026-04-10T01:00:00.000Z" });
    const idleNew = makeShell("idle-new", { updatedAt: "2026-04-10T03:00:00.000Z" });
    const running = makeShell("running", {
      remoteWorking: true,
      updatedAt: "2026-04-10T02:00:00.000Z",
    });
    const input = makeShell("input", { hasPendingUserInput: true });
    const approval = makeShell("approval", { hasPendingApprovals: true });

    expect(
      orderHomeThreadChildren([idleOld, running, idleNew, input, approval]).map((t) => t.id),
    ).toEqual(["approval", "input", "running", "idle-new", "idle-old"]);
  });

  it("matches direct and multi-hop Home children by anchored ID before the parent shell hydrates", () => {
    const anchoredIds = new Set(["env-a:home"]);
    const directSubagent = makeShell("sub-1", {
      lineage: {
        parentThreadId: ThreadId.make("home"),
        relationshipToParent: "subagent",
        rootThreadId: ThreadId.make("home"),
      },
    });
    const deepSubagentByRoot = makeShell("sub-deep", {
      lineage: {
        parentThreadId: ThreadId.make("unloaded-mid"),
        relationshipToParent: "subagent",
        rootThreadId: ThreadId.make("home"),
      },
    });
    const delegatedChild = makeShell("del-1", {
      environmentId: EnvironmentId.make("env-b"),
      delegatedFrom: {
        environmentId: EnvironmentId.make("env-a"),
        threadId: ThreadId.make("home"),
        title: "Home",
      },
    });
    const nestedSubagent = makeShell("del-1-sub", {
      environmentId: EnvironmentId.make("env-b"),
      lineage: {
        parentThreadId: ThreadId.make("del-1"),
        relationshipToParent: "subagent",
        rootThreadId: ThreadId.make("del-1"),
      },
    });
    const nestedDelegated = makeShell("del-2", {
      environmentId: EnvironmentId.make("env-c"),
      delegatedFrom: {
        environmentId: EnvironmentId.make("env-b"),
        threadId: ThreadId.make("del-1"),
        title: "Delegated",
      },
    });
    const regularFork = makeShell("fork-1", {
      lineage: {
        parentThreadId: ThreadId.make("home"),
        relationshipToParent: "fork",
        rootThreadId: ThreadId.make("home"),
      },
    });
    const sideChat = makeShell("side-1", {
      lineage: {
        parentThreadId: ThreadId.make("home"),
        relationshipToParent: "subagent",
        rootThreadId: ThreadId.make("home"),
        sideChat: true,
      },
    });
    const archivedChild = makeShell("archived-del", {
      archivedAt: "2026-04-10T01:00:00.000Z",
      delegatedFrom: {
        environmentId: EnvironmentId.make("env-a"),
        threadId: ThreadId.make("home"),
        title: "Home",
      },
    });
    const unrelated = makeShell("normal");

    expect(isHomeThreadChildOfIds(directSubagent, anchoredIds)).toBe(true);
    expect(isHomeThreadChildOfIds(deepSubagentByRoot, anchoredIds)).toBe(true);
    expect(isHomeThreadChildOfIds(delegatedChild, anchoredIds)).toBe(true);
    expect(isHomeThreadChildOfIds(regularFork, anchoredIds)).toBe(false);
    expect(isHomeThreadChildOfIds(sideChat, anchoredIds)).toBe(false);
    expect(isHomeThreadChildOfIds(archivedChild, anchoredIds)).toBe(false);
    expect(isHomeThreadChildOfIds(unrelated, anchoredIds)).toBe(false);

    // Home parent shell is absent from shells (cold load / reconnect hydration).
    const shells = [
      nestedDelegated,
      nestedSubagent,
      directSubagent,
      deepSubagentByRoot,
      delegatedChild,
      regularFork,
      sideChat,
      archivedChild,
      unrelated,
    ];
    expect(collectAnchoredHomeChildren(shells, anchoredIds).map((t) => t.id)).toEqual([
      "sub-1",
      "sub-deep",
      "del-1",
      "del-2",
      "del-1-sub",
    ]);
    expect(excludeAnchoredHomeThreads(shells, anchoredIds).map((t) => t.id)).toEqual([
      "fork-1",
      "side-1",
      "archived-del",
      "normal",
    ]);
    expect(excludeAnchoredHomeThreads([unrelated], anchoredIds)).toEqual([unrelated]);
    expect(excludeAnchoredHomeThreads(shells, null)).toBe(shells);

    const registry = AtomRegistry.make();
    try {
      const shellsAtom = Atom.make<readonly EnvironmentThreadShell[]>(shells);
      const childrenAtom = homeChildrenAtom("env-a:home", shellsAtom);
      expect(registry.get(childrenAtom).map((t) => t.id)).toEqual([
        "sub-1",
        "sub-deep",
        "del-1",
        "del-2",
        "del-1-sub",
      ]);
      expect(registry.get(homeChildrenAtom(null, shellsAtom))).toEqual([]);
    } finally {
      registry.dispose();
    }
  });
});

describe("formatHomeDockSummary", () => {
  it("uses fresh server summary and appends unrepresented live approvals and running counts", () => {
    const parent = makeShell("home");
    const childApproval = makeShell("c1", { hasPendingApprovals: true });
    const childRunning = makeShell("c2", { remoteWorking: true });

    expect(
      formatHomeDockSummary({
        serverSummary: {
          summary: "2 urgent · 6 waiting",
          observedAt: "2026-04-10T11:55:00.000Z",
          stale: false,
          counts: { urgent: 2, waiting: 6 },
        },
        parent,
        children: [childApproval, childRunning],
      }),
    ).toBe("2 urgent · 6 waiting · 1 approval waiting · 1 running");

    // Does not duplicate counts already represented by the server summary.
    expect(
      formatHomeDockSummary({
        serverSummary: {
          summary: "1 approval · 2 running",
          observedAt: "2026-04-10T11:55:00.000Z",
          stale: false,
          counts: { pendingApprovals: 1, running: 2 },
        },
        parent,
        children: [childApproval, childRunning],
      }),
    ).toBe("1 approval · 2 running");
  });

  it("falls back to live client status when server summary is absent or stale", () => {
    const idleParent = makeShell("home");
    const workingParent = makeShell("home", { remoteWorking: true });
    const runningA = makeShell("r1", { remoteWorking: true });
    const runningB = makeShell("r2", { remoteWorking: true });
    const approvalChild = makeShell("a1", { hasPendingApprovals: true });

    expect(
      formatHomeDockSummary({
        serverSummary: {
          summary: "Old headline",
          observedAt: "2026-04-10T01:00:00.000Z",
          stale: true,
        },
        parent: idleParent,
        children: [approvalChild, runningA, runningB],
      }),
    ).toBe("1 approval waiting · 2 running");

    expect(
      formatHomeDockSummary({
        serverSummary: null,
        parent: workingParent,
        children: [runningA, runningB],
      }),
    ).toBe("Working · 2 running");

    expect(
      formatHomeDockSummary({
        serverSummary: null,
        parent: idleParent,
        children: [runningA, runningB],
      }),
    ).toBe("2 running");

    expect(
      formatHomeDockSummary({
        serverSummary: null,
        parent: idleParent,
        children: [],
      }),
    ).toBe("All clear");
  });

  it("splits urgent/approval prefixes, formats compact summary, child tray status, and scroll hysteresis", () => {
    expect(splitHomeDockSummaryAccent("2 urgent · AWS CAPTCHA, Buyback cap")).toEqual({
      accentPrefix: "2 urgent",
      rest: " · AWS CAPTCHA, Buyback cap",
    });
    expect(splitHomeDockSummaryAccent("1 approval waiting · 2 running")).toEqual({
      accentPrefix: "1 approval waiting",
      rest: " · 2 running",
    });
    expect(splitHomeDockSummaryAccent("1 waiting for input")).toEqual({
      accentPrefix: "1 waiting for input",
      rest: "",
    });
    const spanish = ((message: string) =>
      mSource(message).replace("2 urgent", "Urgentes: 2")) as typeof mSource;
    expect(splitHomeDockSummaryAccent("Urgentes: 2 · 1 en curso", spanish)).toEqual({
      accentPrefix: "Urgentes: 2",
      rest: " · 1 en curso",
    });
    expect(splitHomeDockSummaryAccent("16 waiting")).toEqual({
      accentPrefix: null,
      rest: "16 waiting",
    });
    expect(splitHomeDockSummaryAccent("All clear · 2 running")).toEqual({
      accentPrefix: null,
      rest: "All clear · 2 running",
    });
    expect(formatHomeDockCompactSummary("2 urgent · AWS CAPTCHA, Buyback cap")).toBe("2 urgent");
    expect(formatHomeDockCompactSummary("All clear")).toBe("All clear");

    const nowMs = Date.parse("2026-04-10T01:03:00.000Z");
    const running = makeShell("r1", {
      remoteWorking: true,
      updatedAt: "2026-04-10T01:02:00.000Z",
    });
    const waiting = makeShell("w1", {
      hasPendingApprovals: true,
      updatedAt: "2026-04-10T01:01:00.000Z",
    });
    const done = makeShell("d1", {
      updatedAt: "2026-04-10T01:00:00.000Z",
    });
    expect(formatHomeChildTrayStatus(running, nowMs)).toEqual({
      state: "running",
      label: "Running · 1m",
    });
    expect(formatHomeChildTrayStatus(waiting, nowMs)).toEqual({
      state: "waiting",
      label: "Waiting · 2m",
    });
    expect(formatHomeChildTrayStatus(done, nowMs)).toEqual({
      state: "done",
      label: "Done · 3m",
    });

    const summary = summarizeHomeDockStatus(makeShell("home"), [running, done]);
    expect(formatHomeTrayBadgeLabel(summary)).toBe("2 agents");

    expect(nextHomeDockCompactState(false, 20)).toBe(false);
    expect(nextHomeDockCompactState(false, 32)).toBe(true);
    expect(nextHomeDockCompactState(true, 16)).toBe(true);
    expect(nextHomeDockCompactState(true, 4)).toBe(false);
  });

  it("distinguishes idle, working, unread, and attention Home dock indicators without false positives", () => {
    const readParent = makeShell("home", {
      lastVisitedAt: "2026-04-10T02:00:00.000Z",
      latestRun: {
        runId: "run-1" as never,
        assistantMessageId: null,
        status: "completed",
        requestedAt: "2026-04-10T01:58:00.000Z",
        startedAt: "2026-04-10T01:58:00.000Z",
        completedAt: "2026-04-10T01:59:00.000Z",
      },
    });
    expect(resolveHomeDockIndicator(summarizeHomeDockStatus(readParent, []))).toBe("idle");

    const unreadParent = makeShell("home", {
      lastVisitedAt: "2026-04-10T02:00:00.000Z",
      latestRun: {
        runId: "run-2" as never,
        assistantMessageId: null,
        status: "completed",
        requestedAt: "2026-04-10T02:04:00.000Z",
        startedAt: "2026-04-10T02:04:00.000Z",
        completedAt: "2026-04-10T02:05:00.000Z",
      },
    });
    const unreadStatus = summarizeHomeDockStatus(unreadParent, []);
    expect(unreadStatus.parentUnread).toBe(true);
    expect(resolveHomeDockIndicator(unreadStatus)).toBe("unread");
    expect(resolveHomeDockIndicator(unreadStatus, { selected: true })).toBe("idle");

    const quietScheduled = makeShell("home", {
      ...unreadParent,
      source: { latestRunQuiet: true } as EnvironmentThreadShell["source"],
    });
    expect(resolveHomeDockIndicator(summarizeHomeDockStatus(quietScheduled, []))).toBe("idle");

    const backgroundWake = makeShell("home", {
      ...unreadParent,
      source: { latestRunBackgroundWake: true } as EnvironmentThreadShell["source"],
    });
    expect(resolveHomeDockIndicator(summarizeHomeDockStatus(backgroundWake, []))).toBe("idle");

    const workingParent = makeShell("home", { remoteWorking: true });
    expect(resolveHomeDockIndicator(summarizeHomeDockStatus(workingParent, []))).toBe("working");

    const runningChild = makeShell("c1", { remoteWorking: true });
    expect(resolveHomeDockIndicator(summarizeHomeDockStatus(readParent, [runningChild]))).toBe(
      "working",
    );

    const approvalChild = makeShell("c2", { hasPendingApprovals: true });
    expect(
      resolveHomeDockIndicator(summarizeHomeDockStatus(readParent, [approvalChild]), {
        selected: true,
      }),
    ).toBe("attention");
  });

  it("caches fresh home summaries and expires or drops stale payloads", () => {
    const nowMs = Date.parse("2026-04-10T12:00:00.000Z");
    const fresh = {
      summary: "2 urgent · 6 waiting",
      observedAt: "2026-04-10T11:55:00.000Z",
      stale: false,
      counts: { urgent: 2, waiting: 6 },
    };
    const serialized = serializeCachedHomeSummary(fresh, nowMs);
    expect(serialized).not.toBeNull();
    expect(parseCachedHomeSummary(serialized, nowMs + 10 * 60_000)).toEqual(fresh);
    expect(parseCachedHomeSummary(serialized, nowMs + 31 * 60_000)).toBeNull();
    expect(serializeCachedHomeSummary({ ...fresh, stale: true }, nowMs)).toBeNull();
    expect(serializeCachedHomeSummary({ ...fresh, summary: null }, nowMs)).toBeNull();
    expect(parseCachedHomeSummary("{not-json", nowMs)).toBeNull();
  });
});
