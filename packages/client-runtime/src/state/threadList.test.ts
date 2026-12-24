import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentThreadShell } from "./models.ts";
import { partitionThreadList, buildThreadListItems } from "./threadList.ts";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { homeThreadChildren } from "../cartridges/homeThread.ts";

function shell(id: string, snoozedUntil: string | null): EnvironmentThreadShell {
  const thread: Partial<EnvironmentThreadShell> = {
    id: ThreadId.make(id),
    environmentId: EnvironmentId.make("env-a"),
    projectId: ProjectId.make("project-a"),
    title: id,
    pullRequests: [],
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
    updatedAt: "2026-04-10T00:00:00.000Z",
    archivedAt: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ThreadId.make(id) },
    snoozedUntil,
  };
  return thread as EnvironmentThreadShell;
}

describe("partitionThreadList", () => {
  it("keeps Home above every shelf, searchable once and out of its group as work changes", () => {
    const now = "2026-04-10T12:00:00.000Z";
    const pinned = { ...shell("pin", null), pinnedAt: now };
    const working = shell("working", null);
    const group = { id: "group", name: "Group" };
    const active = { ...shell("active", null), group };
    const delegatedChild = {
      ...shell("child", null),
      remoteWorking: true,
      delegatedFrom: {
        environmentId: active.environmentId,
        threadId: ThreadId.make("home"),
        title: "Home",
      },
    };
    const subagentChild = {
      ...shell("subagent-child", null),
      remoteWorking: true,
      lineage: {
        parentThreadId: ThreadId.make("home"),
        relationshipToParent: "subagent" as const,
        rootThreadId: ThreadId.make("home"),
      },
    };
    for (const state of [
      {},
      { pinnedAt: now },
      { remoteWorking: true },
      { snoozedAt: now, snoozedUntil: "2026-04-11T12:00:00.000Z" },
      { settledOverride: "settled" as const },
    ]) {
      const home = { ...shell("home", null), group, ...state };
      const input = {
        threads: [working, active, pinned, delegatedChild, subagentChild, home],
        now,
        workingShelfEnabled: true,
        anchoredThreadIds: new Set(["home"]),
        isWorking: (thread: EnvironmentThreadShell) =>
          thread === working || thread.remoteWorking === true,
      };
      const list = partitionThreadList(input);
      expect(list.anchoredThreads).toEqual([home]);
      expect(list.anchoredChildren).toEqual([delegatedChild, subagentChild]);
      expect(list.workingThreads).toEqual([working]);
      expect(list.pinnedThreads).toEqual([pinned]);
      expect(list.activeThreads).toEqual([active]);
      expect(list.searchableThreads).toEqual([
        home,
        delegatedChild,
        subagentChild,
        pinned,
        active,
        working,
      ]);
      expect(homeThreadChildren(home, input.threads)).toEqual([delegatedChild, subagentChild]);
      const layout = buildThreadListItems({
        ...input,
        environmentId: null,
        searchQuery: "",
        homeThreadShells: input.threads,
      });
      // Home and Home's children are excluded from scrollable list items and exposed for the fixed dock.
      expect(layout.anchoredThreads).toEqual([home]);
      expect(layout.anchoredChildren).toEqual([delegatedChild, subagentChild]);
      expect(layout.items.map((item) => item.thread.id)).toEqual(["pin", "active"]);
      // Anchored Home stays resolved even when a project scope filter excludes Home's project.
      expect(
        partitionThreadList({ ...input, scopedProjectKeys: new Set(["env-a:other"]) })
          .anchoredThreads,
      ).toEqual([home]);
    }
  });

  it("excludes Home children and multi-hop descendants before the Home parent shell hydrates", () => {
    const now = "2026-04-10T12:00:00.000Z";
    const normal = shell("normal", null);
    const activeDelegated = {
      ...shell("delegated-active", null),
      environmentId: EnvironmentId.make("env-b"),
      delegatedFrom: {
        environmentId: EnvironmentId.make("env-a"),
        threadId: ThreadId.make("home"),
        title: "Home",
      },
    };
    const workingDelegated = {
      ...shell("delegated-working", null),
      environmentId: EnvironmentId.make("env-b"),
      remoteWorking: true,
      delegatedFrom: {
        environmentId: EnvironmentId.make("env-a"),
        threadId: ThreadId.make("home"),
        title: "Home",
      },
    };
    const pinnedDelegated = {
      ...shell("delegated-pinned", null),
      pinnedAt: now,
      delegatedFrom: {
        environmentId: EnvironmentId.make("env-a"),
        threadId: ThreadId.make("home"),
        title: "Home",
      },
    };
    const snoozedDelegated = {
      ...shell("delegated-snoozed", "2026-04-11T12:00:00.000Z"),
      snoozedAt: now,
      delegatedFrom: {
        environmentId: EnvironmentId.make("env-a"),
        threadId: ThreadId.make("home"),
        title: "Home",
      },
    };
    const settledDelegated = {
      ...shell("delegated-settled", null),
      settledOverride: "settled" as const,
      delegatedFrom: {
        environmentId: EnvironmentId.make("env-a"),
        threadId: ThreadId.make("home"),
        title: "Home",
      },
    };
    const subagentByRoot = {
      ...shell("subagent-root", null),
      remoteWorking: true,
      lineage: {
        parentThreadId: ThreadId.make("missing-parent"),
        relationshipToParent: "subagent" as const,
        rootThreadId: ThreadId.make("home"),
      },
    };
    const nestedDelegated = {
      ...shell("nested-delegated", null),
      environmentId: EnvironmentId.make("env-c"),
      delegatedFrom: {
        environmentId: EnvironmentId.make("env-b"),
        threadId: ThreadId.make("delegated-active"),
        title: "Delegated Active",
      },
    };
    const nestedSubagent = {
      ...shell("nested-subagent", null),
      environmentId: EnvironmentId.make("env-b"),
      lineage: {
        parentThreadId: ThreadId.make("delegated-active"),
        relationshipToParent: "subagent" as const,
        rootThreadId: ThreadId.make("delegated-active"),
      },
    };

    const threads = [
      normal,
      activeDelegated,
      workingDelegated,
      pinnedDelegated,
      snoozedDelegated,
      settledDelegated,
      subagentByRoot,
      nestedDelegated,
      nestedSubagent,
    ];
    const partition = partitionThreadList({
      threads,
      now,
      workingShelfEnabled: true,
      anchoredThreadIds: new Set(["env-a:home"]),
      delegatedUnderParent: new Set(),
      isWorking: (thread) => thread.remoteWorking === true,
    });

    expect(partition.anchoredThreads).toEqual([]);
    expect(partition.activeThreads).toEqual([normal]);
    expect(partition.workingThreads).toEqual([]);
    expect(partition.pinnedThreads).toEqual([]);
    expect(partition.snoozedThreads).toEqual([]);
    expect(partition.settledThreads).toEqual([]);
    expect(partition.anchoredChildren.map((thread) => thread.id)).toEqual([
      "delegated-active",
      "delegated-working",
      "delegated-pinned",
      "delegated-snoozed",
      "delegated-settled",
      "subagent-root",
      "nested-delegated",
      "nested-subagent",
    ]);

    const layout = buildThreadListItems({
      threads,
      homeThreadShells: [activeDelegated, subagentByRoot],
      anchoredThreadIds: new Set(["env-a:home"]),
      delegatedUnderParent: new Set(),
      environmentId: null,
      searchQuery: "",
      now,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.remoteWorking === true,
    });
    expect(layout.anchoredThreads).toEqual([]);
    expect(layout.anchoredChildren?.map((thread) => thread.id)).toEqual([
      "delegated-active",
      "delegated-working",
      "delegated-pinned",
      "delegated-snoozed",
      "delegated-settled",
      "subagent-root",
      "nested-delegated",
      "nested-subagent",
    ]);
    expect(layout.items.map((item) => item.thread.id)).toEqual(["normal"]);
    expect(layout.workingCount).toBe(0);
    expect(layout.snoozedCount).toBe(0);
    expect(layout.settledCount).toBe(0);
  });

  it("leaves classification unchanged without a configured Home", () => {
    const input = { threads: [shell("normal", null)], now: "2026-04-10T12:00:00.000Z" };
    const ordinary = partitionThreadList(input);
    expect(ordinary.anchoredThreads).toEqual([]);
    expect(ordinary.activeThreads).toEqual(input.threads);
    expect(partitionThreadList({ ...input, anchoredThreadIds: new Set() })).toEqual(ordinary);
  });

  it("orders snoozed threads by wake time, missing or invalid wakes first, ties in input order", () => {
    const partition = partitionThreadList({
      threads: [
        shell("late", "2026-04-12T09:00:00.000Z"),
        shell("tie-a", "2026-04-11T09:00:00.000Z"),
        shell("invalid", "not a date"),
        shell("early", "2026-04-10T13:00:00.000Z"),
        shell("tie-b", "2026-04-11T09:00:00.000Z"),
        shell("missing", null),
      ],
      now: "2026-04-10T12:00:00.000Z",
      overrideThread: (thread) => ({ section: "snoozed", thread }),
    });

    expect(partition.snoozedThreads.map((thread) => thread.id)).toEqual([
      "invalid",
      "missing",
      "early",
      "tie-a",
      "tie-b",
      "late",
    ]);
  });
});
