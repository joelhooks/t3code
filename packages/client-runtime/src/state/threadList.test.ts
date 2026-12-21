import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentThreadShell } from "./models.ts";
import { homeThreadChildren } from "../cartridges/homeThread.ts";
import { threadKey } from "./entities.ts";
import { buildThreadListItems, partitionThreadList } from "./threadList.ts";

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
    const child = {
      ...shell("child", null),
      delegatedFrom: {
        environmentId: active.environmentId,
        threadId: ThreadId.make("home"),
        title: "Home",
      },
    };
    const delegatedUnderParent = new Set([
      threadKey({ environmentId: child.environmentId, threadId: child.id }),
    ]);
    for (const state of [
      {},
      { pinnedAt: now },
      { remoteWorking: true },
      { snoozedAt: now, snoozedUntil: "2026-04-11T12:00:00.000Z" },
      { settledOverride: "settled" as const },
    ]) {
      const home = { ...shell("home", null), group, ...state };
      const input = {
        threads: [working, active, pinned, child, home],
        delegatedUnderParent,
        now,
        workingShelfEnabled: true,
        anchoredThreadIds: new Set(["home"]),
        isWorking: (thread: EnvironmentThreadShell) =>
          thread === working || thread.remoteWorking === true,
      };
      const list = partitionThreadList(input);
      expect(list.anchoredThreads).toEqual([home]);
      expect(list.searchableThreads).toEqual([home, pinned, active, working]);
      expect(list.workingThreads).toEqual([working]);
      expect(homeThreadChildren(home, input.threads)).toEqual([child]);
      const layout = buildThreadListItems({
        ...input,
        environmentId: null,
        searchQuery: "",
        homeThreadShells: input.threads,
      });
      expect(layout.items.slice(0, 2)).toMatchObject([
        { anchored: true, thread: home },
        { homeChild: true, thread: child },
      ]);
      expect(
        partitionThreadList({ ...input, scopedProjectKeys: new Set(["env-a:other"]) })
          .anchoredThreads,
      ).toEqual([]);
    }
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
