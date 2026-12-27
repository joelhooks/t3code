import {
  buildDecisionInboxQueue,
  decisionDisplayText,
  decisionOriginLabel,
  decisionItemKey,
  decisionDraftStoreKey,
  resolveDecisionAnswerDraft,
  type DecisionInboxQueue,
  type DecisionQueueSelection,
} from "@t3tools/client-runtime/cartridges";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type {
  DecisionInboxItem,
  DecisionInboxListResponse,
} from "@t3tools/contracts/decisionInbox";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View, type ScrollViewInstance } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  Extrapolation,
  interpolate,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type EntryExitAnimationFunction,
} from "react-native-reanimated";

import { tap } from "../diagnostics/uiTapCounts";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { Menu } from "../../components/ui/Menu";
import {
  findAppBarMenuItem,
  menuActionsFromAppBarItems,
} from "../../components/ui/menuActionItems";
import { Notice } from "../../components/ui/Notice";
import { Toast } from "../../components/ui/Toast";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useReduceMotionEnabled } from "../../lib/appState";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { dismissKeyboard } from "../../lib/dismissKeyboard";
import { appAtomRegistry } from "../../state/atom-registry";
import type { PolledState } from "../../state/polled-resource";
import { useEnvironmentScopeDenied } from "../../state/session";
import { useAccentPalette } from "../settings/appearance/useAccentPalette";
import { AnimatedDisclosure } from "./AnimatedDisclosure";
import { DecisionCard } from "./DecisionCard";
import {
  ALL_CAUGHT_UP_CHECKMARK_ENTERING,
  ALL_CAUGHT_UP_ENTERING,
  CARD_ADVANCE_ENTERING,
  CARD_EXIT_ADVANCE,
  CARD_EXIT_RESTORE,
  CARD_EXIT_SELECT,
  CARD_RESTORE_ENTERING,
  CARD_SELECT_ENTERING,
  DETAIL_COMPLETE_EXIT_TIMING,
  DETAIL_ENTER_TIMING,
  DETAIL_EXIT_TIMING,
  HIDE_BUTTON_ENTERING,
  HIDE_BUTTON_EXITING,
  QUEUE_ROW_ENTERING,
  QUEUE_ROW_EXITING,
  QUEUE_ROW_LAYOUT,
  SPLIT_WORKSPACE_EXITING,
  URGENT_EMPTY_ENTERING,
  buildCardAdvanceExit,
  buildCardRestoreExit,
  buildCardSelectExit,
} from "./decisionInboxAnimations";
import { formatDecisionAge } from "./decisionLabels";
import {
  completeDecisionNoteSend,
  decisionDraftsAtom,
  decisionInbox,
  decisionInboxScrollToTopRequestAtom,
  decisionInboxToastAtom,
  decisionOpenItemKeyAtom,
  decisionSubmissionsAtom,
  decisionTransitionAtom,
  decisionWaitingExpandedAtom,
  dismissDecisionInboxToast,
  prepareDecisionTransition,
  recheckUnknownDecisionSubmission,
  setDecisionDraft,
  setDecisionOpenItemKey,
  setDecisionWaitingExpanded,
  showDecisionInboxToast,
  submitDecisionAction,
} from "./decisionInboxStore";
import {
  resolveActiveDecisionSelection,
  resolveFoldedDetailDismissStyle,
  shouldAnimateDecisionCardEnter,
} from "./decisionInboxTransitions";
import { useActiveDecisionSideChatStatusForItem } from "./decisionSideChatStore";
import type { DecisionSideChatNoteResult } from "./useDecisionSideChat";

const SPLIT_MIN_WIDTH = 600;
const WIDE_SPLIT_MIN_WIDTH = 760;
const QUEUE_PARALLAX_RATIO = 0.22;
const SWIPE_BACK_EDGE_WIDTH = 44;
const SWIPE_BACK_THRESHOLD = 0.35;
const SWIPE_BACK_VELOCITY = 600;
const DETAIL_DISMISS_SLIDE = 0;
const DETAIL_DISMISS_COMPLETE = 1;

function sameSelection(
  a: DecisionQueueSelection | null,
  b: DecisionQueueSelection | null,
): boolean {
  return (
    a === b ||
    (a !== null &&
      b !== null &&
      a.item === b.item &&
      a.index === b.index &&
      a.items.length === b.items.length)
  );
}

export function DecisionInboxView(props: {
  readonly environmentId: EnvironmentId;
  readonly homeLabel: string;
  readonly inbox: PolledState<DecisionInboxListResponse>;
  readonly connected: boolean;
  readonly width: number;
  readonly insets: {
    readonly top: number;
    readonly left: number;
    readonly right: number;
    readonly bottom: number;
  };
  readonly moreMenu?: AppBarMenu | null;
  readonly startingSideChatItemKey?: string | null;
  readonly sendingNoteItemKey?: string | null;
  readonly onAskHome: (item: DecisionInboxItem) => void;
  readonly onSendNote: (
    item: DecisionInboxItem,
    note: string,
  ) => Promise<DecisionSideChatNoteResult>;
}) {
  const gt = useGT();
  const m = useMessages();
  const palette = useAccentPalette();
  const { colors } = useControlTheme();
  const reduceMotion = useReduceMotionEnabled();
  const { environmentId, insets } = props;
  const nowMs = useNowMinuteMs();
  const detailScrollRef = useRef<ScrollViewInstance>(null);

  const drafts = useAtomValue(decisionDraftsAtom);
  const submissions = useAtomValue(decisionSubmissionsAtom);
  const openItemKey = useAtomValue(decisionOpenItemKeyAtom);
  const transition = useAtomValue(decisionTransitionAtom);
  const waitingExpanded = useAtomValue(decisionWaitingExpandedAtom);
  const toast = useAtomValue(decisionInboxToastAtom);
  const canAnswer = !useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);

  const usableWidth = props.width - insets.left - insets.right;
  const split = usableWidth >= SPLIT_MIN_WIDTH;
  const listWidth = usableWidth >= WIDE_SPLIT_MIN_WIDTH ? 280 : 240;

  const queue = buildDecisionInboxQueue(props.inbox.value?.items ?? []);
  const selection = resolveActiveDecisionSelection({
    queue,
    openItemKey,
    split,
    submissions,
    environmentId,
    pinnedSelection:
      transition.pinnedEnvironmentId === environmentId ? transition.pinnedSelection : null,
  });
  const totalOpen = queue.urgent.length + queue.waiting.length;
  const showEmptyScreen = totalOpen === 0 && selection === null;
  const unconfigured = props.inbox.value !== null && props.inbox.value.source === null;
  const outOfDate = props.inbox.error !== null || !props.connected;
  const outOfDateNotice =
    outOfDate && totalOpen > 0
      ? gt`Couldn't refresh the inbox. These items may be out of date.`
      : null;
  const moreMenu = props.moreMenu ?? null;

  const detailVisible = !split && selection !== null;
  const [retainedSelection, setRetainedSelection] = useState<DecisionQueueSelection | null>(
    detailVisible ? selection : null,
  );
  if (detailVisible && !sameSelection(selection, retainedSelection)) {
    setRetainedSelection(selection);
  } else if ((split || reduceMotion) && !detailVisible && retainedSelection !== null) {
    setRetainedSelection(null);
  }
  const foldedSelection = !split ? (selection ?? retainedSelection) : null;
  const detailMounted = foldedSelection !== null;
  const foldedDismissStyle = resolveFoldedDetailDismissStyle({
    transition,
    retainedSelection,
  });

  const containerWidth = useSharedValue(props.width);
  const detailProgress = useSharedValue(detailVisible ? 1 : 0);
  const detailDismissMode = useSharedValue(DETAIL_DISMISS_SLIDE);
  const cardExitMode = useSharedValue(CARD_EXIT_SELECT);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels folded detail slide animation on unmount
  useLayoutEffect(
    () => () => {
      cancelAnimation(detailProgress);
    },
    [detailProgress],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the Reanimated width shared value aligned with container layout width
  useEffect(() => {
    containerWidth.set(props.width);
  }, [containerWidth, props.width]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs the UI-thread card exit direction with the active inbox transition kind
  useEffect(() => {
    cardExitMode.set(
      transition.kind === "advance"
        ? CARD_EXIT_ADVANCE
        : transition.kind === "restore"
          ? CARD_EXIT_RESTORE
          : CARD_EXIT_SELECT,
    );
  }, [cardExitMode, transition.kind]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives folded detail overlay slide/completion progress and unmounts after close completes
  useEffect(() => {
    if (split) {
      cancelAnimation(detailProgress);
      detailDismissMode.set(DETAIL_DISMISS_SLIDE);
      detailProgress.set(0);
      return;
    }
    if (detailVisible) {
      detailDismissMode.set(DETAIL_DISMISS_SLIDE);
      detailProgress.set(reduceMotion ? 1 : withTiming(1, DETAIL_ENTER_TIMING));
      return;
    }
    if (!detailMounted || reduceMotion) {
      detailDismissMode.set(DETAIL_DISMISS_SLIDE);
      detailProgress.set(0);
      return;
    }
    const isCompleteDismiss = foldedDismissStyle === "complete";
    detailDismissMode.set(isCompleteDismiss ? DETAIL_DISMISS_COMPLETE : DETAIL_DISMISS_SLIDE);
    detailProgress.set(
      withTiming(
        0,
        isCompleteDismiss ? DETAIL_COMPLETE_EXIT_TIMING : DETAIL_EXIT_TIMING,
        (finished) => {
          if (finished) runOnJS(setRetainedSelection)(null);
        },
      ),
    );
  }, [
    detailDismissMode,
    detailMounted,
    detailProgress,
    detailVisible,
    foldedDismissStyle,
    reduceMotion,
    split,
  ]);

  const openItem = (item: DecisionInboxItem) => {
    dismissKeyboard();
    cardExitMode.set(CARD_EXIT_SELECT);
    setDecisionOpenItemKey(decisionItemKey(item), {
      kind: "select",
      fromKey: selection?.key ?? null,
    });
    detailScrollRef.current?.scrollTo({ y: 0, animated: false });
  };

  const closeDetail = () => {
    dismissKeyboard();
    detailDismissMode.set(DETAIL_DISMISS_SLIDE);
    setDecisionOpenItemKey(null, { kind: "select", fromKey: selection?.key ?? null });
  };

  const swipeBackGesture = usePanGesture({
    enabled: detailVisible,
    hitSlop: { left: 0, width: SWIPE_BACK_EDGE_WIDTH + insets.left },
    activeOffsetX: 12,
    failOffsetX: -12,
    failOffsetY: [-14, 14],
    onUpdate: (event) => {
      if (reduceMotion) return;
      const width = containerWidth.value;
      if (width <= 0) return;
      detailDismissMode.set(DETAIL_DISMISS_SLIDE);
      const clamped = Math.max(0, Math.min(width, event.translationX));
      detailProgress.set(1 - clamped / width);
    },
    onDeactivate: (event) => {
      const width = containerWidth.value;
      const translation = Math.max(0, event.translationX);
      const shouldClose =
        !event.canceled &&
        ((width > 0 && translation > width * SWIPE_BACK_THRESHOLD) ||
          event.velocityX > SWIPE_BACK_VELOCITY);
      if (shouldClose) {
        detailDismissMode.set(DETAIL_DISMISS_SLIDE);
        detailProgress.set(reduceMotion ? 0 : withTiming(0, DETAIL_EXIT_TIMING));
        runOnJS(closeDetail)();
      } else {
        detailProgress.set(reduceMotion ? 1 : withTiming(1, DETAIL_ENTER_TIMING));
      }
    },
  });

  const queueAnimatedStyle = useAnimatedStyle(() => {
    const width = containerWidth.value;
    if (reduceMotion || width <= 0) {
      return { transform: [{ translateX: 0 }, { scale: 1 }] };
    }
    if (detailDismissMode.value === DETAIL_DISMISS_COMPLETE) {
      return {
        transform: [
          { translateX: 0 },
          {
            scale: interpolate(detailProgress.value, [0, 1], [1, 0.985], Extrapolation.CLAMP),
          },
        ],
      };
    }
    return {
      transform: [
        {
          translateX: interpolate(
            detailProgress.value,
            [0, 1],
            [0, -width * QUEUE_PARALLAX_RATIO],
            Extrapolation.CLAMP,
          ),
        },
        { scale: 1 },
      ],
    };
  });

  const queueScrimStyle = useAnimatedStyle(() => ({
    opacity: reduceMotion
      ? 0
      : interpolate(detailProgress.value, [0, 1], [0, 0.08], Extrapolation.CLAMP),
  }));

  const detailOverlayStyle = useAnimatedStyle(() => {
    const width = containerWidth.value;
    if (reduceMotion) {
      return {
        opacity: detailProgress.value > 0 ? 1 : 0,
        transform: [{ translateX: 0 }, { translateY: 0 }, { scale: 1 }],
      };
    }
    if (detailDismissMode.value === DETAIL_DISMISS_COMPLETE) {
      return {
        opacity: interpolate(detailProgress.value, [0, 1], [0, 1], Extrapolation.CLAMP),
        transform: [
          { translateX: 0 },
          {
            translateY: interpolate(detailProgress.value, [0, 1], [-24, 0], Extrapolation.CLAMP),
          },
          {
            scale: interpolate(detailProgress.value, [0, 1], [0.97, 1], Extrapolation.CLAMP),
          },
        ],
      };
    }
    return {
      opacity: 1,
      transform: [
        {
          translateX: interpolate(detailProgress.value, [0, 1], [width, 0], Extrapolation.CLAMP),
        },
        { translateY: 0 },
        { scale: 1 },
      ],
    };
  });

  const animateCardEnter = shouldAnimateDecisionCardEnter({
    reduceMotion,
    split,
    transition,
  });
  const cardEntering = !animateCardEnter
    ? undefined
    : transition.kind === "advance"
      ? CARD_ADVANCE_ENTERING
      : transition.kind === "restore"
        ? CARD_RESTORE_ENTERING
        : CARD_SELECT_ENTERING;

  const cardExiting: EntryExitAnimationFunction = () => {
    "worklet";
    const mode = cardExitMode.value;
    if (mode === CARD_EXIT_ADVANCE) return buildCardAdvanceExit();
    if (mode === CARD_EXIT_RESTORE) return buildCardRestoreExit();
    return buildCardSelectExit();
  };

  const renderCardView = (current: DecisionQueueSelection, showAskHomeInline: boolean) => {
    const { item } = current;
    const itemKey = decisionItemKey(item);
    const draftStoreKey = decisionDraftStoreKey(environmentId, item);
    const readDraft = () =>
      resolveDecisionAnswerDraft(item, appAtomRegistry.get(decisionDraftsAtom)[draftStoreKey]);
    return (
      <Animated.View
        key={itemKey}
        entering={cardEntering}
        exiting={reduceMotion ? undefined : cardExiting}
        style={StyleSheet.absoluteFill}
      >
        <DecisionCard
          item={item}
          environmentId={environmentId}
          homeLabel={props.homeLabel}
          nowMs={nowMs}
          showAskHomeInline={showAskHomeInline}
          draft={resolveDecisionAnswerDraft(item, drafts[draftStoreKey])}
          readNote={() => readDraft().note}
          onChangeDraft={(change) => setDecisionDraft(draftStoreKey, change(readDraft()))}
          canAnswer={canAnswer}
          submission={submissions[draftStoreKey]}
          startingSideChat={props.startingSideChatItemKey === itemKey}
          sendingNote={props.sendingNoteItemKey === itemKey}
          scrollRef={detailScrollRef}
          bottomInset={insets.bottom}
          sideInsets={
            split ? { left: 8, right: insets.right } : { left: insets.left, right: insets.right }
          }
          onAskHome={() => props.onAskHome(item)}
          onSendNote={async (note) => {
            cardExitMode.set(CARD_EXIT_ADVANCE);
            prepareDecisionTransition("advance");
            const result = await props.onSendNote(item, note);
            if (!result.ok) {
              if (result.reason !== "empty" && result.reason !== "busy") {
                showDecisionInboxToast(gt`Couldn't send note to chat`, "warning");
              }
              return false;
            }
            await completeDecisionNoteSend({
              environmentId,
              selection: current,
              threadId: result.threadId,
              resolve: m,
            });
            return true;
          }}
          onDefer={() => {
            cardExitMode.set(CARD_EXIT_ADVANCE);
            void submitDecisionAction({
              environmentId,
              selection: current,
              action: "defer",
              resolve: m,
            });
          }}
          onConfirm={() => {
            cardExitMode.set(CARD_EXIT_ADVANCE);
            void submitDecisionAction({
              environmentId,
              selection: current,
              action: "answer",
              resolve: m,
            });
          }}
          onRecheckUnknown={() => {
            cardExitMode.set(CARD_EXIT_ADVANCE);
            void recheckUnknownDecisionSubmission({
              environmentId,
              selection: current,
              resolve: m,
            });
          }}
          outOfDateNotice={outOfDateNotice}
        />
      </Animated.View>
    );
  };

  const renderEmptyContent = () => (
    <View
      className="flex-1"
      style={{
        paddingTop: insets.top,
        paddingLeft: insets.left,
        paddingRight: insets.right,
        paddingBottom: insets.bottom,
      }}
    >
      <View className="flex-row items-center justify-between gap-2 px-4 pb-2 pt-3">
        <Text
          accessibilityRole="header"
          textRole="largeTitle"
          maxFontSizeMultiplier={1.15}
          className="min-w-0 flex-1 font-t3-bold text-foreground"
        >
          {gt({ context: "screen title, decision inbox" })`Inbox`}
        </Text>
        <InboxMoreMenuButton menu={moreMenu} />
      </View>
      <View className="flex-1 justify-center">
        {unconfigured ? (
          <EmptyState
            variant="plain"
            title={gt`Decision inbox not configured`}
            detail={gt`This environment does not have a decision inbox configured.`}
          />
        ) : outOfDate ? (
          <EmptyState
            variant="plain"
            title={gt`Inbox unavailable`}
            detail={gt`Something may still be waiting for you.`}
            actionLabel={gt`Try again`}
            onAction={() => void decisionInbox.refresh(environmentId)}
          />
        ) : (
          <AllCaughtUpEmptyState
            title={gt`All caught up`}
            detail={gt`Nothing is waiting for you.`}
            reduceMotion={reduceMotion}
          />
        )}
      </View>
    </View>
  );

  // Keep the host mounted so Toast's upward exiting animation plays cleanly on dismiss.
  const toastOverlay = (
    <View
      pointerEvents="box-none"
      className="absolute inset-x-0 z-30 items-center px-4"
      style={{ top: insets.top + 8 }}
    >
      {toast !== null &&
      (toast.environmentId === undefined || toast.environmentId === environmentId) ? (
        <Toast
          message={toast.message}
          tone={toast.tone}
          edge="top"
          singleLine
          dismissMode="swipe"
          onDismiss={dismissDecisionInboxToast}
          {...(toast.action ? { action: toast.action } : {})}
        />
      ) : null}
    </View>
  );

  // Keep one stable root View so toastOverlay never unmounts/replays across state transitions.
  return (
    <View className="flex-1 bg-screen">
      {split ? (
        <View className="flex-1">
          {showEmptyScreen ? (
            <View key="split-empty" style={StyleSheet.absoluteFill}>
              {renderEmptyContent()}
            </View>
          ) : (
            <Animated.View
              key="split-workspace"
              exiting={reduceMotion ? undefined : SPLIT_WORKSPACE_EXITING}
              className="flex-row"
              style={[StyleSheet.absoluteFill, { paddingTop: insets.top }]}
            >
              <View
                className="border-r border-border-subtle"
                style={{ width: listWidth + insets.left, paddingLeft: insets.left }}
              >
                <View className="flex-row items-center justify-between gap-2 px-4 pb-2 pt-3">
                  <Text
                    accessibilityRole="header"
                    textRole="title"
                    maxFontSizeMultiplier={1.15}
                    className="min-w-0 flex-1 font-t3-bold text-foreground"
                  >
                    {gt({ context: "screen title, decision inbox" })`Inbox`}
                  </Text>
                  <InboxMoreMenuButton menu={moreMenu} />
                </View>
                <DecisionQueueList
                  environmentId={environmentId}
                  queue={queue}
                  nowMs={nowMs}
                  selectedItemKey={selection ? decisionItemKey(selection.item) : null}
                  waitingExpanded={waitingExpanded}
                  bottomInset={insets.bottom}
                  compact
                  onToggleWaiting={() => setDecisionWaitingExpanded(!waitingExpanded)}
                  onSelect={openItem}
                />
              </View>
              <View className="min-w-0 flex-1">
                {selection !== null ? (
                  renderCardView(selection, true)
                ) : (
                  <View
                    key="__all-caught-up__"
                    className="justify-center px-6"
                    style={[
                      StyleSheet.absoluteFill,
                      { paddingRight: insets.right, paddingBottom: insets.bottom },
                    ]}
                  >
                    <AllCaughtUpEmptyState
                      title={gt`All caught up`}
                      detail={
                        queue.waiting.length > 0
                          ? gt`No urgent decisions waiting. Pick a lower-priority item from Waiting when ready.`
                          : gt`Nothing is waiting for you.`
                      }
                      reduceMotion={reduceMotion}
                    />
                  </View>
                )}
              </View>
            </Animated.View>
          )}
        </View>
      ) : (
        <View className="flex-1 overflow-hidden">
          {showEmptyScreen ? (
            renderEmptyContent()
          ) : (
            <Animated.View
              className="flex-1"
              accessibilityElementsHidden={detailVisible}
              importantForAccessibility={detailVisible ? "no-hide-descendants" : "auto"}
              pointerEvents={detailVisible ? "none" : "auto"}
              style={[
                {
                  paddingTop: insets.top,
                  paddingLeft: insets.left,
                  paddingRight: insets.right,
                },
                queueAnimatedStyle,
              ]}
            >
              <View className="flex-row items-center justify-between gap-2 px-4 pb-2 pt-3">
                <Text
                  accessibilityRole="header"
                  textRole="largeTitle"
                  maxFontSizeMultiplier={1.15}
                  className="min-w-0 flex-1 font-t3-bold text-foreground"
                >
                  {gt({ context: "screen title, decision inbox" })`Inbox`}
                </Text>
                <InboxMoreMenuButton menu={moreMenu} />
              </View>
              {outOfDateNotice ? (
                <View className="px-4 pb-2">
                  <Notice
                    message={outOfDateNotice}
                    icon="exclamationmark.triangle"
                    tone="default"
                  />
                </View>
              ) : null}
              <DecisionQueueList
                environmentId={environmentId}
                queue={queue}
                nowMs={nowMs}
                selectedItemKey={null}
                waitingExpanded={waitingExpanded}
                bottomInset={insets.bottom}
                compact={false}
                onToggleWaiting={() => setDecisionWaitingExpanded(!waitingExpanded)}
                onSelect={openItem}
              />
            </Animated.View>
          )}

          {detailMounted ? (
            <Animated.View
              pointerEvents="none"
              style={[StyleSheet.absoluteFill, { backgroundColor: "#000000" }, queueScrimStyle]}
            />
          ) : null}

          {foldedSelection !== null ? (
            <GestureDetector gesture={swipeBackGesture}>
              <Animated.View
                collapsable={false}
                accessibilityElementsHidden={!detailVisible}
                importantForAccessibility={detailVisible ? "auto" : "no-hide-descendants"}
                pointerEvents={detailVisible ? "auto" : "none"}
                onAccessibilityEscape={closeDetail}
                className="bg-screen"
                style={[StyleSheet.absoluteFill, detailOverlayStyle]}
              >
                <View
                  className="flex-row items-center justify-between gap-2 pb-2"
                  style={{
                    paddingTop: insets.top + 8,
                    paddingLeft: insets.left + 16,
                    paddingRight: insets.right + 16,
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Back to inbox`}
                    onPress={() => {
                      tap("top.back");
                      closeDetail();
                    }}
                    hitSlop={6}
                    className="active:opacity-75"
                  >
                    <GlassSurface
                      className="min-h-[44px] flex-row items-center gap-1 rounded-full px-3.5"
                      fallbackColor={colors["--color-card"]}
                      style={{ borderRadius: 999 }}
                    >
                      <SymbolView
                        name="chevron.left"
                        size={14}
                        tintColor={palette.hero}
                        weight="semibold"
                      />
                      <Text
                        textRole="footnote"
                        maxFontSizeMultiplier={1.15}
                        className="font-t3-semibold"
                        style={{ color: palette.hero }}
                      >
                        {gt({ context: "back button label to decision inbox" })`Inbox`}
                      </Text>
                      {foldedSelection.items.length > 1 ? (
                        <Text
                          textRole="caption"
                          maxFontSizeMultiplier={1.15}
                          className="ml-1 tabular-nums text-foreground-muted"
                        >
                          {gt`${{ position: foldedSelection.index + 1 }} of ${{ count: foldedSelection.items.length }}`}
                        </Text>
                      ) : null}
                    </GlassSurface>
                  </Pressable>

                  <View className="min-w-0 flex-1 flex-row items-center justify-end gap-2">
                    <FoldedAskHomeButton
                      environmentId={environmentId}
                      item={foldedSelection.item}
                      homeLabel={props.homeLabel}
                      starting={
                        props.startingSideChatItemKey === decisionItemKey(foldedSelection.item)
                      }
                      onPress={() => {
                        dismissKeyboard();
                        props.onAskHome(foldedSelection.item);
                      }}
                    />
                    <InboxMoreMenuButton menu={moreMenu} />
                  </View>
                </View>
                <View className="flex-1">{renderCardView(foldedSelection, false)}</View>
              </Animated.View>
            </GestureDetector>
          ) : null}
        </View>
      )}
      {toastOverlay}
    </View>
  );
}

function AllCaughtUpEmptyState(props: {
  readonly title: string;
  readonly detail: string;
  readonly reduceMotion: boolean;
}) {
  const palette = useAccentPalette();
  return (
    <Animated.View
      entering={props.reduceMotion ? undefined : ALL_CAUGHT_UP_ENTERING}
      className="items-center px-8 py-8"
    >
      <Animated.View
        entering={props.reduceMotion ? undefined : ALL_CAUGHT_UP_CHECKMARK_ENTERING}
        className="mb-4 size-14 items-center justify-center rounded-full"
        style={{ backgroundColor: palette.heroFill }}
      >
        <SymbolView name="checkmark.circle.fill" size={30} tintColor={palette.hero} />
      </Animated.View>
      <Text textRole="title" className="text-center font-t3-bold text-foreground">
        {props.title}
      </Text>
      <Text
        textRole="body"
        className="mt-2 text-center font-sans leading-normal text-foreground-muted"
      >
        {props.detail}
      </Text>
    </Animated.View>
  );
}

function DecisionQueueList(props: {
  readonly environmentId: EnvironmentId;
  readonly queue: DecisionInboxQueue;
  readonly nowMs: number;
  readonly selectedItemKey: string | null;
  readonly waitingExpanded: boolean;
  readonly bottomInset: number;
  readonly compact: boolean;
  readonly onToggleWaiting: () => void;
  readonly onSelect: (item: DecisionInboxItem) => void;
}) {
  const gt = useGT();
  const palette = useAccentPalette();
  const reduceMotion = useReduceMotionEnabled();
  const scrollRef = useRef<ScrollViewInstance>(null);
  const scrollToTopRequest = useAtomValue(decisionInboxScrollToTopRequestAtom);
  const handledScrollToTopRef = useRef(scrollToTopRequest);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the native Inbox queue ScrollView to top when the active Inbox tab is re-tapped
  useEffect(() => {
    if (scrollToTopRequest === handledScrollToTopRef.current) return;
    handledScrollToTopRef.current = scrollToTopRequest;
    scrollRef.current?.scrollTo({ y: 0, animated: !reduceMotion });
  }, [reduceMotion, scrollToTopRequest]);
  const { queue } = props;
  const waitingCount = queue.waiting.length;
  return (
    <ScrollView
      ref={scrollRef}
      className="flex-1"
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
      contentInsetAdjustmentBehavior="never"
      contentContainerClassName={props.compact ? "gap-4 px-3 pt-2" : "gap-5 px-4 pt-2"}
      contentContainerStyle={{ paddingBottom: props.bottomInset + 24 }}
    >
      <View className="gap-2">
        <View className="flex-row items-center gap-2 px-1">
          <View className="size-2 rounded-full" style={{ backgroundColor: palette.urgent }} />
          <Text
            accessibilityRole="header"
            textRole="caption"
            maxFontSizeMultiplier={1.15}
            className="font-t3-semibold uppercase tracking-wide text-foreground-muted"
          >
            {gt`Urgent · ${{ count: queue.urgent.length }}`}
          </Text>
        </View>

        {queue.urgent.length > 0 ? (
          <Animated.View
            layout={reduceMotion ? undefined : QUEUE_ROW_LAYOUT}
            className="overflow-hidden rounded-[20px] bg-card"
          >
            {queue.urgent.map((item, index) => {
              const itemKey = decisionItemKey(item);
              const selected = props.selectedItemKey === itemKey;
              return (
                <Animated.View
                  key={itemKey}
                  layout={reduceMotion ? undefined : QUEUE_ROW_LAYOUT}
                  entering={reduceMotion ? undefined : QUEUE_ROW_ENTERING}
                  exiting={reduceMotion ? undefined : QUEUE_ROW_EXITING}
                >
                  {index > 0 ? (
                    <View
                      className="ml-4 bg-border-subtle"
                      style={{ height: StyleSheet.hairlineWidth }}
                    />
                  ) : null}
                  <QueueRow
                    environmentId={props.environmentId}
                    item={item}
                    nowMs={props.nowMs}
                    selected={selected}
                    titleLines={3}
                    showSummary={!props.compact}
                    showChevron={!props.compact}
                    onPress={() => props.onSelect(item)}
                  />
                </Animated.View>
              );
            })}
          </Animated.View>
        ) : (
          <Animated.View
            key="urgent-caught-up"
            layout={reduceMotion ? undefined : QUEUE_ROW_LAYOUT}
            entering={reduceMotion ? undefined : URGENT_EMPTY_ENTERING}
            className="flex-row items-center gap-3 rounded-[20px] bg-card px-4 py-4"
          >
            <SymbolView name="checkmark.circle.fill" size={20} tintColor={palette.hero} />
            <View className="min-w-0 flex-1 gap-0.5">
              <Text textRole="footnote" className="font-t3-semibold text-foreground">
                {gt`All caught up`}
              </Text>
              <Text textRole="label" className="text-foreground-muted">
                {gt`No urgent decisions waiting.`}
              </Text>
            </View>
          </Animated.View>
        )}
      </View>

      {waitingCount > 0 ? (
        <Animated.View layout={reduceMotion ? undefined : QUEUE_ROW_LAYOUT} className="gap-2">
          <View className="flex-row items-center justify-between px-1">
            <Text
              accessibilityRole="header"
              textRole="caption"
              maxFontSizeMultiplier={1.15}
              className="font-t3-semibold uppercase tracking-wide text-foreground-muted"
            >
              {gt`Waiting · ${{ count: waitingCount }}`}
            </Text>
            {props.waitingExpanded ? (
              <Animated.View
                entering={reduceMotion ? undefined : HIDE_BUTTON_ENTERING}
                exiting={reduceMotion ? undefined : HIDE_BUTTON_EXITING}
              >
                <Pressable
                  accessibilityRole="button"
                  onPress={props.onToggleWaiting}
                  hitSlop={8}
                  className="min-h-[32px] justify-center px-1 active:opacity-70"
                >
                  <Text
                    textRole="caption"
                    maxFontSizeMultiplier={1.15}
                    className="font-t3-medium"
                    style={{ color: palette.hero }}
                  >
                    {gt`Hide`}
                  </Text>
                </Pressable>
              </Animated.View>
            ) : null}
          </View>

          <View>
            <AnimatedDisclosure expanded={!props.waitingExpanded}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: false }}
                onPress={props.onToggleWaiting}
                className="min-h-[52px] flex-row items-center justify-between gap-3 rounded-[20px] bg-card px-4 py-3 active:opacity-75"
              >
                <Text
                  textRole="footnote"
                  numberOfLines={1}
                  className="min-w-0 flex-1 text-foreground"
                >
                  {gt`${plural(
                    { count: waitingCount },
                    {
                      one: part`${{ count: waitingCount }} lower-priority item`,
                      other: part`${{ count: waitingCount }} lower-priority items`,
                    },
                  )}`}
                </Text>
                <View className="shrink-0 flex-row items-center gap-1.5">
                  <Text
                    textRole="footnote"
                    maxFontSizeMultiplier={1.15}
                    className="font-t3-medium"
                    style={{ color: palette.hero }}
                  >
                    {gt`View all`}
                  </Text>
                  <SymbolView name="chevron.right" size={12} tintColorClassName="accent-chevron" />
                </View>
              </Pressable>
            </AnimatedDisclosure>

            <AnimatedDisclosure expanded={props.waitingExpanded}>
              <View className="gap-3.5">
                {queue.waitingGroups.map((group) => {
                  const groupTitle =
                    group.kind === "named" && group.name
                      ? group.name
                      : group.kind === "deferred"
                        ? gt`Deferred`
                        : gt`Other`;
                  return (
                    <Animated.View
                      key={group.key}
                      layout={reduceMotion ? undefined : QUEUE_ROW_LAYOUT}
                      className="gap-1.5"
                    >
                      {queue.waitingGroups.length > 1 || group.kind !== "other" ? (
                        <Text
                          textRole="caption"
                          maxFontSizeMultiplier={1.15}
                          className="px-1 font-t3-medium uppercase tracking-wide text-foreground-muted"
                        >
                          {`${groupTitle} · ${group.items.length}`}
                        </Text>
                      ) : null}
                      <Animated.View
                        layout={reduceMotion ? undefined : QUEUE_ROW_LAYOUT}
                        className="overflow-hidden rounded-[20px] bg-card"
                      >
                        {group.items.map((item, index) => {
                          const itemKey = decisionItemKey(item);
                          const selected = props.selectedItemKey === itemKey;
                          return (
                            <Animated.View
                              key={itemKey}
                              layout={reduceMotion ? undefined : QUEUE_ROW_LAYOUT}
                              entering={reduceMotion ? undefined : QUEUE_ROW_ENTERING}
                              exiting={reduceMotion ? undefined : QUEUE_ROW_EXITING}
                            >
                              {index > 0 ? (
                                <View
                                  className="ml-4 bg-border-subtle"
                                  style={{ height: StyleSheet.hairlineWidth }}
                                />
                              ) : null}
                              <QueueRow
                                environmentId={props.environmentId}
                                item={item}
                                nowMs={props.nowMs}
                                selected={selected}
                                titleLines={2}
                                showSummary={false}
                                showChevron={!props.compact}
                                onPress={() => props.onSelect(item)}
                              />
                            </Animated.View>
                          );
                        })}
                      </Animated.View>
                    </Animated.View>
                  );
                })}
              </View>
            </AnimatedDisclosure>
          </View>
        </Animated.View>
      ) : null}
    </ScrollView>
  );
}

function QueueRow(props: {
  readonly environmentId: EnvironmentId;
  readonly item: DecisionInboxItem;
  readonly nowMs: number;
  readonly selected: boolean;
  readonly titleLines: 2 | 3;
  readonly showSummary: boolean;
  readonly showChevron: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const palette = useAccentPalette();
  const { item } = props;
  const { link: activeSideChat, activity: sideChatActivity } =
    useActiveDecisionSideChatStatusForItem(props.environmentId, item);
  const desk = decisionOriginLabel(item);
  const age = formatDecisionAge(item.createdAt, props.nowMs, m);
  const meta = [desk, age].filter(Boolean).join(" · ");
  const summary = props.showSummary ? item.statusSummary?.trim() : undefined;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.selected }}
      onPress={props.onPress}
      className={cn(
        "min-h-[44px] flex-row items-center gap-3 px-4 py-3 active:opacity-75",
        props.selected && "bg-subtle-strong",
      )}
    >
      {props.selected ? (
        <View
          className="absolute inset-y-0 start-0 w-[3px]"
          style={{ backgroundColor: palette.hero }}
        />
      ) : null}
      <View className="min-w-0 flex-1 gap-1">
        <View className="flex-row items-center justify-between gap-2">
          <Text
            textRole="caption"
            maxFontSizeMultiplier={1.15}
            numberOfLines={1}
            className="min-w-0 flex-1 text-foreground-muted"
          >
            {meta}
          </Text>
          {activeSideChat !== null && sideChatActivity === "working" ? (
            <View className="shrink-0 flex-row items-center gap-1 rounded-full bg-subtle px-2 py-0.5">
              <AppActivityIndicator size={10} color={palette.hero} />
              <Text
                textRole="caption"
                maxFontSizeMultiplier={1.1}
                numberOfLines={1}
                className="font-t3-medium"
                style={{ color: palette.hero }}
              >
                {gt`Working…`}
              </Text>
            </View>
          ) : activeSideChat !== null && sideChatActivity === "replied" ? (
            <View
              className="shrink-0 flex-row items-center gap-1 rounded-full px-2 py-0.5"
              style={{ backgroundColor: palette.heroFill }}
            >
              <View className="size-1.5 rounded-full" style={{ backgroundColor: palette.urgent }} />
              <Text
                textRole="caption"
                maxFontSizeMultiplier={1.1}
                numberOfLines={1}
                className="font-t3-semibold"
                style={{ color: palette.hero }}
              >
                {gt`New reply`}
              </Text>
            </View>
          ) : item.snoozeReason === "investigating" ? (
            <View className="shrink-0 flex-row items-center gap-1 rounded-full bg-subtle px-2 py-0.5">
              <Text
                textRole="caption"
                maxFontSizeMultiplier={1.1}
                numberOfLines={1}
                className="font-t3-medium text-foreground-muted"
              >
                {gt`Investigating`}
              </Text>
            </View>
          ) : null}
        </View>
        <Text
          textRole="footnote"
          numberOfLines={props.titleLines}
          className="font-t3-semibold text-foreground"
        >
          {decisionDisplayText(item.title)}
        </Text>
        {summary ? (
          <Text textRole="label" numberOfLines={2} className="text-foreground-muted">
            {decisionDisplayText(summary)}
          </Text>
        ) : null}
      </View>
      {props.showChevron ? (
        <SymbolView name="chevron.right" size={12} tintColorClassName="accent-chevron" />
      ) : null}
    </Pressable>
  );
}

function FoldedAskHomeButton(props: {
  readonly environmentId: EnvironmentId;
  readonly item: DecisionInboxItem;
  readonly homeLabel: string;
  readonly starting: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const palette = useAccentPalette();
  const { colors } = useControlTheme();
  const { link: activeSideChat, activity: sideChatActivity } =
    useActiveDecisionSideChatStatusForItem(props.environmentId, props.item);
  const hasActive = activeSideChat !== null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint={
        hasActive
          ? gt`Opens the active side chat for this decision`
          : gt`Starts a side chat to discuss this decision`
      }
      accessibilityState={{ busy: props.starting, disabled: props.starting }}
      disabled={props.starting}
      onPress={props.onPress}
      hitSlop={6}
      className="min-w-0 shrink active:opacity-75"
    >
      <GlassSurface
        className="min-h-[44px] flex-row items-center gap-1.5 rounded-full px-3.5"
        fallbackColor={colors["--color-card"]}
        style={{ borderRadius: 999 }}
      >
        {props.starting || sideChatActivity === "working" ? (
          <AppActivityIndicator size={13} color={palette.hero} />
        ) : hasActive ? (
          <View
            className="size-2 shrink-0 rounded-full"
            style={{
              backgroundColor: sideChatActivity === "replied" ? palette.urgent : palette.hero,
            }}
          />
        ) : (
          <SymbolView name="bubble.left" size={14} tintColor={palette.hero} />
        )}
        <Text
          textRole="footnote"
          maxFontSizeMultiplier={1.15}
          numberOfLines={1}
          className="shrink font-t3-medium text-foreground"
          style={hasActive ? { color: palette.hero } : undefined}
        >
          {hasActive
            ? sideChatActivity === "replied"
              ? gt`New reply`
              : sideChatActivity === "working"
                ? gt`Working…`
                : gt`Open chat`
            : gt`Ask ${{ name: props.homeLabel }}`}
        </Text>
        {hasActive ? (
          <SymbolView name="chevron.right" size={11} tintColor={palette.hero} weight="semibold" />
        ) : null}
      </GlassSurface>
    </Pressable>
  );
}

function InboxMoreMenuButton(props: { readonly menu: AppBarMenu | null }) {
  const { colors } = useControlTheme();
  const { menu } = props;
  if (menu === null || menu.items.length === 0) return null;
  const actions = menuActionsFromAppBarItems(menu.items);
  return (
    <Menu
      title={menu.title}
      accessibilityLabel={menu.title}
      actions={actions}
      onOpenMenu={() => tap("top.more")}
      onPressAction={({ nativeEvent }) => {
        const item = findAppBarMenuItem(menu.items, nativeEvent.event);
        if (item && !item.disabled) item.onPress();
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={menu.title}
        hitSlop={6}
        className="active:opacity-75"
      >
        <GlassSurface
          className="size-11 items-center justify-center rounded-full"
          fallbackColor={colors["--color-card"]}
          style={{ borderRadius: 999 }}
        >
          <SymbolView
            name={menu.icon}
            size={18}
            tintColor={colors["--color-foreground"]}
            weight="semibold"
          />
        </GlassSurface>
      </Pressable>
    </Menu>
  );
}
