import { fitImageAttachmentSize } from "@t3tools/client-runtime/image-attachment-size";
import { File } from "expo-file-system";
import {
  Fragment,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import {
  PixelRatio,
  Platform,
  View,
  type GestureResponderEvent,
  type ViewInstance,
} from "react-native";
import Svg, { Path } from "react-native-svg";
import { captureRef, releaseCapture } from "react-native-view-shot";
import type { WebViewProps } from "react-native-webview";
import {
  useBarOverlap,
  useContentBottomInset,
  usePreventHeaderMinimization,
} from "../../../components/ui/useBarInset";
import { useStableCallback } from "../../../lib/useStableCallback";
import {
  beginMark,
  MAX_MARKS,
  moveMark,
  pagePoint,
  visibleMarks,
  type InkMark,
  type ScrawlTool,
  type ScrawlViewport,
} from "./scrawlInk";

export type { ScrawlTool, ScrawlViewport } from "./scrawlInk";

export type ScrawlChange = { readonly markIds: readonly number[] } & (
  | { readonly reason: "draw"; readonly tool: InkMark["tool"] }
  | { readonly reason: "undo" | "clear" | "resize" }
);

export type ScrawlCapture = ScrawlViewport & {
  readonly uri: string;
  readonly sizeBytes: number;
  readonly mimeType: "image/jpeg";
  readonly markIds: readonly number[];
};

export interface ScrawlCanvasRef {
  readonly undo: () => void;
  readonly clear: () => void;
  readonly capture: () => Promise<ScrawlCapture>;
}

export interface ScrawlCanvasProps {
  readonly ref: Ref<ScrawlCanvasRef>;
  readonly active: boolean;
  readonly tool: ScrawlTool;
  readonly onChange: (change: ScrawlChange) => void;
  readonly onScrollEnd?: (page: ScrawlViewport) => void;
  readonly onReady: (ready: boolean) => void;
  readonly onLimit?: () => void;
}

export function releaseScrawlCapture(uri: string) {
  // On iOS view-shot returns and releases absolute paths. Expo File needs a file URI.
  releaseCapture(uri.replace(/^file:\/\//, ""));
}

const SCROLL_SETTLE_MS = 320;

type ScreenSize = Pick<ScrawlViewport, "width" | "height">;

function matchesScreenSize(source: ScreenSize, width: number, height: number) {
  const pixel = 1 / PixelRatio.get();
  return Math.abs(source.width - width) <= pixel && Math.abs(source.height - height) <= pixel;
}

export async function captureScrawlScreen(
  view: ViewInstance,
  { width, height }: ScreenSize,
  stale: () => boolean,
): Promise<ScrawlCapture> {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
    throw new Error("Scrawl screen unavailable");
  return capturePage(view, { x: 0, y: 0, width, height, zoom: 1 }, [], stale);
}

function snapshotSize({ width, height }: ScrawlViewport) {
  const density = PixelRatio.get();
  const fit = fitImageAttachmentSize({ width: width * density, height: height * density });
  if (!fit) return {};
  // View-shot accepts points on iOS but physical pixels on Android.
  return Platform.OS === "ios" ? { width: fit.width / density, height: fit.height / density } : fit;
}

async function capturePage(
  view: ViewInstance,
  viewport: ScrawlViewport,
  markIds: readonly number[],
  stale: () => boolean,
): Promise<ScrawlCapture> {
  // A draw can request a snapshot in the same event as its final point.
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  if (stale()) throw new Error("Scrawl canvas changed");
  const path = await captureRef(view, {
    ...snapshotSize(viewport),
    format: "jpg",
    quality: 0.84,
    result: "tmpfile",
  });
  try {
    if (stale()) throw new Error("Scrawl canvas changed");
    const uri = path.startsWith("/") ? `file://${path}` : path;
    const sizeBytes = Number(new File(uri).size);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0)
      throw new Error("Empty Scrawl snapshot");
    return { ...viewport, uri, sizeBytes, mimeType: "image/jpeg" as const, markIds };
  } catch (error) {
    releaseScrawlCapture(path);
    throw error;
  }
}

function Ink({ mark }: { readonly mark: InkMark }) {
  return (
    <>
      <Path d={mark.path} stroke="#FFFFFF" strokeWidth={6 / mark.zoom} />
      <Path d={mark.path} stroke="#E62440" strokeWidth={3.5 / mark.zoom} />
    </>
  );
}

type Overlay = { readonly marks: readonly InkMark[]; readonly page: ScrawlViewport };

function DocumentFrame({ children }: { readonly children: ReactNode }) {
  const top = useBarOverlap();
  const bottom = useContentBottomInset();
  usePreventHeaderMinimization();
  return (
    <View className="flex-1" style={{ paddingTop: top, paddingBottom: bottom }}>
      {children}
    </View>
  );
}

type CanvasSource =
  | { readonly still?: never; readonly waitForMask: () => Promise<boolean> | undefined }
  | { readonly still: ScreenSize; readonly waitForMask?: never };

export function ScrawlCanvas({
  ref,
  active,
  tool,
  onChange,
  onScrollEnd,
  onReady,
  onLimit,
  children,
  loaded,
  waitForMask,
  still,
  backgroundColor,
}: ScrawlCanvasProps &
  CanvasSource & {
    readonly children: (onScroll: NonNullable<WebViewProps["onScroll"]>) => ReactNode;
    readonly loaded: boolean;
    readonly backgroundColor?: string;
  }) {
  const target = useRef<ViewInstance>(null);
  const page = useRef<ScrawlViewport>({ x: 0, y: 0, width: 0, height: 0, zoom: 1 });
  const marks = useRef<readonly InkMark[]>([]);
  const stroke = useRef<InkMark | null>(null);
  const lastId = useRef(0);
  const revision = useRef(0);
  const settle = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [measured, setMeasured] = useState(false);
  const ready = loaded && measured;
  const reportReady = useStableCallback(onReady);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the recorder can only sample a loaded, measured native view
  useLayoutEffect(() => {
    if (!ready) return;
    reportReady(true);
    return () => reportReady(false);
  }, [ready, reportReady]);

  const stopSettling = useStableCallback(() => {
    if (settle.current !== null) clearTimeout(settle.current);
    settle.current = null;
  });
  const refresh = () => {
    revision.current++;
    const visible = visibleMarks(marks.current, page.current);
    if (stroke.current) visible.push(stroke.current);
    setOverlay(visible.length ? { marks: visible, page: page.current } : null);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- invalidate in-flight native snapshots and discard ink when the document or recording ends
  useLayoutEffect(() => {
    if (!active || !ready) return;
    return () => {
      marks.current = [];
      stroke.current = null;
      revision.current++;
      stopSettling();
    };
  }, [active, ready, stopSettling]);
  if ((!active || !ready) && overlay) setOverlay(null);

  const remove = (reason: "undo" | "clear" | "resize") => {
    stroke.current = null;
    marks.current = reason === "undo" ? marks.current.slice(0, -1) : [];
    refresh();
    onChange({ reason, markIds: marks.current.map((mark) => mark.id) });
  };

  useImperativeHandle(ref, () => ({
    undo: () => remove("undo"),
    clear: () => remove("clear"),
    capture: async () => {
      const view = target.current;
      const current = revision.current;
      const viewport = page.current;
      if (!view || !ready || !active || stroke.current)
        throw new Error("Scrawl canvas unavailable");
      const markIds = visibleMarks(marks.current, viewport).map((mark) => mark.id);
      const stale = () => revision.current !== current || target.current !== view;
      if (waitForMask && !(await waitForMask())) throw new Error("Scrawl page unavailable");
      return capturePage(view, viewport, markIds, stale);
    },
  }));

  const settled = useStableCallback(() => {
    settle.current = null;
    if (active && ready && !stroke.current) onScrollEnd?.(page.current);
  });
  const scroll = useStableCallback<Parameters<NonNullable<WebViewProps["onScroll"]>>, void>(
    ({ nativeEvent }) => {
      const { x, y } = nativeEvent.contentOffset;
      const zoom = nativeEvent.zoomScale || 1;
      if (page.current.x === x && page.current.y === y && page.current.zoom === zoom) return;
      page.current = { ...page.current, x, y, zoom };
      if (!active || !ready) return;
      refresh();
      stopSettling();
      if (!stroke.current) settle.current = setTimeout(settled, SCROLL_SETTLE_MS);
    },
  );

  const point = ({ nativeEvent }: GestureResponderEvent) =>
    pagePoint(page.current, { x: nativeEvent.locationX, y: nativeEvent.locationY });
  const cancel = () => {
    stroke.current = null;
    refresh();
  };
  const start = (event: GestureResponderEvent) => {
    if (tool === "scroll" || event.nativeEvent.touches.length !== 1) return;
    if (marks.current.length >= MAX_MARKS) {
      onLimit?.();
      return;
    }
    stopSettling();
    lastId.current++;
    stroke.current = beginMark(lastId.current, tool, point(event), page.current.zoom);
    refresh();
  };
  const move = (event: GestureResponderEvent) => {
    if (!stroke.current) return;
    if (event.nativeEvent.touches.length !== 1) return cancel();
    const next = moveMark(stroke.current, point(event));
    if (next === stroke.current) return;
    stroke.current = next;
    refresh();
  };
  const finish = (event: GestureResponderEvent) => {
    if (!stroke.current) return;
    const mark = moveMark(stroke.current, point(event));
    if (mark.tool === "arrow" && mark.samples === 1) return cancel();
    marks.current = [...marks.current, mark];
    stroke.current = null;
    refresh();
    onChange({ reason: "draw", tool: mark.tool, markIds: marks.current.map((item) => item.id) });
  };

  const viewport = overlay?.page;
  const Frame = still ? Fragment : DocumentFrame;
  return (
    <Frame>
      <View
        className="flex-1 overflow-hidden bg-card"
        style={backgroundColor ? { backgroundColor } : undefined}
        collapsable={false}
        ref={target}
        onLayout={({
          nativeEvent: {
            layout: { width, height },
          },
        }) => {
          const previous = page.current;
          if (previous.width === width && previous.height === height) return;
          page.current = { ...previous, width, height };
          const hasSize = width > 0 && height > 0;
          const fits = !still || matchesScreenSize(still, width, height);
          setMeasured(hasSize && fits);
          if (hasSize && !fits && !ready) reportReady(false);
          if (
            !still &&
            previous.width > 0 &&
            width !== previous.width &&
            (marks.current.length || stroke.current)
          ) {
            remove("resize");
          } else {
            refresh();
          }
        }}
      >
        {children(scroll)}
        {active && ready ? (
          <View
            className="absolute inset-0"
            pointerEvents={tool === "scroll" ? "none" : "auto"}
            onStartShouldSetResponder={() => true}
            onResponderGrant={start}
            onResponderStart={(event) => {
              if (event.nativeEvent.touches.length > 1) cancel();
            }}
            onResponderMove={move}
            onResponderRelease={finish}
            onResponderTerminate={cancel}
          >
            {overlay && viewport ? (
              <Svg
                width="100%"
                height="100%"
                pointerEvents="none"
                viewBox={`${viewport.x / viewport.zoom} ${viewport.y / viewport.zoom} ${viewport.width / viewport.zoom} ${viewport.height / viewport.zoom}`}
                fill="none"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                {overlay.marks.map((mark) => (
                  <Ink key={mark.id} mark={mark} />
                ))}
              </Svg>
            ) : null}
          </View>
        ) : null}
      </View>
    </Frame>
  );
}
