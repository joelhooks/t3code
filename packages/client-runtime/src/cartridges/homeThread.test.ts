import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentThreadShell } from "../state/models.ts";
import {
  formatHomeDockSummary,
  homeThreadIds,
  matchesAnchoredThread,
  normalizeHomeThreadVisualConfig,
  orderHomeThreadChildren,
  resolveEffectiveHomeThreadId,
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
});
