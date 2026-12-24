import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  computeThreadMoveAvailability,
  createThreadMovePlanner,
  type OrderRow,
  findThreadDragSource,
  threadDragDisabled,
  threadDropDestination,
} from "./threadOrder";

function makeRow(id: string, environmentId: string, key: string | null, pinned: boolean): OrderRow {
  return {
    id: id as OrderRow["id"],
    environmentId: environmentId as OrderRow["environmentId"],
    pinOrderKey: pinned ? key : null,
    activeOrderKey: pinned ? null : key,
    createdAt: "2026-01-01T00:00:00.000Z",
    unsettledAt: "2026-01-01T00:00:00.000Z",
    pinnedAt: pinned ? "2026-01-01T00:00:00.000Z" : null,
  };
}

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const KEY_POOL = [
  "a",
  "b",
  "ba",
  "bb",
  "c",
  "d",
  "ca",
  "cb",
  "da",
  "db",
  "e",
  "f",
  "g",
  "h",
  "i",
  "j",
  "k",
  "l",
  "m",
  "n",
  "o",
  "p",
  "q",
  "r",
  "s",
  "t",
  "u",
  "v",
  "w",
  "x",
  "y",
  "z",
  null,
];

function referenceAvailability(
  ordered: readonly OrderRow[],
  allThreads: readonly OrderRow[],
  writable: ReadonlySet<EnvironmentId>,
) {
  const planner = createThreadMovePlanner({
    ordered,
    allThreads,
    section: "pinned",
    reorderableEnvironmentIds: writable,
  });
  const answers = new Map<string, { canMoveUp: boolean; canMoveDown: boolean }>();
  for (const row of ordered) {
    const movedId = `${row.environmentId}:${row.id}`;
    answers.set(movedId, {
      canMoveUp: planner(movedId, "up") !== null,
      canMoveDown: planner(movedId, "down") !== null,
    });
  }
  return answers;
}

function randomCase(rng: () => number) {
  const rowCount = 1 + Math.floor(rng() * 9);
  const rows: OrderRow[] = [];
  let group: OrderRow["group"];
  for (let index = 0; index < rowCount; index += 1) {
    const environment = rng() < 0.75 ? "env-w" : "env-x";
    const key = KEY_POOL[Math.floor(rng() * KEY_POOL.length)] ?? null;
    const id = rng() < 0.4 ? `t:${index}` : `t${index}`;
    // The list keeps a group's members together, so groups arrive as contiguous runs.
    const roll = rng();
    if (roll < 0.3) group = { id: `g${index}`, name: `Group ${index}` };
    else if (roll < 0.6) group = undefined;
    const row = makeRow(id, environment, key, true);
    rows.push(group ? { ...row, group } : row);
  }
  const hidden: OrderRow[] = [];
  const hiddenCount = Math.floor(rng() * 4);
  for (let index = 0; index < hiddenCount; index += 1) {
    const key = KEY_POOL[Math.floor(rng() * KEY_POOL.length)] ?? null;
    const id = rng() < 0.4 ? `h:${index}` : `h${index}`;
    hidden.push(makeRow(id, rng() < 0.75 ? "env-w" : "env-x", key, true));
  }
  return { ordered: rows, allThreads: [...rows, ...hidden] };
}

const WRITABLE = new Set<EnvironmentId>(["env-w" as EnvironmentId]);

describe("computeThreadMoveAvailability matches the reference planner", () => {
  it("agrees across randomized sections (keys, holes, non-writable rows, hidden keys, groups)", () => {
    for (let seed = 1; seed <= 4_000; seed += 1) {
      const rng = makeRng(seed);
      const { ordered, allThreads } = randomCase(rng);
      const batch = computeThreadMoveAvailability({
        ordered,
        allThreads,
        section: "pinned",
        reorderableEnvironmentIds: WRITABLE,
      });
      const reference = referenceAvailability(ordered, allThreads, WRITABLE);
      for (const [id, answer] of reference) {
        expect(
          batch.get(id) ?? { canMoveUp: false, canMoveDown: false },
          `seed ${seed} row ${id} ordered=${ordered
            .map((row) => `${row.id}:${row.pinOrderKey ?? "-"}:${row.environmentId}`)
            .join(",")}`,
        ).toEqual(answer);
      }
    }
  });

  it("locks every row while a pending reorder is in flight", () => {
    const rows = [makeRow("t0", "env-w", "a", true), makeRow("t1", "env-w", "c", true)];
    const pending = {
      section: "pinned" as const,
      orderedIds: ["env-w:t1", "env-w:t0"],
      before: new Map(),
      assignments: new Map(),
      confirmed: new Set<string>(),
      commandsComplete: false,
    };
    const batch = computeThreadMoveAvailability({
      ordered: rows,
      section: "pinned",
      reorderableEnvironmentIds: WRITABLE,
      pendingOrder: pending,
    });
    expect(batch.size).toBe(0);
  });
});

describe("Arrange threads", () => {
  it("unlocks each handle as its own replay completes while keeping busy and offline rows locked", () => {
    const first = EnvironmentId.make("first");
    const second = EnvironmentId.make("second");
    const connected = new Set([first, second]);
    const initial = {
      holdingRows: connected,
      dropBusy: false,
      pendingOrder: null,
      listEnvironments: {
        pinReorderEnvironmentIds: connected,
        activeReorderEnvironmentIds: connected,
      },
    };
    expect(threadDragDisabled(first, initial)).toBe(true);
    const resumed = { ...initial, holdingRows: new Set([second]) };
    expect(threadDragDisabled(first, resumed)).toBe(false);
    expect(threadDragDisabled(second, resumed)).toBe(true);
    expect(threadDragDisabled(first, { ...resumed, dropBusy: true })).toBe(true);
    expect(threadDragDisabled(EnvironmentId.make("offline"), resumed)).toBe(true);
  });

  it("follows the scoped source through row changes until it disappears or changes sections", () => {
    const source = { key: "one:t", section: "active", offset: 50 } as const;
    const other = { key: "two:t", section: "active", offset: 50 } as const;
    const shifted = { ...source, offset: 100 };
    const moved = { ...source, section: "pinned" } as const;
    expect(findThreadDragSource([other, shifted], source.key, "active")).toBe(shifted);
    expect(findThreadDragSource([other], source.key, "active")).toBeUndefined();
    expect(findThreadDragSource([other, moved], source.key, "active")).toBeUndefined();
  });

  it("auto-sorts Active without blocking moves between sections or a pinned reorder", () => {
    const pinned = [makeRow("p1", "env-w", "a", true), makeRow("p2", "env-w", "c", true)];
    const active = [makeRow("a1", "env-w", "a", false), makeRow("a2", "env-w", "c", false)];
    const planner = (section: "pinned" | "active") =>
      createThreadMovePlanner({
        section,
        ordered: section === "pinned" ? pinned : active,
        allThreads: [...pinned, ...active],
        reorderableEnvironmentIds: WRITABLE,
      });
    const drop = {
      planners: { pinned: planner("pinned"), active: planner("active") },
      source: "active",
      key: "env-w:a2",
      configLoaded: true,
      activeAutoSorted: true,
      candidate: { section: "active", targetId: "env-w:a1", placement: "before" },
    } as const;
    expect(threadDropDestination(drop)).toBeNull();
    expect(threadDropDestination({ ...drop, activeAutoSorted: false })).toEqual(drop.candidate);
    const fromPinned = { ...drop, source: "pinned", key: "env-w:p2" } as const;
    expect(threadDropDestination(fromPinned)).toEqual({
      section: "active",
      targetId: null,
      placement: "before",
    });
    const pin = { section: "pinned", targetId: "env-w:p1", placement: "before" } as const;
    expect(threadDropDestination({ ...drop, candidate: pin })).toEqual(pin);
    expect(threadDropDestination({ ...fromPinned, candidate: pin })).toEqual(pin);
  });
});
