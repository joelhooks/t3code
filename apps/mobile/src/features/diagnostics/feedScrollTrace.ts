import type { LegendListRef } from "@legendapp/list/react-native";
import type { NativeScrollEvent } from "react-native";

export interface FeedScrollMeasurement {
  readonly state?: ReturnType<LegendListRef["getState"]>;
  readonly native?: NativeScrollEvent;
  readonly nativeHeight?: number;
}

export type FeedScrollAction =
  | "ready"
  | "drag"
  | "release"
  | "glide"
  | "stop"
  | "scroll"
  | "resize"
  | "follow"
  | "working"
  | "idle"
  | "header"
  | "footer"
  | "history"
  | "gap"
  | "disclosure"
  | "reflow"
  | "open-anchor"
  | "jump"
  | "read-aloud"
  | "reveal-input"
  | "send-to-end"
  | "tap-to-end";

const capacity = 180;

interface FeedSample {
  readonly ordinal: number;
  readonly at: number;
  readonly header: number;
  readonly anchor: { readonly key: string; readonly top: number } | undefined;
}

function createFeedScrollTrace() {
  let status = { enabled: true, empty: true };
  const listeners = new Set<() => void>();
  let sequence = 0;
  let started = performance.now();
  let feeds = new WeakMap<LegendListRef, FeedSample>();
  const events: Array<Record<string, FeedScrollAction | number | boolean | null>> = [];
  let cursor = 0;

  function updateStatus(enabled: boolean) {
    status = { enabled, empty: events.length === 0 };
    for (const listener of listeners) listener();
  }

  function record(
    action: FeedScrollAction,
    list: LegendListRef | null,
    context?: FeedScrollMeasurement & {
      dragging: boolean;
      working: boolean;
      loading: boolean;
      width: number;
      header: number;
    },
  ) {
    if (!status.enabled || !list) return;
    const state = context?.state ?? list.getState();
    const ms = Math.round(performance.now() - started);
    const feed = feeds.get(list);
    const native = context?.native;
    const nativeHeight = context?.nativeHeight ?? native?.contentSize?.height;
    const offset = native?.contentOffset.y ?? state.scroll;
    const header = context?.header ?? feed?.header ?? 0;
    // Prepends move the offset even when the same row stays still. Compare its top with
    // the last *recorded* sample, keeping the key out of the report.
    const anchor = feed?.anchor;
    const previous = anchor && state.positionByKey(anchor.key);
    const shift =
      anchor && previous !== undefined ? Math.round(previous + header - offset - anchor.top) : null;
    if (
      (action === "scroll" || action === "resize") &&
      feed &&
      ms - feed.at < 100 &&
      (!anchor || (shift !== null && Math.abs(shift) < 100))
    )
      return;

    const ordinal = feed?.ordinal ?? ++sequence;
    // A long response can cover most of the viewport with several short tool rows beside it.
    const readingLine = offset + state.scrollLength / 2 - header;
    let middle = state.start;
    while (middle < state.end && state.positionAtIndex(middle + 1) <= readingLine) middle++;
    const row: { id: string } | undefined = state.data[middle];
    const position = row ? state.positionAtIndex(middle) : undefined;
    feeds.set(list, {
      ordinal,
      at: ms,
      header,
      anchor:
        row && position !== undefined && Number.isFinite(position)
          ? { key: row.id, top: position + header - offset }
          : undefined,
    });
    events[cursor] = {
      ms,
      feed: ordinal,
      action,
      shift,
      lost: !!anchor && previous === undefined,
      y: Math.round(state.scroll),
      fromEnd: Math.round(Math.max(0, state.contentLength - offset - state.scrollLength)),
      content: Math.round(state.contentLength),
      viewport: Math.round(state.scrollLength),
      header: Math.round(header),
      rows: state.data.length,
      first: state.start,
      last: state.end,
      following: state.isFollowingEnd,
      atEnd: state.isAtEnd,
      ...(nativeHeight !== undefined && { nativeContent: Math.round(nativeHeight) }),
      ...(context && {
        width: Math.round(context.width),
        dragging: context.dragging,
        working: context.working,
        loading: context.loading,
      }),
      ...(native && {
        nativeY: Math.round(native.contentOffset.y),
        inset: Math.round(native.contentInset?.bottom ?? 0),
        topInset: Math.round(native.contentInset?.top ?? 0),
      }),
    };
    cursor = (cursor + 1) % capacity;
    if (status.empty) updateStatus(true);
  }

  return {
    record,
    getSnapshot: () => status,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setEnabled(value: boolean) {
      if (status.enabled === value) return;
      if (!value) feeds = new WeakMap();
      updateStatus(value);
    },
    clear() {
      events.length = 0;
      cursor = 0;
      sequence = 0;
      feeds = new WeakMap();
      started = performance.now();
      updateStatus(status.enabled);
    },
    report(app: { version: string; build: string }) {
      return JSON.stringify({
        format: "feed-scroll/1",
        version: app.version,
        build: app.build,
        events: events.slice(cursor).concat(events.slice(0, cursor)),
      });
    },
  };
}

export const feedScrollTrace =
  process.env.EXPO_PUBLIC_T3_SCROLL_TRACE === "1" ? createFeedScrollTrace() : null;
