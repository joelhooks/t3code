import { ltrCardText } from "./userMessageText.ts";
import { useAtomValue } from "@effect/atom-react";
import { useSyncExternalStore } from "react";
import {
  htmlCardBar,
  createHtmlCardHeightObserver,
  type HtmlCardMovement,
  beginHtmlCardPress,
  acceptHtmlCardPress,
  visibleCardRect,
  recordNativeHtmlCardTap,
} from "@t3tools/client-runtime/html-card-actions";
import monoFont from "../../assets/fonts/MesloLGS-NF-Regular.ttf";
import {
  HTML_RENDER_CITE_HEIGHT,
  htmlRenderQuotes,
  htmlRenderCiteTop,
} from "@t3tools/client-runtime/html-render-citation";
import { citeFromPage } from "./citeFromPage.ts";
import { useComposerQuoteLocked } from "./Composer.tsx";
import { ASSISTANT_CITATION_MAX_TEXT_LENGTH } from "@t3tools/contracts/assistantCitations";
import type { AssetResource } from "@t3tools/contracts/assets";
import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  HTML_RENDER_NATIVE_SELECTION_SCRIPT,
  readHtmlRenderSelection,
  readHtmlRenderContentSize,
  htmlRenderFileName,
  htmlRenderFrameHeight,
  htmlRenderThemeFragment,
  htmlRenderThemeMessage,
  type HtmlRenderReference,
  type HtmlRenderTheme,
  createHtmlRenderReplyHandler,
  htmlRenderSettledMessage,
  readHtmlRenderReplyRequest,
} from "@t3tools/shared/htmlRender";
import { themeColorWithAlpha } from "@t3tools/shared/mobileTheme";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState, useLayoutEffect } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, useRootContext, View, type ViewRef } from "nitro-ui-renderer";

import { currentFormattingLocale, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { refreshAssetUrl, useAssetUrlState, useNewSession } from "../../state/assets.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useUnadjustedBottomInset } from "../../ui/bottomInsets.ts";
import { useSafeArea } from "../../ui/safeArea.ts";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import { type PostToPage, WebView } from "../../ui/WebView.tsx";
import { useTimelineEmbedWidth } from "./embedWidth.ts";
import { useHtmlRenderTheme } from "./htmlRenderTheme.ts";
import { recordHtmlCardAction } from "@t3tools/client-runtime/cartridges";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { randomUUID } from "../../platform/native.ts";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  markComposerDraftHtmlCardTainted,
  readComposerDraft,
  waitForComposerDraftsLoaded,
} from "../../state/composerDrafts.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  readEnvironmentScope,
  serverEnvironment,
  useEnvironmentScope,
} from "../../state/server.ts";
import {
  environmentThreadShells,
  environmentThreadDetails,
  sendMessage,
} from "../../state/threads.ts";
import { confirmAlert, showAlert } from "../../ui/uikit.ts";
import { focusComposer, queueComposerDraft } from "./Composer.tsx";

const ROW_BOTTOM_MARGIN = 8;
const ACTION_ROW_HEIGHT = 32;
const FULL_SCREEN_GUTTER = 16;

const OVERFLOW_MESSAGE_TYPE = "t3-html-render-overflow";

// apps/mobile's HtmlRenderWebView: an inline frame reports whether its page overflows, and only
// then takes scroll gestures from the timeline.
const OVERFLOW_SCRIPT = `(function(){var last;function report(){var d=document.documentElement,b=document.body;var x=Math.max(d.scrollWidth,b?b.scrollWidth:0)>window.innerWidth+1,y=Math.max(d.scrollHeight,b?b.scrollHeight:0)>window.innerHeight+1,o=x+","+y;if(o===last)return;last=o;window.ReactNativeWebView.postMessage(JSON.stringify({type:${JSON.stringify(OVERFLOW_MESSAGE_TYPE)},x:x,y:y}));}report();if(window.ResizeObserver){var r=new ResizeObserver(report);r.observe(document.documentElement);if(document.body)r.observe(document.body);}window.addEventListener("resize",report);})();true;`;

type Overflow = { readonly x: boolean; readonly y: boolean };

const NO_OVERFLOW: Overflow = { x: false, y: false };

function parseMessage(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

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

function htmlRenderResource(attachmentId: string, title: string) {
  return {
    _tag: "attachment",
    attachmentId,
    fileName: htmlRenderFileName(title),
    mimeType: "text/html",
    disposition: "inline",
  } as const;
}

/**
 * An agent's HTML render: only its own document may load in the top frame, and links it opens go
 * to Safari. Theme changes reach the loaded page as host-context messages.
 */
function HtmlRenderFrame(props: {
  readonly thread: ScopedThreadRef;
  readonly attachmentId: string;
  readonly title: string;
  readonly uri: string;
  readonly onCite?: ((text: string) => boolean) | undefined;
  readonly nested: boolean;
  readonly movement?: HtmlCardMovement;
  readonly onLoad: () => void;
  readonly onLoadError?: () => void;
}) {
  const m = useMessages();
  const colors = useTheme();
  const [selected, setSelected] = useState("");
  const { top } = useSafeArea("top");
  const bottomInset = useUnadjustedBottomInset();
  const [citeTop, setCiteTop] = useState(8);
  const container = useRef<ViewRef>(null);
  const root = useRootContext();
  const theme = useHtmlRenderTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const [handleReply] = useState(createHtmlRenderReplyHandler);
  const [reportHeight] = useState(createHtmlCardHeightObserver);
  // A send that got no answer may have arrived, so the next tap repeats it under its ids.
  const unansweredTap = useRef<{
    readonly key: string;
    readonly commandId: CommandId;
    readonly messageId: MessageId;
  } | null>(null);
  const [initialTheme] = useState(theme);
  const [generation, setGeneration] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [overflow, setOverflow] = useState(NO_OVERFLOW);
  const crashes = useRef(0);
  const post = useRef<PostToPage | null>(null);
  const shownTheme = useRef<HtmlRenderTheme | null>(null);
  useEffect(() => {
    if (shownTheme.current === null || shownTheme.current === theme) return;
    shownTheme.current = theme;
    post.current?.(htmlRenderThemeMessage(theme));
  }, [theme]);
  const restart = () => {
    crashes.current += 1;
    if (crashes.current > 1) {
      props.onLoadError?.();
      return;
    }
    setSelected("");
    shownTheme.current = null;
    setLoaded(false);
    setOverflow(NO_OVERFLOW);
    setGeneration((value) => value + 1);
  };
  return (
    <View
      ref={container}
      layout={
        props.nested
          ? { flex: 1 }
          : {
              flex: 1,
              paddingLeft: FULL_SCREEN_GUTTER,
              paddingRight: FULL_SCREEN_GUTTER,
              paddingBottom: bottomInset,
            }
      }
      style={props.nested ? undefined : { background: theme.variables["--background"] }}
    >
      <WebView
        key={generation}
        source={{ url: props.uri + htmlRenderThemeFragment(initialTheme) }}
        layout={{ flex: 1 }}
        opensLinksExternally
        nested={props.nested}
        scrollEnabled={!props.nested || overflow.x || overflow.y}
        injectedScript={(props.nested ? OVERFLOW_SCRIPT : "") + HTML_RENDER_NATIVE_SELECTION_SCRIPT}
        onAttach={(send) => {
          post.current = send;
          return () => {
            if (post.current === send) post.current = null;
          };
        }}
        onLoadEnd={() => {
          setLoaded(true);
          props.onLoad();
          shownTheme.current = theme;
          if (theme !== initialTheme) post.current?.(htmlRenderThemeMessage(theme));
        }}
        onLoadError={() => props.onLoadError?.()}
        onTerminate={restart}
        onMessage={(data) => {
          const message = parseMessage(data);
          const size = readHtmlRenderContentSize(message);
          if (size) return reportHeight(size.height, props.movement);
          const request = readHtmlRenderReplyRequest(message);
          const send = post.current;
          if (request && send) {
            const { environmentId, threadId } = props.thread;
            const { action } = request;
            void handleReply(request, {
              attachmentId: props.attachmentId,
              available: () => {
                const shell = appAtomRegistry.get(
                  environmentThreadShells.threadShellAtom(props.thread),
                );
                return (
                  send === post.current &&
                  navigation.isFocused() &&
                  !!shell &&
                  !isProviderNativeSubagentThread(shell.source) &&
                  readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) &&
                  appAtomRegistry.get(
                    environmentPresentations.connectionPhaseAtom(environmentId),
                  ) === "connected"
                );
              },
              confirm: async (text) => {
                if (action !== "send") await waitForComposerDraftsLoaded();
                return confirmAlert({
                  title:
                    action === "send"
                      ? m(msg`Send this message from ${{ server: props.title }}?`)
                      : m(msg("Draft")),
                  message: text,
                  confirmTitle:
                    action === "send"
                      ? m(msg({ context: "verb, sends the message" })`Send`)
                      : action === "append"
                        ? m(msg("Add to chat"))
                        : m(msg({ context: "verb, replaces the draft" })`Replace`),
                });
              },
              apply: async (text) => {
                if (action === "send") {
                  const key = JSON.stringify([request.cardId, request.actionId, text]);
                  const tap =
                    unansweredTap.current?.key === key
                      ? unansweredTap.current
                      : {
                          key,
                          commandId: CommandId.make(randomUUID()),
                          messageId: MessageId.make(randomUUID()),
                        };
                  const result = await sendMessage({
                    environmentId,
                    threadId,
                    text,
                    joinsRunningTurn: true,
                    ids: tap,
                    creationSource: "html_card",
                  });
                  unansweredTap.current =
                    result !== null && isAtomCommandOutcomeUnknown(result) ? tap : null;
                  if (result?._tag !== "Success") return false;
                  recordHtmlCardAction({ environmentId, threadId }, action, {
                    cardId: request.cardId,
                    actionId: request.actionId,
                    actionKind: request.actionKind,
                  });
                  return true;
                }
                if (action === "replace" || text !== "") {
                  const key = `${environmentId}:${threadId}`;
                  const prefix = action === "append" ? readComposerDraft(key).text : "";
                  queueComposerDraft(props.thread, prefix + text, action);
                  if (text.trim() !== "") markComposerDraftHtmlCardTainted(key);
                }
                focusComposer(props.thread);
                recordHtmlCardAction({ environmentId, threadId }, action, {
                  cardId: request.cardId,
                  actionId: request.actionId,
                  actionKind: request.actionKind,
                });
                return true;
              },
            }).then((reply) => {
              if (post.current === send) {
                send(reply);
                // Cards from older servers stop waiting for the reply after two minutes; this reaches them.
                if (reply.result.ok && action === "send" && request.cardId !== undefined) {
                  send(htmlRenderSettledMessage(request));
                }
              }
              if (reply.result.ok && action !== "send" && !props.nested && navigation.canGoBack()) {
                navigation.goBack();
              }
            });
            return;
          }
          const selection = readHtmlRenderSelection(message);
          if (selection !== undefined) setSelected(selection?.text ?? "");
          if (selection && props.nested && container.current) {
            const frame = container.current.getFrameInWindow();
            const screen = root.view.getFrameInWindow();
            setCiteTop(
              htmlRenderCiteTop({
                selection,
                frame: { top: frame.y, height: frame.height },
                screen: { top: screen.y, height: screen.height },
              }),
            );
          }
          const next = props.nested ? readOverflowMessage(message) : null;
          if (next !== null) setOverflow(next);
        }}
      />
      {props.onCite && selected ? (
        <Pressable
          layout={{
            position: "absolute",
            top: props.nested ? citeTop : top + 8,
            right: 12,
            padding: 10,
            minHeight: HTML_RENDER_CITE_HEIGHT,
            justifyContent: "center",
          }}
          style={{ background: colors.card, cornerRadius: 10 }}
          onPress={() => {
            if (selected.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH) {
              alert(
                m(msg("Quote is too long")),
                m(
                  msg`Select up to ${{ max: ASSISTANT_CITATION_MAX_TEXT_LENGTH.toLocaleString(currentFormattingLocale()) }} characters to cite.`,
                ),
              );
              return;
            }
            if (props.onCite?.(selected)) setSelected("");
          }}
        >
          <Text color={colors.foreground}>
            {m(msg({ context: "verb, quote selected text" })`Cite`)}
          </Text>
        </Pressable>
      ) : null}
      {loaded ? null : (
        <View
          layout={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <ActivityIndicator />
        </View>
      )}
    </View>
  );
}

/** A page's URL while it can be shown. A failed load is tried once more by itself. */
function useHtmlRenderPage(environmentId: EnvironmentId, resource: AssetResource) {
  const asset = useAssetUrlState(environmentId, resource);
  // Signed URLs are re-minted periodically; following them would reload the page.
  const [uri, setUri] = useState<string | null>(null);
  if (uri === null && asset._tag === "Success") setUri(asset.url);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retried = useRef(false);
  const loaded = useRef(false);
  const handleLoadError = () => {
    if (retried.current) {
      setFailed(true);
      return;
    }
    retried.current = true;
    void refreshAssetUrl(environmentId, resource).then((next) => {
      loaded.current = false;
      setFailed(next === null);
      if (next === null) return;
      if (next !== uri) setUri(next);
      else setAttempt((value) => value + 1);
    });
  };
  const reload = () => {
    retried.current = false;
    setFailed(false);
    if (uri === null) {
      void refreshAssetUrl(environmentId, resource).then((next) => next !== null && setUri(next));
    }
  };
  return {
    uri: failed ? null : uri,
    key: `${uri}:${attempt}`,
    failed: failed || (uri === null && asset._tag === "Failure"),
    handleLoad: () => {
      loaded.current = true;
    },
    handleLoadError,
    /** Loads a page again that failed or has not finished. */
    handleNewSession: () => {
      if (uri === null || (loaded.current && !failed)) return;
      retried.current = false;
      handleLoadError();
    },
    reload,
  };
}

/** Mounted only for a page that failed: a thread can show many that need not follow the connection. */
function NewSessionListener(props: {
  readonly environmentId: EnvironmentId;
  readonly onSession: () => void;
}) {
  useNewSession(props.environmentId, props.onSession);
  return null;
}

function PageUnavailable(props: { readonly onReload: () => void }) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <Pressable
      onPress={props.onReload}
      layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}
    >
      <Text fontSize={14} color={theme.muted}>
        {m(msg("Page unavailable"))}
      </Text>
    </Pressable>
  );
}

/** apps/mobile's ThreadHtmlRender: the page at its measured height, with a full-screen button. */
export function TimelineHtmlRender(props: {
  readonly movement: HtmlCardMovement;
  readonly turnItemId: TurnItemId | undefined;
  readonly sourceThreadId: ThreadId;
  readonly visibility: string;
  readonly citeItemId: TurnItemId | undefined;
  readonly canQuote: boolean;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly render: HtmlRenderReference;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const width = useTimelineEmbedWidth();
  const { attachmentId, title } = props.render;
  const height = htmlRenderFrameHeight(props.render, width);
  const previousHeight = useRef(height);
  useLayoutEffect(() => {
    if (height !== previousHeight.current) props.movement.moved();
    previousHeight.current = height;
  }, [height, props.movement]);
  const resource = htmlRenderResource(attachmentId, title);
  const page = useHtmlRenderPage(props.environmentId, resource);
  return (
    <View layout={{ paddingLeft: 16, paddingRight: 16, marginBottom: ROW_BOTTOM_MARGIN }}>
      <View
        layout={{
          height: ACTION_ROW_HEIGHT,
          flexDirection: "row",
          alignItems: "flex-start",
          justifyContent: "flex-end",
        }}
      >
        {page.uri !== null ? (
          <Pressable
            onPress={() =>
              navigation.navigate("HtmlRender", {
                environmentId: props.environmentId,
                threadId: props.threadId,
                ...(props.citeItemId ? { citeItemId: props.citeItemId } : {}),
                attachmentId,
                title,
              })
            }
            accessibilityTitle={m(msg`Open ${{ title }}`)}
            layout={{
              width: 28,
              height: 28,
              alignItems: "center",
              justifyContent: "center",
              borderWidth: 1,
            }}
            style={{
              background: themeColorWithAlpha(theme.card, 0.8),
              borderColor: themeColorWithAlpha(theme.border, 0.6),
              cornerRadius: 14,
            }}
          >
            <Icon name="arrow.up.left.and.arrow.down.right" size={12} color={theme.iconSubtle} />
          </Pressable>
        ) : null}
      </View>
      <View layout={{ height }}>
        {page.uri !== null ? (
          <HtmlRenderFrame
            key={page.key}
            thread={{ environmentId: props.environmentId, threadId: props.threadId }}
            attachmentId={attachmentId}
            title={title}
            uri={page.uri}
            onCite={
              htmlRenderQuotes.offered && props.citeItemId && props.canQuote
                ? (text) => citeFromPage(props, props.citeItemId!, text)
                : undefined
            }
            nested
            movement={props.movement}
            onLoad={page.handleLoad}
            onLoadError={page.handleLoadError}
          />
        ) : page.failed ? (
          <>
            <NewSessionListener
              environmentId={props.environmentId}
              onSession={page.handleNewSession}
            />
            <PageUnavailable onReload={page.reload} />
          </>
        ) : (
          <View layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
            <ActivityIndicator />
          </View>
        )}
      </View>
      {props.turnItemId ? <NativeCardBar key={attachmentId} {...props} /> : null}
    </View>
  );
}

function NativeCardBar(props: Parameters<typeof TimelineHtmlRender>[0]) {
  const theme = useTheme();
  const m = useMessages();
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(props.environmentId),
    (config) => config?.environment.capabilities.htmlCardActions === true,
  );
  const canSend = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  const connected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(props.environmentId)) === "connected";
  const answers = useAtomValue(
    environmentThreadDetails.threadAtom(props),
    (value) => value?.projection.answeredHtmlCards,
  );
  const offers = useAtomValue(
    environmentThreadDetails.threadAtom(props),
    (value) => value?.projection.offeredHtmlCards,
  );
  const bar = htmlCardBar({
    ...props,
    offers,
    supported: supported && canSend && connected,
    answers,
  });
  if (!bar) return null;
  return (
    <View layout={{ marginTop: 8, gap: 6 }}>
      {bar.answered ? (
        <Text fontSize={14} color={theme.muted}>
          {ltrCardText(m(msg`Answered: ${{ label: bar.answered }}`))}
        </Text>
      ) : (
        <NativeActions thread={props} movement={props.movement} bar={bar} />
      )}
      <Text font={monoFont} fontSize={12} color={theme.muted}>
        {ltrCardText(bar.refText)}
      </Text>
    </View>
  );
}

function NativeActions({
  thread,
  movement,
  bar,
}: {
  thread: ScopedThreadRef;
  movement: HtmlCardMovement;
  bar: NonNullable<ReturnType<typeof htmlCardBar>>;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const blocked = useSyncExternalStore(movement.subscribe, movement.blocked);
  const [sending, setSending] = useState(false);
  const root = useRootContext();
  const buttons = useRef(new Map<number, ViewRef>());
  const press = useRef<ReturnType<typeof beginHtmlCardPress> | undefined>(undefined);
  return (
    <View layout={{ gap: 8 }} style={{ opacity: blocked || sending ? 0.45 : 1 }}>
      {bar.actions.map((action) => (
        <View
          key={action.label}
          ref={(button) => {
            if (button) buttons.current.set(action.actionIndex, button);
            else buttons.current.delete(action.actionIndex);
          }}
        >
          <Pressable
            disabled={blocked || sending}
            layout={{ minHeight: 44, justifyContent: "center", padding: 12, borderWidth: 1 }}
            style={{
              background: theme.card,
              cornerRadius: 12,
              borderColor: theme.border,
            }}
            onPressStart={() => {
              const button = buttons.current.get(action.actionIndex);
              press.current = beginHtmlCardPress(movement, action.label, (done) => {
                if (!button || buttons.current.get(action.actionIndex) !== button)
                  return done(undefined);
                done(visibleCardRect(button.getFrameInWindow(), root.view.getFrame()));
              });
            }}
            onPressCancel={() => {
              press.current = undefined;
            }}
            onPress={async () => {
              const accept = press.current;
              press.current = undefined;
              if (
                !(await acceptHtmlCardPress(movement, action.label, accept)) ||
                sending ||
                !navigation.isFocused()
              )
                return;
              const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(thread));
              if (!shell || isProviderNativeSubagentThread(shell.source)) return;
              setSending(true);
              const result = await sendMessage({
                environmentId: thread.environmentId,
                threadId: thread.threadId,
                text: "",
                creationSource: "html_card",
                htmlCardAction: action,
                joinsRunningTurn: true,
              });
              if (result?._tag === "Success") recordNativeHtmlCardTap(thread, action);
              else {
                setSending(false);
                const error = result?._tag === "Failure" && squashAtomCommandFailure(result);
                void showAlert(
                  m(msg("Could not send message")),
                  error instanceof Error ? error.message : m(msg("Please try again.")),
                );
              }
            }}
          >
            <Text color={theme.foreground} fontSize={16} textAlign="center">
              {ltrCardText(action.label)}
            </Text>
          </Pressable>
        </View>
      ))}
    </View>
  );
}

/** A render full screen, as apps/mobile's attachment screen shows one. */
export function HtmlRenderScreen() {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const theme = useTheme();
  const params = useRoute().params as DetailRoutes["HtmlRender"];
  const locked = useComposerQuoteLocked(params);
  const resource = htmlRenderResource(params.attachmentId, params.title);
  const page = useHtmlRenderPage(params.environmentId, resource);
  // Android sets no time limit, so a load over a connection that went silent never fails.
  useNewSession(params.environmentId, page.handleNewSession);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      {page.uri !== null ? (
        <HtmlRenderFrame
          key={page.key}
          thread={params}
          attachmentId={params.attachmentId}
          title={params.title}
          uri={page.uri}
          onCite={
            htmlRenderQuotes.offered && params.citeItemId && !locked
              ? (text) => {
                  const inserted = citeFromPage(params, params.citeItemId!, text);
                  if (inserted) navigation.goBack();
                  return inserted;
                }
              : undefined
          }
          nested={false}
          onLoad={page.handleLoad}
          onLoadError={page.handleLoadError}
        />
      ) : page.failed ? (
        <PageUnavailable onReload={page.reload} />
      ) : (
        <View layout={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <ActivityIndicator />
        </View>
      )}
    </View>
  );
}
