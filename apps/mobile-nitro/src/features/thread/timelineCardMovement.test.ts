import { lastOfferedHtmlCardIndex } from "@t3tools/client-runtime/html-card-actions";
import { expect, it, vi } from "vite-plus/test";
import { createTimelineCardMovement } from "./timelineCardMovement.ts";

it("keeps a stationary offer usable during snapshots and live text below it, until the list follows the end", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  let pinned = false;
  const movement = createTimelineCardMovement(() => pinned);
  const unsubscribe = movement.subscribe(() => {});
  try {
    const offer = { attachmentId: "page" };
    const rows = [
      { key: "above" },
      { key: "card", render: offer },
      { key: "below" },
      { key: "plain", render: { attachmentId: "other" } },
    ];
    const last = lastOfferedHtmlCardIndex(rows, [offer], (row) => row.render?.attachmentId);
    expect(last).toBe(1);
    movement.updateRows(rows, last, 0);
    vi.advanceTimersByTime(500);
    movement.updateRows(rows, last, 2);
    movement.textChanged("below");
    movement.updateRows(rows.slice(0, 3), last, -1);
    expect(movement.blocked()).toBe(false);
    const blocks = (change: () => void) => {
      change();
      vi.advanceTimersByTime(499);
      expect(movement.blocked()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(movement.blocked()).toBe(false);
    };
    blocks(() => movement.textChanged("above"));
    blocks(() => movement.updateRows(rows, last, 1));
    pinned = true;
    blocks(() => movement.textChanged("below"));
    blocks(() => movement.updateRows(rows, last, 2));
  } finally {
    unsubscribe();
    vi.useRealTimers();
  }
});
