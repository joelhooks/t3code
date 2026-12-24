import type {
  PortfolioQuotaProvider,
  PortfolioSnapshotResponse,
  PortfolioWorkstream,
} from "@t3tools/contracts/portfolio";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyQuotaPace,
  parseCachedPortfolio,
  serializeCachedPortfolio,
  sortPortfolioWorkstreams,
} from "./portfolio.ts";

function workstream(id: string, overrides: Partial<PortfolioWorkstream> = {}): PortfolioWorkstream {
  return {
    id,
    name: id,
    status: "active",
    runningCount: 0,
    openCount: 0,
    managers: [],
    shipped7d: [],
    modelMix: [],
    milestones: [],
    ...overrides,
  };
}

const provider: PortfolioQuotaProvider = {
  id: "provider-a",
  label: "Provider A",
  percentLeft: 60,
  paceMultiplier: 0.5,
  burn6h: [],
  clearsReset: true,
};

describe("portfolio cartridge", () => {
  it("orders workstreams by status, running work, then priority without mutating input", () => {
    const input = [
      workstream("done", { status: "done", priority: 1 }),
      workstream("paused", { status: "paused", priority: 2 }),
      workstream("unranked", { priority: null }),
      workstream("also-unranked"),
      workstream("idle", { priority: 3 }),
      workstream("blocked", { status: "blocked", priority: 1 }),
      workstream("running-9", { priority: 9, runningCount: 2 }),
      workstream("running-4", { priority: 4, runningCount: 1 }),
    ];
    const before = input.map(({ id }) => id);
    expect(sortPortfolioWorkstreams(input).map(({ id }) => id)).toEqual([
      "running-4",
      "running-9",
      "idle",
      "unranked",
      "also-unranked",
      "blocked",
      "paused",
      "done",
    ]);
    expect(input.map(({ id }) => id)).toEqual(before);
  });

  it.each([
    ["idle on a low balance", { percentLeft: 10, paceMultiplier: 0 }, "safe"],
    ["unknown pace that clears", { paceMultiplier: null }, "safe"],
    ["close to budget", { paceMultiplier: 0.95 }, "tight"],
    ["runs dry before the reset", { paceMultiplier: 4.1, clearsReset: false }, "burning"],
    ["already empty", { percentLeft: 0, paceMultiplier: 0 }, "burning"],
  ] as const)("classifies quota pace: %s", (_name, overrides, expected) => {
    expect(classifyQuotaPace({ ...provider, ...overrides })).toBe(expected);
  });

  it("round-trips fresh snapshots and rejects expired, stale, empty and corrupt caches", () => {
    const nowMs = Date.parse("2026-04-10T12:00:00.000Z");
    const fresh: PortfolioSnapshotResponse = {
      workstreams: [workstream("one", { priority: 1 })],
      providers: [provider],
      observedAt: "2026-04-10T11:55:00.000Z",
      stale: false,
      headline: "On track",
    };
    const serialized = serializeCachedPortfolio(fresh, nowMs);
    expect(parseCachedPortfolio(serialized, nowMs + 10 * 60_000)).toEqual(fresh);
    expect(parseCachedPortfolio(serialized, nowMs + 31 * 60_000)).toBeNull();
    expect(parseCachedPortfolio(serialized, nowMs - 1)).toBeNull();
    expect(serializeCachedPortfolio({ ...fresh, stale: true }, nowMs)).toBeNull();
    expect(
      serializeCachedPortfolio({ ...fresh, workstreams: [], providers: [] }, nowMs),
    ).toBeNull();
    expect(parseCachedPortfolio("{not-json", nowMs)).toBeNull();
    expect(parseCachedPortfolio(null, nowMs)).toBeNull();
  });
});
