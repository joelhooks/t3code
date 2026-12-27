import {
  settledHtmlCardSyncKey,
  type SettledHtmlCardEntry,
} from "@t3tools/client-runtime/cartridges";
import {
  htmlRenderFrameHeight,
  htmlRenderHeightFollower,
  type HtmlRenderReference,
  type readHtmlRenderContentSize,
} from "@t3tools/shared/htmlRender";

import { scopedThreadKey } from "../../lib/scopedEntities";

export type HtmlCardSize = NonNullable<ReturnType<typeof readHtmlRenderContentSize>>;
type HtmlCardHeights = ReadonlyMap<string, number>;

function measurementKey(settled: SettledHtmlCardEntry, width: number) {
  return `${settledHtmlCardSyncKey(settled)}:${width}`;
}

export function htmlCardFrameHeight(
  render: HtmlRenderReference,
  width: number,
  settled: SettledHtmlCardEntry | null,
  heights: HtmlCardHeights,
) {
  const fullHeight = htmlRenderFrameHeight(render, width);
  const measured = settled && heights.get(measurementKey(settled, width));
  return Math.min(fullHeight, measured ?? fullHeight);
}

const MAX_MEASUREMENTS = 200;
const EMPTY_HEIGHTS: HtmlCardHeights = new Map();

export function createHtmlCardHeightStore() {
  const listeners = new Set<() => void>();
  const followers = new Map<
    string,
    { thread: string; follow: ReturnType<typeof htmlRenderHeightFollower> }
  >();
  // A stable snapshot per thread keeps unrelated feeds from recalculating their fixed rows.
  const heights = new Map<string, HtmlCardHeights>();
  const getSnapshot = (thread: string) => heights.get(thread) ?? EMPTY_HEIGHTS;

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function evictOldest() {
    if (followers.size <= MAX_MEASUREMENTS) return false;
    const [oldest, { thread }] = followers.entries().next().value!;
    followers.delete(oldest);
    const remaining = new Map(getSnapshot(thread));
    if (!remaining.delete(oldest)) return false;
    if (remaining.size) heights.set(thread, remaining);
    else heights.delete(thread);
    return true;
  }

  function measure(
    render: HtmlRenderReference,
    width: number,
    settled: SettledHtmlCardEntry | null,
    size: HtmlCardSize,
    now: number,
    beforeResize?: () => void,
  ) {
    // WebView widths are integer CSS pixels, while native layout can be fractional.
    if (!settled || size.width === undefined || Math.abs(size.width - width) > 1) return;
    const key = measurementKey(settled, width);
    const thread = scopedThreadKey(settled.environmentId, settled.threadId);
    let entry = followers.get(key);
    if (!entry) {
      entry = { thread, follow: htmlRenderHeightFollower() };
      followers.set(key, entry);
    }
    const fullHeight = htmlRenderFrameHeight(render, width);
    const height = Math.min(fullHeight, entry.follow(size.height, now));
    const previous = getSnapshot(thread);
    const changed = height !== (previous.get(key) ?? fullHeight);
    if (changed) {
      beforeResize?.();
      heights.set(thread, new Map(previous).set(key, height));
    }
    const evicted = evictOldest();
    if (!changed && !evicted) return;
    for (const listener of listeners) listener();
  }

  return { getSnapshot, subscribe, measure };
}

export const settledHtmlCardHeights = createHtmlCardHeightStore();
