import { act, createRef, useImperativeHandle, type ReactNode, type Ref } from "react";
import { createRoot } from "react-dom/client";
import { Platform, View, type ViewInstance } from "react-native";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import {
  captureScrawlScreen,
  type ScrawlCanvasRef,
  type ScrawlChange,
} from "./scrawl/ScrawlCanvas";
import { ScrawlStill } from "./scrawl/ScrawlStill";

type ShouldStartLoad = (request: { url: string; isTopFrame?: boolean }) => boolean;

type Touch = { nativeEvent: { locationX: number; locationY: number; touches: unknown[] } };
type MockView = {
  ref?: Ref<HTMLDivElement>;
  children?: ReactNode;
  onLayout?: (event: { nativeEvent: { layout: { width: number; height: number } } }) => void;
  onResponderGrant?: (event: Touch) => void;
  onResponderRelease?: (event: Touch) => void;
};
type MockPage = {
  ref?: Ref<{ injectJavaScript: (script: string) => void }>;
  onMessage?: (event: { nativeEvent: { data: string } }) => void;
  setBuiltInZoomControls?: boolean;
  onShouldStartLoadWithRequest: ShouldStartLoad;
  onLoad: (event: { nativeEvent: { url: string } }) => void;
  onScroll: (event: {
    nativeEvent: { contentOffset: { x: number; y: number }; zoomScale: number };
  }) => void;
};
const native = vi.hoisted(() => ({
  page: null as MockPage | null,
  layout: null as MockView["onLayout"] | null,
  ink: null as MockView | null,
  display: null as (() => void) | null,
  inject: vi.fn<(script: string) => void>(),
  snapshot: vi.fn(async () => "/tmp/report.jpg"),
  release: vi.fn(),
}));
const openURL = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("react-native", () => {
  const Slot = (props: MockView) => {
    if (props.onLayout) native.layout = props.onLayout;
    if (props.onResponderGrant) native.ink = props;
    return <div ref={props.ref}>{props.children}</div>;
  };
  return {
    View: Slot,
    Text: Slot,
    Platform: { OS: process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios" },
    PixelRatio: { get: () => 3 },
    Linking: { openURL },
  };
});
vi.mock("expo-image", () => ({
  Image: (props: { source: { uri: string }; onDisplay: () => void }) => {
    native.display = props.onDisplay;
    return <img src={props.source.uri} alt="" />;
  },
}));
vi.mock("react-native-webview", () => ({
  WebView: (props: MockPage) => {
    native.page = props;
    useImperativeHandle(props.ref, () => ({ injectJavaScript: native.inject }), []);
    return null;
  },
}));
vi.mock("../../lib/uuid", () => {
  let next = 0;
  return { uuidv4: () => String(++next) };
});
vi.mock("react-native-svg", () => ({
  default: (props: { viewBox: string; children: ReactNode }) => <svg {...props} />,
  Path: ({ d }: { d: string }) => <path d={d} />,
}));
vi.mock("react-native-view-shot", () => ({
  captureRef: native.snapshot,
  releaseCapture: native.release,
}));
vi.mock("expo-file-system", () => ({
  File: class {
    size = 123;
  },
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: (props: { readonly children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { readonly children?: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../../components/ui/LoadingStrip", () => ({ LoadingStrip: () => null }));
vi.mock("../../components/ui/ControlPill", () => ({ ControlPill: () => null }));
vi.mock("../../components/PdfPreview", () => ({ PdfPreview: () => null }));
vi.mock("../../components/ui/useBarInset", () => ({
  useContentTopInset: () => 0,
  useBarOverlap: () => 0,
  useContentBottomInset: () => 0,
  usePreventHeaderMinimization: () => {},
}));
vi.mock("../../lib/backHandler", () => ({ useHardwareBack: () => {} }));
vi.mock("../../lib/attachmentDownload", () => ({ downloadAttachmentForPreview: vi.fn() }));
vi.mock("./FilePreviewFeedback", () => ({ FilePreviewLoading: () => null }));

import { WorkspaceFileWebPreview } from "./WorkspaceFileWebPreview";

it("hands top-frame links to other sites to the system browser", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  onTestFinished(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });
  const documentUri = "http://192.168.1.20:3773/api/assets/abc/report.html?token=t";
  act(() => root.render(<WorkspaceFileWebPreview uri={documentUri} />));
  const shouldStartLoad = native.page!.onShouldStartLoadWithRequest;

  expect(shouldStartLoad({ url: "https://example.com/", isTopFrame: true })).toBe(false);
  await act(async () => {});
  expect(openURL).toHaveBeenCalledWith("https://example.com/");

  openURL.mockClear();
  const sameServer = "http://192.168.1.20:3773/api/assets/abc/other.html?token=t";
  expect(shouldStartLoad({ url: sameServer, isTopFrame: true })).toBe(true);
  expect(shouldStartLoad({ url: `${documentUri}#bottom`, isTopFrame: true })).toBe(true);
  expect(openURL).not.toHaveBeenCalled();
});

function scrawl() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (next: FrameRequestCallback) => next(0));
  const container = document.createElement("div");
  const root = createRoot(container);
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const page = frame.contentDocument!;
  const postMessage = vi.fn((data: string) => native.page!.onMessage?.({ nativeEvent: { data } }));
  native.inject.mockImplementation((script) => {
    new Function("window", "document", script)({ ReactNativeWebView: { postMessage } }, page);
  });
  onTestFinished(() => {
    act(() => root.unmount());
    frame.remove();
    native.inject.mockReset();
    vi.unstubAllGlobals();
  });
  const url = "https://host.test/report.html?token=t";
  const ref = createRef<ScrawlCanvasRef>();
  const onChange = vi.fn<(change: ScrawlChange) => void>();
  const ready = vi.fn();
  const render = (active: boolean) =>
    act(() =>
      root.render(
        <WorkspaceFileWebPreview
          uri={url}
          scrawl={{ ref, active, tool: "arrow", onChange, onReady: ready, onScrollEnd: () => {} }}
        />,
      ),
    );
  render(false);
  act(() => {
    native.layout!({ nativeEvent: { layout: { width: 360, height: 600 } } });
    native.page!.onLoad({ nativeEvent: { url } });
  });
  expect(ready).toHaveBeenLastCalledWith(true);
  return { container, ref, onChange, ready, render, page, postMessage };
}

it("keeps ink on the same part of a long page and discards an in-flight image on undo", async () => {
  const { container, ref, onChange, render } = scrawl();
  const scroll = (y: number, zoomScale: number) =>
    act(() => {
      native.page!.onScroll({ nativeEvent: { contentOffset: { x: 0, y }, zoomScale } });
    });
  const touch = (locationX: number, locationY: number) => ({
    nativeEvent: { locationX, locationY, touches: [{}] },
  });
  scroll(1180, 2);
  render(true);
  act(() => {
    native.ink!.onResponderGrant!(touch(100, 100));
  });
  // A native fling can deliver its last scroll event after the first pen contact.
  scroll(1200, 2);
  await expect(ref.current!.capture()).rejects.toThrow();
  act(() => {
    native.ink!.onResponderRelease!(touch(300, 180));
  });
  const path = () =>
    container
      .querySelector("path")
      ?.getAttribute("d")
      ?.match(/[\d.]+/g)
      ?.slice(0, 4)
      .map(Number);
  expect(path()).toEqual([50, 640, 150, 690]);
  expect(onChange).toHaveBeenLastCalledWith({ reason: "draw", tool: "arrow", markIds: [1] });
  scroll(2100, 2);
  expect(path()).toBeUndefined();
  expect((await ref.current!.capture()).markIds).toEqual([]);
  scroll(600, 1);
  expect(container.querySelector("svg")?.getAttribute("viewBox")).toBe("0 600 360 600");
  expect(path()).toEqual([50, 640, 150, 690]);
  expect(await ref.current!.capture()).toMatchObject({
    uri: "file:///tmp/report.jpg",
    y: 600,
    markIds: [1],
  });

  const pending = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  native.snapshot.mockImplementationOnce(() => {
    started.resolve();
    return pending.promise;
  });
  const shot = ref.current!.capture();
  await started.promise;
  act(() => ref.current!.undo());
  pending.resolve("/tmp/late.jpg");
  await expect(shot).rejects.toThrow();
  expect(native.release).toHaveBeenCalledWith("/tmp/late.jpg");
  expect(path()).toBeUndefined();
});

it("waits for the current form mask to paint and restores fields when cancelled", async () => {
  const { page, postMessage, render, ref } = scrawl();
  page.body.innerHTML =
    '<input value="private"><textarea>draft</textarea><div contenteditable>notes</div><input type="button" value="Send">';
  const opacity = () =>
    Array.from(page.body.children, (field) => page.defaultView!.getComputedStyle(field).opacity);
  const original = opacity();
  native.snapshot.mockClear();
  postMessage.mockImplementation(() => {});
  render(true);
  expect(native.page!.setBuiltInZoomControls).toBe(false);
  expect(opacity()).toEqual(["0", "0", "0", original[3]]);
  const first = ref.current!.capture();
  render(false);
  await expect(first).rejects.toThrow();
  expect(opacity()).toEqual(original);
  expect(native.page!.setBuiltInZoomControls).toBeUndefined();
  render(true);
  const retry = ref.current!.capture();
  const acknowledge = (index: number) =>
    native.page!.onMessage!({ nativeEvent: { data: postMessage.mock.calls[index]![0] } });
  acknowledge(0);
  await act(async () => {});
  expect(native.snapshot).not.toHaveBeenCalled();
  acknowledge(1);
  await expect(retry).resolves.toMatchObject({ uri: "file:///tmp/report.jpg" });
});

it("prevents navigation while recording and refuses captures of another page on the same server", async () => {
  const { render, ready, ref } = scrawl();
  const request = { url: "https://host.test/another.html?token=t", isTopFrame: true };
  render(true);
  expect(native.page!.onShouldStartLoadWithRequest(request)).toBe(false);
  render(false);
  act(() => {
    expect(native.page!.onShouldStartLoadWithRequest(request)).toBe(true);
    native.page!.onLoad({ nativeEvent: request });
  });
  expect(ready).toHaveBeenLastCalledWith(false);
  render(true);
  await expect(ref.current!.capture()).rejects.toThrow();
});

it("composes only the displayed still and rejects a frame if the screen changes size", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (next: FrameRequestCallback) => next(0));
  const container = document.createElement("div");
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });
  const workspace = createRef<ViewInstance>();
  act(() => root.render(<View ref={workspace} />));
  const size = { width: 400, height: 800 };
  native.snapshot.mockClear().mockResolvedValueOnce("/tmp/masked.jpg");
  await expect(captureScrawlScreen(workspace.current!, size, () => true)).rejects.toThrow();
  expect(native.snapshot).not.toHaveBeenCalled();
  const source = await captureScrawlScreen(workspace.current!, size, () => false);
  const scale = Platform.OS === "ios" ? 3 : 1;
  expect(native.snapshot).toHaveBeenCalledWith(
    workspace.current,
    expect.objectContaining({ width: 1000 / scale, height: 2000 / scale }),
  );
  const ref = createRef<ScrawlCanvasRef>();
  const ready = vi.fn();
  const change = vi.fn();
  native.ink = null;
  act(() =>
    root.render(
      <ScrawlStill ref={ref} source={source} tool="pen" onReady={ready} onChange={change} />,
    ),
  );
  act(() => native.layout!({ nativeEvent: { layout: size } }));
  await expect(ref.current!.capture()).rejects.toThrow();
  expect(native.ink).toBeNull();
  expect(container.querySelector("img")?.src).toBe(source.uri);
  act(() => native.display!());
  expect(ready).toHaveBeenLastCalledWith(true);
  act(() => {
    native.ink!.onResponderGrant!({ nativeEvent: { locationX: 4, locationY: 16, touches: [{}] } });
    native.ink!.onResponderRelease!({
      nativeEvent: { locationX: 395, locationY: 795, touches: [] },
    });
  });
  expect(container.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 400 800");
  expect(container.querySelector("path")?.getAttribute("d")).toBe(
    "M4.00 16.00l0.01 0L395.00 795.00",
  );
  expect(change).toHaveBeenLastCalledWith({ reason: "draw", tool: "pen", markIds: [1] });
  expect(native.snapshot).toHaveBeenCalledTimes(1);
  await expect(ref.current!.capture()).resolves.toMatchObject({
    ...size,
    uri: "file:///tmp/report.jpg",
    x: 0,
    y: 0,
    zoom: 1,
    markIds: [1],
  });
  const shot = ref.current!.capture();
  act(() => native.layout!({ nativeEvent: { layout: { width: 400, height: 540 } } }));
  await expect(shot).rejects.toThrow();
  await expect(ref.current!.capture()).rejects.toThrow();
  expect(ready).toHaveBeenLastCalledWith(false);
});
