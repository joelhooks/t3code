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

export type HtmlCardSize = NonNullable<ReturnType<typeof readHtmlRenderContentSize>>;
export type HtmlCardHeights = ReadonlyMap<string, number>;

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

// Each answer owns its measurements. Reopening the card drops the lookup even offscreen.
export function createHtmlCardMeasurement() {
  const followers = new Map<string, ReturnType<typeof htmlRenderHeightFollower>>();
  let heights: HtmlCardHeights = new Map();
  return (
    render: HtmlRenderReference,
    width: number,
    settled: SettledHtmlCardEntry | null,
    size: HtmlCardSize,
    now: number,
  ) => {
    // WebView widths are integer CSS pixels, while native layout can be fractional.
    if (!settled || size.width === undefined || Math.abs(size.width - width) > 1) return;
    const key = measurementKey(settled, width);
    let follow = followers.get(key);
    if (!follow) {
      follow = htmlRenderHeightFollower();
      followers.set(key, follow);
    }
    const fullHeight = htmlRenderFrameHeight(render, width);
    const height = Math.min(fullHeight, follow(size.height, now));
    if (height === (heights.get(key) ?? fullHeight)) return;
    heights = new Map(heights).set(key, height);
    return heights;
  };
}
