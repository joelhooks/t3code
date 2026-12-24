import type { PortfolioWorkstream } from "@t3tools/contracts/portfolio";
import { describe, expect, it } from "vite-plus/test";

import {
  burnGeometry,
  hasPortfolio,
  managerThreads,
  portfolioLayout,
  projectRanks,
  shippedBars,
} from "./portfolioPresentation";

function project(id: string, priority?: number | null): PortfolioWorkstream {
  return {
    id,
    name: id,
    status: "active",
    ...(priority === undefined ? {} : { priority }),
    runningCount: 0,
    openCount: 0,
    managers: [],
    shipped7d: [],
    modelMix: [],
    milestones: [],
  };
}

describe("portfolio presentation", () => {
  it("shows nothing for an environment without a portfolio feed", () => {
    const empty = { workstreams: [], providers: [], observedAt: null, stale: false };
    expect(hasPortfolio(null)).toBe(false);
    expect(hasPortfolio(empty)).toBe(false);
    expect(hasPortfolio({ ...empty, workstreams: [project("a")] })).toBe(true);
  });

  it.each([
    ["folded", 390, true, false, false],
    ["one point short", 679, true, false, true],
    ["narrowest split", 680, true, true, false],
    ["unfolded", 820, true, true, true],
    ["quota only", 820, false, false, true],
  ])("lays out %s", (_name, paneWidth, hasProjects, twoColumns, table) => {
    const contentWidth = paneWidth - 40;
    const layout = portfolioLayout({ contentWidth, hasProjects });
    expect(layout).toMatchObject({ twoColumns, table });
    expect(layout.projectsWidth).toBeLessThanOrEqual(contentWidth);
    expect(layout.burnWidth).toBeGreaterThan(0);
    expect(layout.burnWidth).toBeLessThan(contentWidth);
  });

  it("ranks by standing priority only when every project has one", () => {
    expect(projectRanks([project("a", 1), project("b", 9)])).toEqual([1, 9]);
    expect(projectRanks([project("a", 2), project("b", null), project("c")])).toEqual([1, 2, 3]);
  });

  it("offers only managers that have a thread to open", () => {
    expect(
      managerThreads([
        { label: "No thread", threadId: null },
        { label: "Here", threadId: "thread-1" },
        { label: "Elsewhere", threadId: "thread-2", environmentId: "env-2" },
      ]),
    ).toEqual([
      { label: "Here", threadId: "thread-1", environmentId: null },
      { label: "Elsewhere", threadId: "thread-2", environmentId: "env-2" },
    ]);
  });

  it("draws burn above the target line only when it is over budget", () => {
    const over = burnGeometry([0.5, 2.1], 100, 30, 4);
    const under = burnGeometry([0.5, 0.6], 100, 30, 4);
    expect(over.end?.y).toBeLessThan(over.targetY);
    expect(under.end?.y).toBeGreaterThan(under.targetY);
    expect(burnGeometry([], 100, 30, 4)).toMatchObject({ path: null, end: null });
    expect(burnGeometry([1], 100, 30, 4)).toMatchObject({ path: null, end: { x: 96 } });
  });

  it("thins a long burn series and still ends on its latest sample", () => {
    const samples = [...Array.from({ length: 359 }, () => 0.5), 3];
    const { path, end } = burnGeometry(samples, 100, 30, 4);
    expect(path?.match(/C/gu)).toHaveLength(23);
    expect(end).toEqual({ x: 96, y: 4 });
  });

  it("keeps a day with no ships visible and scales the rest to the best day", () => {
    const bars = shippedBars([0, 5, 10], 34, 20);
    expect(bars.map(({ height, empty }) => ({ height, empty }))).toEqual([
      { height: 1, empty: true },
      { height: 10, empty: false },
      { height: 20, empty: false },
    ]);
    expect(shippedBars([], 34, 20)).toEqual([]);
  });
});
