import { THREAD_WORK_ROW_MIN_HEIGHT } from "../../lib/layout";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";

// Content-driven rows must be measured by LegendList: returning a fixed size
// makes the list skip native measurement entirely.
const TURN_FOLD_HEIGHT = 42;
const WORK_GROUP_TOGGLE_HEIGHT = THREAD_WORK_ROW_MIN_HEIGHT;

export const HTML_ROW_BOTTOM_MARGIN = 8;
export const HTML_ACTION_ROW_HEIGHT = 32;

type Card = { readonly attachmentId: string };

export function htmlCardBarIds(
  offers: readonly Card[] | undefined,
  answers: readonly Card[] | undefined,
  queued: readonly { readonly htmlCardAction?: Card | undefined }[],
) {
  const ids = new Set<string>();
  for (const card of offers ?? []) ids.add(card.attachmentId);
  for (const card of answers ?? []) ids.add(card.attachmentId);
  for (const message of queued) {
    if (message.htmlCardAction) ids.add(message.htmlCardAction.attachmentId);
  }
  return ids;
}

export function htmlRenderRowHeight(
  render: Card,
  frameHeight: number,
  barIds: ReadonlySet<string>,
) {
  return barIds.has(render.attachmentId)
    ? undefined
    : HTML_ACTION_ROW_HEIGHT + frameHeight + HTML_ROW_BOTTOM_MARGIN;
}

export function rowsChangedThroughCard(
  previous: readonly { readonly id: string }[],
  next: readonly { readonly id: string }[],
  lastOfferedIndex: number,
) {
  for (let i = 0; i <= lastOfferedIndex; i++) {
    if (previous[i]?.id !== next[i]?.id) return true;
  }
  return false;
}

export function resolveThreadFeedFixedItemSize(
  entryType: ThreadFeedEntry["type"],
): number | undefined {
  switch (entryType) {
    case "run-fold":
      return TURN_FOLD_HEIGHT;
    case "work-toggle":
      return WORK_GROUP_TOGGLE_HEIGHT;
    case "activity-group":
    case "message":
      return undefined;
  }
}
