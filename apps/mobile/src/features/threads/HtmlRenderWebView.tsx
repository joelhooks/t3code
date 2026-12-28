import { useAtomValue } from "@effect/atom-react";
import { createContext, useSyncExternalStore } from "react";
import {
  htmlCardBar,
  createHtmlCardHeightObserver,
  type HtmlCardMovement,
  beginHtmlCardPress,
  acceptHtmlCardPress,
  visibleCardRect,
  recordNativeHtmlCardTap,
} from "@t3tools/client-runtime/html-card-actions";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import { serverEnvironment } from "../../state/server";
import { environmentThreadDetails } from "../../state/threads";
import { useEnvironmentScopeDenied } from "../../state/session";
import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type AssistantCitation,
} from "@t3tools/contracts/assistantCitations";
import {
  HTML_RENDER_CITE_HEIGHT,
  htmlRenderQuotes,
  htmlRenderCitation,
  htmlRenderCiteTop,
} from "@t3tools/client-runtime/html-render-citation";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { useNavigation } from "@react-navigation/native";
import { type EnvironmentId, CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import {
  HTML_RENDER_NATIVE_OPEN_IMAGE_SCRIPT,
  HTML_RENDER_NATIVE_SELECTION_SCRIPT,
  readHtmlRenderSelection,
  htmlRenderFileName,
  readHtmlRenderContentSize,
  htmlRenderThemeFragment,
  htmlRenderThemeMessage,
  readHtmlRenderImageRequest,
  type HtmlRenderTheme,
  createHtmlRenderReplyHandler,
  readHtmlRenderReplyRequest,
  htmlRenderReplyResult,
  htmlRenderSettledMessage,
} from "@t3tools/shared/htmlRender";
import { T, useGT, msg, useMessages } from "gt-react-native";
import { useEffect, useLayoutEffect, useRef, useState, memo, useContext } from "react";
import {
  Dimensions,
  Platform,
  Pressable,
  View,
  type ColorValue,
  type ViewInstance,
} from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";

import { useBarOverlap } from "../../components/ui/useBarInset";
import { SymbolView } from "../../components/ui/AppSymbol";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { mobileHtmlRenderTheme } from "../../lib/htmlRenderTheme";
import { useCutWebViewLoad } from "../../lib/useCutWebViewLoad";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { refreshAssetUrl, useAssetUrlState, useNewSession } from "../../state/assets";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { webViewDecelerationRate } from "../../lib/webViewDecelerationRate";
import {
  recordHtmlCardAction,
  settledHtmlCardSyncKey,
  toHtmlRenderSettledState,
} from "@t3tools/client-runtime/cartridges";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { useStableCallback } from "../../lib/useStableCallback";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { readThreadShell } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { readEnvironmentScope } from "../../state/session";
import { waitForThreadOutboxDelivery } from "../../state/acknowledged-thread-messages";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import {
  appendComposerDraftText,
  type CitationSource,
  markComposerDraftHtmlCardTainted,
  requestComposerFocus,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { ScrawlMaskContext } from "../files/scrawl/ScrawlPrivacy";
import { tryOpenInAppLink } from "../../lib/openExternalUrl";
import type { ScrawlCanvasProps } from "../files/scrawl/ScrawlCanvas";
import { ScrawlWebView } from "../files/scrawl/ScrawlWebView";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import { settledHtmlCardHeights } from "./settledHtmlCardHeight";
import { getAnsweredHtmlCard, useSettledHtmlCard } from "./settledHtmlCardsStore";

const ROW_BOTTOM_MARGIN = 8;
const ACTION_ROW_HEIGHT = 32;
const FULL_SCREEN_GUTTER = 16;

export function htmlRenderRowHeight(frameHeight: number) {
  return ACTION_ROW_HEIGHT + frameHeight + ROW_BOTTOM_MARGIN;
}

export function useHtmlRenderTheme() {
  const { themeId, themeAppearance, themeVariables, systemColorsActive } =
    useAppearancePreferences();
  return mobileHtmlRenderTheme({
    themeId,
    appearance: themeAppearance,
    variables: themeVariables,
    systemColors: systemColorsActive,
    platform: Platform.OS,
  });
}

function postToPage(view: WebView<object> | null, message: unknown) {
  view?.injectJavaScript(`window.postMessage(${JSON.stringify(message)}, "*"); true;`);
}

// A recycled page first lays out its unanswered controls. Start after the host's reply or
// hydration so that layout cannot replace a cached settled height.
const SIZE_CHANGED_METHOD = "ui/notifications/size-changed";
const SETTLED_SIZE_SCRIPT = `(() => {
  const root = document.documentElement;
  let lastWidth, lastHeight;
  function measure() {
    const width = window.innerWidth;
    const boxHeight = root.getBoundingClientRect().height;
    const height = Math.ceil(
      root.scrollHeight > root.clientHeight ? Math.max(root.scrollHeight, boxHeight) : boxHeight
    );
    if (width === lastWidth && height === lastHeight) return;
    lastWidth = width;
    lastHeight = height;
    window.ReactNativeWebView.postMessage(JSON.stringify({
      jsonrpc: "2.0", method: ${JSON.stringify(SIZE_CHANGED_METHOD)}, params: { height, width }
    }));
  }
  let observing = false;
  function start() {
    observing = true;
    const observer = window.ResizeObserver && new ResizeObserver(measure);
    observer?.observe(root);
    function observeBody() {
      if (document.body) observer?.observe(document.body);
    }
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => { observeBody(); measure(); });
    } else observeBody();
    window.addEventListener("load", measure);
    window.addEventListener("resize", measure);
  }
  window.addEventListener("message", ({ data }) => {
    if (data?.method !== ${JSON.stringify(htmlRenderSettledMessage({}).method)} && !data?.result?.ok) return;
    requestAnimationFrame(() => {
      if (!observing) start();
      lastWidth = undefined;
      lastHeight = undefined;
      measure();
    });
  });
})();true;`;

const OVERFLOW_MESSAGE_TYPE = "t3-html-render-overflow";

const OVERFLOW_SCRIPT = `(function(){var last;function report(){var d=document.documentElement,b=document.body;var x=Math.max(d.scrollWidth,b?b.scrollWidth:0)>window.innerWidth+1,y=Math.max(d.scrollHeight,b?b.scrollHeight:0)>window.innerHeight+1,o=x+","+y;if(o===last)return;last=o;window.ReactNativeWebView.postMessage(JSON.stringify({type:${JSON.stringify(OVERFLOW_MESSAGE_TYPE)},x:x,y:y}));}report();if(window.ResizeObserver){var r=new ResizeObserver(report);r.observe(document.documentElement);if(document.body)r.observe(document.body);}window.addEventListener("resize",report);})();true;`;

type Overflow = { readonly x: boolean; readonly y: boolean };

const NO_OVERFLOW: Overflow = { x: false, y: false };

function readOverflowMessage(message: unknown): Overflow | null {
  return typeof message === "object" &&
    message !== null &&
    "type" in message &&
    message.type === OVERFLOW_MESSAGE_TYPE &&
    "x" in message &&
    typeof message.x === "boolean" &&
    "y" in message &&
    typeof message.y === "boolean"
    ? { x: message.x, y: message.y }
    : null;
}

function parseMessage(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

function imagePreviewSource(message: unknown): FilePreviewSource | null {
  const request = readHtmlRenderImageRequest(message);
  if (request === undefined) return null;
  const gallery = request.images.map((image) => ({
    kind: "image" as const,
    uri: image.src,
    name: image.name,
  }));
  const selected = gallery[request.index];
  return selected ? { ...selected, gallery } : null;
}

const withoutFragment = (url: string) => url.split("#", 1)[0];

export function HtmlRenderWebView(props: {
  readonly thread: ScopedThreadRef | undefined;
  readonly attachmentId?: string | undefined;
  readonly uri: string;
  readonly title: string;
  readonly onCite?: ((text: string) => boolean) | undefined;
  readonly nested: boolean;
  readonly inlineFrame?: {
    readonly render: HtmlRenderEntry["render"];
    readonly width: number;
    readonly movement: HtmlCardMovement | undefined;
    readonly beforeResize: () => void;
  };
  readonly onLoad?: () => void;
  readonly onLoadError?: () => void;
  readonly scrawl?: ScrawlCanvasProps;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const [selected, setSelected] = useState("");
  const barOverlap = useBarOverlap();
  const [citeTop, setCiteTop] = useState(8);
  const container = useRef<ViewInstance>(null);
  const theme = useHtmlRenderTheme();
  const openLink = useOpenPullRequest();
  const m = useMessages();
  const navigation = useNavigation();
  const masking = useContext(ScrawlMaskContext) || props.scrawl?.masking;
  const settled = useSettledHtmlCard(props.thread, props.attachmentId);
  const [handleReply] = useState(createHtmlRenderReplyHandler);
  const isCurrent = useStableCallback(
    (thread: ScopedThreadRef) =>
      !masking &&
      navigation.isFocused() &&
      props.thread?.threadId === thread.threadId &&
      props.thread.environmentId === thread.environmentId,
  );
  const [initialTheme] = useState(theme);
  const [generation, setGeneration] = useState(0);
  const [page] = useState(settledHtmlCardHeights.createPage);
  const [reportHeight] = useState(createHtmlCardHeightObserver);
  const answerKey = settled && settledHtmlCardSyncKey(settled);
  const frameWidth = props.inlineFrame?.width;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel pending WebView measurements when the page, answer or frame goes away
  useLayoutEffect(() => {
    if (answerKey !== null && frameWidth !== undefined) return page.reset;
  }, [page, answerKey, frameWidth]);
  const [loaded, setLoaded] = useState(false);
  const [overflow, setOverflow] = useState(NO_OVERFLOW);
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const webView = useRef<WebView<object>>(null);
  const crashes = useRef(0);
  const shownTheme = useRef<HtmlRenderTheme | null>(null);
  const hydratedSettledKey = useRef<string | null>(null);
  const awaitingDelivery = useRef(false);
  const source = { uri: props.uri + htmlRenderThemeFragment(initialTheme) };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- posts theme changes into the already loaded WebView
  useEffect(() => {
    if (shownTheme.current === null || shownTheme.current === theme) return;
    shownTheme.current = theme;
    postToPage(webView.current, htmlRenderThemeMessage(theme));
  }, [theme]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hydrates settled card state into the loaded WebView once persistence loads or another surface settles the card
  useEffect(() => {
    if (!loaded) return;
    if (settled === null) {
      // Its answer was taken back or refused. The page has no way back from answered, except for the
      // tap it still waits on, which hears that itself.
      if (hydratedSettledKey.current !== null && !awaitingDelivery.current) {
        hydratedSettledKey.current = null;
        webView.current?.reload();
      }
      return;
    }
    const nextKey = settledHtmlCardSyncKey(settled);
    if (hydratedSettledKey.current === nextKey) return;
    hydratedSettledKey.current = nextKey;
    postToPage(webView.current, htmlRenderSettledMessage(toHtmlRenderSettledState(settled)));
  }, [loaded, settled]);
  const restart = () => {
    page.reset();
    crashes.current += 1;
    if (crashes.current > 1) {
      props.onLoadError?.();
      return;
    }
    setSelected("");
    shownTheme.current = null;
    hydratedSettledKey.current = null;
    setLoaded(false);
    setOverflow(NO_OVERFLOW);
    setGeneration((value) => value + 1);
  };
  const cutLoad = useCutWebViewLoad(() => props.onLoadError?.());
  // On iOS, a nested scrollable WKWebView steals vertical drags from the outer chat scroll view
  // because nestedScrollEnabled is Android-only; full-screen mode keeps scrolling enabled.
  const detectNestedOverflow = props.nested && Platform.OS !== "ios";
  const scrollable = !props.nested || (detectNestedOverflow && (overflow.x || overflow.y));
  return (
    <View
      ref={container}
      collapsable={false}
      style={
        props.nested
          ? { flex: 1 }
          : {
              flex: 1,
              paddingHorizontal: FULL_SCREEN_GUTTER,
              backgroundColor: theme.variables["--background"],
            }
      }
    >
      <ScrawlWebView
        key={generation}
        scrawl={props.nested ? undefined : props.scrawl}
        backgroundColor={theme.variables["--background"]}
        ref={webView}
        source={source}
        accessibilityLabel={props.title}
        style={{ flex: 1, backgroundColor: "transparent" }}
        allowsInlineMediaPlayback
        contentInsetAdjustmentBehavior={props.nested ? "never" : "automatic"}
        bounces={!props.nested}
        showsVerticalScrollIndicator={!props.nested}
        showsHorizontalScrollIndicator={!props.nested}
        scrollEnabled={scrollable}
        decelerationRate={webViewDecelerationRate}
        // Android's patched WebView always keeps horizontal drags. Only pages
        // with vertical overflow hold vertical drags until they reach an edge.
        nestedScrollEnabled={props.nested && overflow.y}
        overScrollMode={props.nested ? "never" : "always"}
        originWhitelist={["*"]}
        onShouldStartLoadWithRequest={(request) => {
          if (
            request.isTopFrame === false ||
            withoutFragment(request.url) === withoutFragment(props.uri)
          ) {
            return true;
          }
          if (
            (Platform.OS !== "ios" || request.navigationType === "click") &&
            !/^https?:/i.test(request.url)
          ) {
            void tryOpenInAppLink(request.url);
          }
          return false;
        }}
        onOpenWindow={(event) => {
          const url = event.nativeEvent.targetUrl;
          if (/^https?:/i.test(url)) void openLink(url);
          else void tryOpenInAppLink(url);
        }}
        onLoadStart={() => {
          page.reset();
          cutLoad.handleLoadStart();
        }}
        onLoadProgress={cutLoad.handleLoadProgress}
        onLoad={(event) => void (event.nativeEvent.loading || props.onLoad?.())}
        onLoadEnd={() => {
          cutLoad.handleLoadEnd();
          setLoaded(true);
          shownTheme.current = theme;
          hydratedSettledKey.current = null;
          if (theme !== initialTheme) postToPage(webView.current, htmlRenderThemeMessage(theme));
          if (settled !== null) {
            hydratedSettledKey.current = settledHtmlCardSyncKey(settled);
            postToPage(
              webView.current,
              htmlRenderSettledMessage(toHtmlRenderSettledState(settled)),
            );
          }
        }}
        onError={props.onLoadError}
        onHttpError={props.onLoadError}
        onContentProcessDidTerminate={restart}
        onRenderProcessGone={restart}
        injectedJavaScript={
          (props.inlineFrame ? SETTLED_SIZE_SCRIPT : "") +
          (detectNestedOverflow ? OVERFLOW_SCRIPT : "") +
          HTML_RENDER_NATIVE_OPEN_IMAGE_SCRIPT +
          HTML_RENDER_NATIVE_SELECTION_SCRIPT
        }
        onMessage={(event: WebViewMessageEvent) => {
          const message = parseMessage(event.nativeEvent.data);
          const size = readHtmlRenderContentSize(message);
          if (size) {
            const frame = props.inlineFrame;
            reportHeight(size.height, frame?.movement);
            if (frame && settled) {
              page.measure(
                frame.render,
                frame.width,
                settled,
                size,
                performance.now(),
                frame.beforeResize,
              );
            }
            return;
          }
          const request = readHtmlRenderReplyRequest(message);
          if (request) {
            const view = webView.current;
            if (!view) return;
            if (masking) {
              postToPage(view, htmlRenderReplyResult(request.id, "unavailable"));
              return;
            }
            const thread = props.thread;
            const { action } = request;
            void handleReply(request, {
              attachmentId: props.attachmentId,
              available: () => {
                if (!thread || webView.current !== view || !isCurrent(thread)) return false;
                const shell = readThreadShell(thread);
                return (
                  !!shell &&
                  !isProviderNativeSubagentThread(shell.source) &&
                  readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope) &&
                  appAtomRegistry.get(
                    environmentPresentations.connectionPhaseAtom(thread.environmentId),
                  ) === "connected"
                );
              },
              confirm: async (text) => {
                if (action !== "send") await waitForComposerDraftsLoaded();
                const answer =
                  action === "send" && thread
                    ? getAnsweredHtmlCard(thread, {
                        attachmentId: props.attachmentId,
                        cardId: request.cardId,
                      })
                    : null;
                if (answer?.pending) {
                  Dialog.alert(m(msg("This answer is waiting in the outbox.")));
                  return false;
                }
                const alreadySettled = answer !== null || settled !== null;
                const title =
                  action === "send"
                    ? alreadySettled
                      ? m(msg`You already sent an action from this card. Send again?`)
                      : m(msg`Send this message from ${{ server: props.title }}?`)
                    : m(msg("Draft"));
                const confirmText =
                  action === "send"
                    ? m(msg({ context: "verb, sends the message" })`Send`)
                    : action === "append"
                      ? m(msg("Add to chat"))
                      : m(msg({ context: "verb, replaces the draft" })`Replace`);
                return new Promise<boolean>((resolve) => {
                  void Dialog.confirm({
                    title,
                    message: text,
                    confirmText,
                    onConfirm: () => resolve(true),
                    onCancel: () => resolve(false),
                  });
                });
              },
              apply: async (text) => {
                if (!thread) return false;
                const { environmentId, threadId } = thread;
                const messageId = MessageId.make(uuidv4());
                if (action === "send") {
                  const createdAt = new Date().toISOString();
                  const answer = {
                    ...(request.cardId ? { cardId: request.cardId } : {}),
                    ...(request.actionId ? { actionId: request.actionId } : {}),
                    ...(request.actionKind ? { actionKind: request.actionKind } : {}),
                  };
                  if (props.attachmentId) {
                    // The page shows this tap as busy until the server has it.
                    awaitingDelivery.current = true;
                    hydratedSettledKey.current = settledHtmlCardSyncKey({
                      environmentId,
                      threadId,
                      attachmentId: props.attachmentId,
                      ...answer,
                      sentAt: createdAt,
                    });
                  }
                  await enqueueThreadOutboxMessage({
                    environmentId,
                    threadId,
                    messageId,
                    commandId: CommandId.make(uuidv4()),
                    text,
                    attachments: [],
                    dispatchMode: "queue",
                    joinsRunningTurn: true,
                    creationSource: "html_card",
                    ...(props.attachmentId
                      ? { htmlCard: { attachmentId: props.attachmentId, ...answer } }
                      : {}),
                    createdAt,
                  });
                } else {
                  const key = scopedThreadKey(environmentId, threadId);
                  if (action === "append") {
                    if (text !== "") appendComposerDraftText(key, text);
                  } else {
                    setComposerDraftText(key, text);
                  }
                  if (text.trim() !== "") markComposerDraftHtmlCardTainted(key);
                  requestComposerFocus(key);
                }
                recordHtmlCardAction(thread, action, {
                  cardId: request.cardId,
                  actionId: request.actionId,
                  actionKind: request.actionKind,
                });
                return action !== "send" || waitForThreadOutboxDelivery({ ...thread, messageId });
              },
            }).then((reply) => {
              if (action === "send") {
                awaitingDelivery.current = false;
                if (!reply.result.ok) hydratedSettledKey.current = null;
              }
              if (webView.current === view) {
                postToPage(view, reply);
                // Cards from older servers stop waiting for the reply after two minutes; this reaches them.
                if (reply.result.ok && action === "send" && request.cardId !== undefined) {
                  postToPage(view, htmlRenderSettledMessage(request));
                }
              }
              if (reply.result.ok && action !== "send" && !props.nested && navigation.canGoBack()) {
                navigation.goBack();
              }
            });
            return;
          }
          const image = imagePreviewSource(message);
          if (image !== null) {
            setPreview(image);
            return;
          }
          const selection = readHtmlRenderSelection(message);
          if (selection !== undefined) setSelected(selection?.text ?? "");
          if (selection && props.nested) {
            container.current?.measureInWindow((_x, top, _width, height) =>
              setCiteTop(
                htmlRenderCiteTop({
                  selection,
                  frame: { top, height },
                  screen: { top: 0, height: Dimensions.get("window").height },
                }),
              ),
            );
          }
          const next = detectNestedOverflow ? readOverflowMessage(message) : null;
          if (next !== null) setOverflow(next);
        }}
      />
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
      {props.onCite && selected ? (
        <Pressable
          accessibilityRole="button"
          className="absolute right-3 justify-center rounded-lg bg-card px-4 py-2"
          style={{
            top: props.nested ? citeTop : barOverlap + 8,
            minHeight: HTML_RENDER_CITE_HEIGHT,
          }}
          onPress={() => {
            if (selected.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) {
              Dialog.alert(
                gt`Quote is too long`,
                gt`Select up to ${{ max: ASSISTANT_CITATION_MAX_TEXT_LENGTH.toLocaleString(locale) }} characters to cite.`,
              );
              return;
            }
            if (props.onCite?.(selected)) setSelected("");
          }}
        >
          <Text className="text-foreground">{gt({
            context: "verb, quote selected text",
          })`Cite`}</Text>
        </Pressable>
      ) : null}
      {loaded ? null : (
        <View pointerEvents="none" className="absolute inset-0 items-center justify-center">
          <AppActivityIndicator />
        </View>
      )}
    </View>
  );
}

/** Mounted only for a page that failed: a thread can show many that need not follow the connection. */
function NewSessionListener(props: {
  readonly environmentId: EnvironmentId;
  readonly onSession: () => void;
}) {
  useNewSession(props.environmentId, props.onSession);
  return null;
}

type HtmlRenderEntry = Extract<ThreadFeedEntry, { type: "html-render" }>;

export const ThreadHtmlRender = memo(function ThreadHtmlRender(props: {
  readonly thread: ScopedThreadRef;
  /** Pass a stable callback, so the memo holds. */
  readonly onCiteAssistantText?:
    | ((citation: AssistantCitation, source?: CitationSource) => boolean)
    | undefined;
  readonly citeItemId: string | undefined;
  readonly entry: HtmlRenderEntry;
  readonly frameHeight: number;
  readonly frameWidth: number;
  readonly beforeResize: (id: string) => void;
  readonly iconColor: ColorValue;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { attachmentId, title } = props.entry.render;
  const movement = useContext(HtmlCardFeed)?.movement;
  const { citeItemId, onCiteAssistantText } = props;
  const onCite =
    htmlRenderQuotes.offered && citeItemId && onCiteAssistantText
      ? (text: string) =>
          onCiteAssistantText(htmlRenderCitation(props.thread, citeItemId, text), {
            htmlCard: true,
          })
      : undefined;
  const fileName = htmlRenderFileName(title);
  const resource = {
    _tag: "attachment" as const,
    attachmentId,
    fileName,
    mimeType: "text/html",
    disposition: "inline" as const,
  };
  const asset = useAssetUrlState(props.thread.environmentId, resource);
  const refresh = () => refreshAssetUrl(props.thread.environmentId, resource).catch(() => null);
  // Signed URLs are re-minted periodically; following them would reload the page.
  const [uri, setUri] = useState<string | null>(() =>
    asset._tag === "Success" ? asset.url : null,
  );
  if (uri === null && asset._tag === "Success") setUri(asset.url);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retried = useRef(false);
  const handleLoadError = () => {
    if (retried.current) {
      setFailed(true);
      return;
    }
    retried.current = true;
    void refresh().then((next) => {
      setFailed(next === null);
      if (next === null) return;
      if (next !== uri) setUri(next);
      else setAttempt((value) => value + 1);
    });
  };
  const reload = () => {
    retried.current = false;
    setFailed(false);
    if (uri === null) void refresh().then((next) => next !== null && setUri(next));
  };

  return (
    <View style={{ marginBottom: ROW_BOTTOM_MARGIN }}>
      <View style={{ height: ACTION_ROW_HEIGHT }} className="flex-row items-start justify-end">
        {uri !== null && !failed ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Open ${{ title }}`}
            hitSlop={8}
            className="h-7 w-7 items-center justify-center rounded-full border border-border/60 bg-card/80"
            onPress={() =>
              navigation.navigate("ThreadAttachment", {
                environmentId: String(props.thread.environmentId),
                threadId: String(props.thread.threadId),
                attachmentId,
                name: fileName,
                mimeType: "text/html",
                sizeBytes: "0",
                htmlRender: "1",
                ...(props.citeItemId ? { citeItemId: props.citeItemId } : {}),
              })
            }
          >
            <SymbolView
              name="arrow.up.left.and.arrow.down.right"
              size={12}
              tintColor={props.iconColor}
              type="monochrome"
            />
          </Pressable>
        ) : null}
      </View>
      <View onLayout={movement?.moved} style={{ height: props.frameHeight }}>
        {uri !== null && !failed ? (
          <HtmlRenderWebView
            thread={props.thread}
            attachmentId={attachmentId}
            key={`${uri}:${attempt}`}
            uri={uri}
            title={title}
            onCite={onCite}
            nested
            inlineFrame={{
              render: props.entry.render,
              width: props.frameWidth,
              movement,
              beforeResize: () => {
                movement?.moved();
                props.beforeResize(props.entry.id);
              },
            }}
            onLoadError={handleLoadError}
          />
        ) : failed || asset._tag === "Failure" ? (
          <>
            {failed ? (
              <NewSessionListener
                environmentId={props.thread.environmentId}
                onSession={() => {
                  retried.current = false;
                  handleLoadError();
                }}
              />
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Reload ${{ title }}`}
              className="flex-1 items-center justify-center"
              onPress={reload}
            >
              <Text className="text-sm text-foreground-muted">
                <T>Page unavailable</T>
              </Text>
            </Pressable>
          </>
        ) : (
          <View className="flex-1 items-center justify-center">
            <AppActivityIndicator />
          </View>
        )}
      </View>
      {props.entry.turnItemId ? (
        <NativeCardBar key={attachmentId} thread={props.thread} entry={props.entry} />
      ) : null}
    </View>
  );
});

export const HtmlCardFeed = createContext<{
  movement: HtmlCardMovement;
  queued: readonly QueuedThreadMessage[];
} | null>(null);

function NativeCardBar({ thread, entry }: { thread: ScopedThreadRef; entry: HtmlRenderEntry }) {
  const feed = useContext(HtmlCardFeed);
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(thread.environmentId),
    (config) => config?.environment.capabilities.htmlCardActions === true,
  );
  const offers = useAtomValue(
    environmentThreadDetails.threadAtom(thread),
    (value) => value?.projection.offeredHtmlCards,
  );
  const answers = useAtomValue(
    environmentThreadDetails.threadAtom(thread),
    (value) => value?.projection.answeredHtmlCards,
  );
  const denied = useEnvironmentScopeDenied(thread.environmentId, AuthOrchestrationOperateScope);
  const gt = useGT();
  const pending = feed?.queued.find(
    (message) => message.htmlCardAction?.attachmentId === entry.render.attachmentId,
  )?.htmlCardAction;
  const bar = htmlCardBar({
    ...entry,
    turnItemId: entry.turnItemId,
    offers,
    threadId: thread.threadId,
    supported: supported && !denied,
    answers,
    pending,
  });
  if (!bar || !feed) return null;
  return (
    <View className="mt-2 gap-2">
      {bar.answered ? (
        <Text
          style={{ writingDirection: "ltr" }}
          className="text-sm text-foreground-muted"
        >{gt`Answered: ${{ label: bar.answered }}`}</Text>
      ) : bar.pending ? (
        <Text
          style={{ writingDirection: "ltr" }}
          className="text-sm text-foreground-muted"
        >{gt`Pending: ${{ label: bar.pending }}`}</Text>
      ) : (
        <NativeActions bar={bar} thread={thread} movement={feed.movement} />
      )}
      <Text className="font-mono text-xs text-foreground-muted" style={{ writingDirection: "ltr" }}>
        {bar.refText}
      </Text>
    </View>
  );
}

function NativeActions({
  thread,
  bar,
  movement,
}: {
  thread: ScopedThreadRef;
  bar: NonNullable<ReturnType<typeof htmlCardBar>>;
  movement: HtmlCardMovement;
}) {
  const blocked = useSyncExternalStore(movement.subscribe, movement.blocked);
  const press = useRef<ReturnType<typeof beginHtmlCardPress> | undefined>(undefined);
  const buttons = useRef(new Map<number, ViewInstance>());
  const busy = useRef(false);
  const gt = useGT();
  const navigation = useNavigation();
  return (
    <View onLayout={movement.moved} className="gap-2" style={{ opacity: blocked ? 0.45 : 1 }}>
      {bar.actions.map((action) => (
        <Pressable
          accessibilityRole="button"
          key={action.label}
          ref={(button) => {
            if (button) buttons.current.set(action.actionIndex, button);
            else buttons.current.delete(action.actionIndex);
          }}
          disabled={blocked}
          className="min-h-11 justify-center rounded-xl border border-border px-3 py-2 active:opacity-60"
          onPressIn={() => {
            const target = buttons.current.get(action.actionIndex);
            press.current = beginHtmlCardPress(movement, action.label, (done) => {
              if (!target || target !== buttons.current.get(action.actionIndex))
                return done(undefined);
              target.measureInWindow((x, y, width, height) =>
                done(visibleCardRect({ x, y, width, height }, Dimensions.get("window"))),
              );
            });
          }}
          onPress={async () => {
            const start = press.current;
            press.current = undefined;
            if (
              !(await acceptHtmlCardPress(movement, action.label, start)) ||
              busy.current ||
              !navigation.isFocused()
            )
              return;
            const shell = readThreadShell(thread);
            if (!shell || isProviderNativeSubagentThread(shell.source)) return;
            busy.current = true;
            try {
              await enqueueThreadOutboxMessage({
                ...thread,
                commandId: CommandId.make(uuidv4()),
                messageId: MessageId.make(uuidv4()),
                text: action.label,
                attachments: [],
                dispatchMode: "queue",
                creationSource: "html_card",
                restoreToDraft: false,
                htmlCardAction: action,
                joinsRunningTurn: true,
                createdAt: new Date().toISOString(),
              });
              recordNativeHtmlCardTap(thread, action);
            } catch {
              Dialog.alert(gt`Could not send message`, gt`Please try again.`);
            }
            busy.current = false;
          }}
        >
          <Text
            style={{ writingDirection: "ltr" }}
            className="text-center font-medium text-foreground"
          >
            {action.label}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}
