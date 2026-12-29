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

type HtmlCardSize = NonNullable<ReturnType<typeof readHtmlRenderContentSize>>;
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
const GROWTH_DELAY_MS = 300;
const EMPTY_HEIGHTS: HtmlCardHeights = new Map();

export function createHtmlCardHeightStore() {
  const listeners = new Set<() => void>();
  const owners = new Map<string, string>();
  // A stable snapshot per thread keeps unrelated feeds from recalculating their fixed rows.
  const heights = new Map<string, HtmlCardHeights>();
  const getSnapshot = (thread: string) => heights.get(thread) ?? EMPTY_HEIGHTS;

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function save(thread: string, key: string, height: number) {
    owners.set(key, thread);
    heights.set(thread, new Map(getSnapshot(thread)).set(key, height));
    if (owners.size > MAX_MEASUREMENTS) {
      const [oldest, owner] = owners.entries().next().value!;
      owners.delete(oldest);
      const remaining = new Map(getSnapshot(owner));
      remaining.delete(oldest);
      if (remaining.size) heights.set(owner, remaining);
      else heights.delete(owner);
    }
    for (const listener of listeners) listener();
  }

  function createPage() {
    let follow = htmlRenderHeightFollower();
    let pageKey: string | undefined;
    let pending: { height: number; timer: ReturnType<typeof setTimeout> } | undefined;

    function cancelGrowth() {
      if (pending) clearTimeout(pending.timer);
      pending = undefined;
    }

    function reset() {
      cancelGrowth();
      follow = htmlRenderHeightFollower();
      pageKey = undefined;
    }

    function measure(
      render: HtmlRenderReference,
      width: number,
      settled: SettledHtmlCardEntry | null,
      size: HtmlCardSize,
      beforeResize?: () => void,
    ) {
      if (!settled) return reset();
      const key = measurementKey(settled, width);
      if (pageKey !== undefined && pageKey !== key) reset();
      pageKey = key;
      // WebView widths are integer CSS pixels, while native layout can be fractional.
      if (size.width === undefined || Math.abs(size.width - width) > 1) return;
      const thread = scopedThreadKey(settled.environmentId, settled.threadId);
      const fullHeight = htmlRenderFrameHeight(render, width);
      const page = follow;
      follow(size.height, width, (measured) => {
        if (follow !== page) return;
        const height = Math.min(fullHeight, measured);
        const current = getSnapshot(thread).get(key) ?? fullHeight;
        if (height > current && pending?.height === height) return;
        cancelGrowth();
        if (height === current) return;
        const apply = () => {
          pending = undefined;
          beforeResize?.();
          save(thread, key, height);
        };
        // A reopened page can briefly show unanswered controls while hydration collapses them.
        if (height > current) {
          pending = { height, timer: setTimeout(apply, GROWTH_DELAY_MS) };
        } else {
          apply();
        }
      });
    }

    return { measure, reset };
  }

  return { getSnapshot, subscribe, createPage };
}

export const settledHtmlCardHeights = createHtmlCardHeightStore();
