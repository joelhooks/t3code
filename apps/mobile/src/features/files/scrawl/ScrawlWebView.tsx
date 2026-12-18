import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { WebView, type WebViewProps } from "react-native-webview";
import { uuidv4 } from "../../../lib/uuid";
import { ScrawlCanvas, type ScrawlCanvasProps } from "./ScrawlCanvas";

const ignore = () => {};
const withoutFragment = (url: string) => url.split("#", 1)[0];

function maskFields(id: string) {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- WebView script and stylesheet
  return `(() => {
    const root = document.documentElement;
    const mask = document.createElement("style");
    mask.id = "${id}";
    mask.textContent = 'input:not([type=button],[type=submit],[type=reset],[type=image],[type=checkbox],[type=radio],[type=range],[type=color]), textarea, [contenteditable]:not([contenteditable=false]) { opacity: 0 !important; transition: none !important; }';
    mask.dataset.inert = String(root.inert);
    document.head.append(mask);
    document.activeElement?.blur?.();
    root.inert = true;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (mask.isConnected && mask.sheet && root.inert) window.ReactNativeWebView.postMessage(mask.id);
    }));
  })(); true;`;
}

function restoreFields(id: string) {
  return `(() => {
    const mask = document.getElementById("${id}");
    if (!mask) return;
    document.documentElement.inert = mask.dataset.inert === "true";
    mask.remove();
  })(); true;`;
}

export function ScrawlWebView({
  scrawl,
  ref,
  backgroundColor,
  suspended,
  ...props
}: WebViewProps & {
  readonly ref?: RefObject<WebView<object> | null>;
  readonly source: { readonly uri: string };
  readonly scrawl?: ScrawlCanvasProps;
  readonly backgroundColor?: string;
  readonly suspended?: boolean;
}) {
  const localRef = useRef<WebView<object>>(null);
  const viewRef = ref ?? localRef;
  const [document, setDocument] = useState<"loading" | "ready" | "unavailable">("loading");
  const original = (url: string) => withoutFragment(url) === withoutFragment(props.source.uri);
  const loaded = document === "ready" && !suspended;
  const active = scrawl?.active === true && loaded;
  const mask = useRef<{ id: string; ready: PromiseWithResolvers<boolean> } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- wait for the WebView to paint the form mask before allowing the first native screenshot
  useLayoutEffect(() => {
    if (!active) return;
    const view = viewRef.current;
    const id = `t3-scrawl-${uuidv4()}`;
    const ready = Promise.withResolvers<boolean>();
    mask.current = { id, ready };
    const timeout = setTimeout(() => ready.resolve(false), 3000);
    view?.injectJavaScript(maskFields(id));
    return () => {
      clearTimeout(timeout);
      ready.resolve(false);
      mask.current = null;
      view?.injectJavaScript(restoreFields(id));
    };
  }, [active, viewRef]);

  if (!scrawl) return <WebView<object> {...props} ref={ref} />;
  return (
    <ScrawlCanvas
      {...scrawl}
      loaded={loaded}
      backgroundColor={backgroundColor}
      waitForMask={() => mask.current?.ready.promise}
    >
      {(onScroll) => (
        <WebView<object>
          {...props}
          ref={viewRef}
          contentInsetAdjustmentBehavior="never"
          onScroll={onScroll}
          {...(active && {
            // WebView opens non-whitelisted schemes in the OS before consulting the callback.
            originWhitelist: ["*"],
            allowsLinkPreview: false,
            allowsBackForwardNavigationGestures: false,
            allowsFullscreenVideo: false,
            // Android's native WebView emits scroll offsets without a zoom scale.
            setBuiltInZoomControls: false,
            onOpenWindow: ignore,
          })}
          onMessage={(event) => {
            if (!active) return props.onMessage?.(event);
            const pending = mask.current;
            if (pending && event.nativeEvent.data === pending.id) pending.ready.resolve(true);
          }}
          onShouldStartLoadWithRequest={(request) => {
            if (active) return false;
            const allowed = props.onShouldStartLoadWithRequest?.(request) ?? true;
            if (allowed && request.isTopFrame !== false && !original(request.url))
              setDocument("unavailable");
            return allowed;
          }}
          onNavigationStateChange={(state) => {
            if (!original(state.url)) setDocument("unavailable");
            props.onNavigationStateChange?.(state);
          }}
          onLoadStart={(event) => {
            setDocument(original(event.nativeEvent.url) ? "loading" : "unavailable");
            props.onLoadStart?.(event);
          }}
          onLoad={(event) => {
            const matches = original(event.nativeEvent.url);
            setDocument((state) => (matches && state !== "unavailable" ? "ready" : "unavailable"));
            props.onLoad?.(event);
          }}
          onError={(event) => {
            setDocument("unavailable");
            props.onError?.(event);
          }}
          onHttpError={(event) => {
            if (original(event.nativeEvent.url)) {
              setDocument("unavailable");
              props.onHttpError?.(event);
            }
          }}
          onContentProcessDidTerminate={(event) => {
            setDocument("unavailable");
            props.onContentProcessDidTerminate?.(event);
          }}
          onRenderProcessGone={(event) => {
            setDocument("unavailable");
            props.onRenderProcessGone?.(event);
          }}
        />
      )}
    </ScrawlCanvas>
  );
}
