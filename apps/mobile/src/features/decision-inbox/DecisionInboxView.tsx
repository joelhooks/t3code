import {
  buildDecisionInboxQueue,
  decisionItemKey,
  resolveDecisionAnswerDraft,
  resolveDecisionQueueSelection,
  type DecisionInboxQueue,
  type DecisionQueueSelection,
} from "@t3tools/client-runtime/cartridges";
import {
  AuthOrchestrationOperateScope,
  type DecisionInboxItem,
  type DecisionInboxListResponse,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef } from "react";
import { Pressable, ScrollView, StyleSheet, View, type ScrollViewInstance } from "react-native";
import Animated, { FadeIn, FadeInRight, ReduceMotion } from "react-native-reanimated";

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
import { MOBILE_MOTION } from "../../lib/designTokens";
import { dismissKeyboard } from "../../lib/dismissKeyboard";
import { appAtomRegistry } from "../../state/atom-registry";
import type { PolledState } from "../../state/polled-resource";
import { useEnvironmentScopeDenied } from "../../state/session";
import { useAccentPalette } from "../settings/appearance/useAccentPalette";
import { DecisionCard } from "./DecisionCard";
import { decisionDeskLabel, formatDecisionAge } from "./decisionLabels";
import {
  completeDecisionNoteSend,
  decisionDraftsAtom,
  decisionDraftStoreKey,
  decisionInbox,
  decisionInboxScrollToTopRequestAtom,
  decisionInboxToastAtom,
  decisionOpenItemKeyAtom,
  decisionSubmissionsAtom,
  decisionWaitingExpandedAtom,
  dismissDecisionInboxToast,
  recheckUnknownDecisionSubmission,
  setDecisionDraft,
  setDecisionOpenItemKey,
  setDecisionWaitingExpanded,
  showDecisionInboxToast,
  submitDecisionAction,
} from "./decisionInboxStore";
import { useActiveDecisionSideChatStatusForItem } from "./decisionSideChatStore";
import type { DecisionSideChatNoteResult } from "./useDecisionSideChat";

const SPLIT_MIN_WIDTH = 600;
const WIDE_SPLIT_MIN_WIDTH = 760;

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
  const waitingExpanded = useAtomValue(decisionWaitingExpandedAtom);
  const toast = useAtomValue(decisionInboxToastAtom);
  const canAnswer = !useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);

  const usableWidth = props.width - insets.left - insets.right;
  const split = usableWidth >= SPLIT_MIN_WIDTH;
  const listWidth = usableWidth >= WIDE_SPLIT_MIN_WIDTH ? 280 : 240;

  const queue = buildDecisionInboxQueue(props.inbox.value?.items ?? []);
  const selection = resolveDecisionQueueSelection(queue, openItemKey, {
    fallbackToFirstUrgent: split,
  });
  const totalOpen = queue.urgent.length + queue.waiting.length;
  const unconfigured = props.inbox.value !== null && props.inbox.value.source === null;
  const outOfDate = props.inbox.error !== null || !props.connected;
  const outOfDateNotice =
    outOfDate && totalOpen > 0
      ? gt`Couldn't refresh the inbox. These items may be out of date.`
      : null;
  const moreMenu = props.moreMenu ?? null;

  const openItem = (item: DecisionInboxItem) => {
    dismissKeyboard();
    setDecisionOpenItemKey(decisionItemKey(item));
    detailScrollRef.current?.scrollTo({ y: 0, animated: false });
  };

  const closeDetail = () => {
    dismissKeyboard();
    setDecisionOpenItemKey(null);
  };

  const renderDetail = (current: DecisionQueueSelection, showAskHomeInline: boolean) => {
    const { item } = current;
    const itemKey = decisionItemKey(item);
    const draftStoreKey = decisionDraftStoreKey(environmentId, item);
    const readDraft = () =>
      resolveDecisionAnswerDraft(item, appAtomRegistry.get(decisionDraftsAtom)[draftStoreKey]);
    const entering = reduceMotion
      ? undefined
      : split
        ? FadeIn.duration(MOBILE_MOTION.enter).reduceMotion(ReduceMotion.System)
        : FadeInRight.duration(MOBILE_MOTION.enter).reduceMotion(ReduceMotion.System);
    return (
      <Animated.View key={itemKey} entering={entering} className="flex-1">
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
          submission={submissions[itemKey]}
          startingSideChat={props.startingSideChatItemKey === itemKey}
          sendingNote={props.sendingNoteItemKey === itemKey}
          scrollRef={detailScrollRef}
          bottomInset={insets.bottom}
          sideInsets={
            split ? { left: 8, right: insets.right } : { left: insets.left, right: insets.right }
          }
          onAskHome={() => props.onAskHome(item)}
          onSendNote={async (note) => {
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
              resolve: m,
            });
            return true;
          }}
          onDefer={() =>
            void submitDecisionAction({
              environmentId,
              selection: current,
              action: "defer",
              resolve: m,
            })
          }
          onConfirm={() =>
            void submitDecisionAction({
              environmentId,
              selection: current,
              action: "answer",
              resolve: m,
            })
          }
          onRecheckUnknown={() =>
            void recheckUnknownDecisionSubmission({
              environmentId,
              selection: current,
              resolve: m,
            })
          }
          outOfDateNotice={outOfDateNotice}
        />
      </Animated.View>
    );
  };

  const toastOverlay =
    toast === null ? null : (
      <View
        pointerEvents="box-none"
        className="absolute inset-x-0 z-30 items-center px-4"
        style={{ top: insets.top + 8 }}
      >
        <Toast
          message={toast.message}
          tone={toast.tone}
          singleLine
          dismissMode="swipe"
          onDismiss={dismissDecisionInboxToast}
        />
      </View>
    );

  if (totalOpen === 0) {
    return (
      <View
        className="flex-1 bg-screen"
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
            <EmptyState
              variant="plain"
              title={gt`All caught up`}
              detail={gt`Nothing is waiting for you.`}
            />
          )}
        </View>
        {toastOverlay}
      </View>
    );
  }

  if (split) {
    return (
      <View className="flex-1 flex-row bg-screen" style={{ paddingTop: insets.top }}>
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
            renderDetail(selection, true)
          ) : (
            <View
              className="flex-1 justify-center px-6"
              style={{ paddingRight: insets.right, paddingBottom: insets.bottom }}
            >
              <EmptyState
                variant="plain"
                title={gt`All caught up`}
                detail={
                  queue.waiting.length > 0
                    ? gt`No urgent decisions waiting. Pick a lower-priority item from Waiting when ready.`
                    : gt`Nothing is waiting for you.`
                }
              />
            </View>
          )}
        </View>
        {toastOverlay}
      </View>
    );
  }

  // Folded layout: Detail replaces Queue with top `< Inbox` + `1 of N` + `Ask <Home>` bar.
  if (selection !== null) {
    return (
      <View className="flex-1 bg-screen">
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
            onPress={closeDetail}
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
              {selection.items.length > 1 ? (
                <Text
                  textRole="caption"
                  maxFontSizeMultiplier={1.15}
                  className="ml-1 tabular-nums text-foreground-muted"
                >
                  {gt`${{ position: selection.index + 1 }} of ${{ count: selection.items.length }}`}
                </Text>
              ) : null}
            </GlassSurface>
          </Pressable>

          <View className="min-w-0 flex-1 flex-row items-center justify-end gap-2">
            <FoldedAskHomeButton
              environmentId={environmentId}
              item={selection.item}
              homeLabel={props.homeLabel}
              starting={props.startingSideChatItemKey === decisionItemKey(selection.item)}
              onPress={() => {
                dismissKeyboard();
                props.onAskHome(selection.item);
              }}
            />
            <InboxMoreMenuButton menu={moreMenu} />
          </View>
        </View>
        {renderDetail(selection, false)}
        {toastOverlay}
      </View>
    );
  }

  return (
    <View
      className="flex-1 bg-screen"
      style={{
        paddingTop: insets.top,
        paddingLeft: insets.left,
        paddingRight: insets.right,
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
      {outOfDateNotice ? (
        <View className="px-4 pb-2">
          <Notice message={outOfDateNotice} icon="exclamationmark.triangle" tone="default" />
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
      {toastOverlay}
    </View>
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
          <View className="overflow-hidden rounded-[20px] bg-card">
            {queue.urgent.map((item, index) => {
              const itemKey = decisionItemKey(item);
              const selected = props.selectedItemKey === itemKey;
              return (
                <View key={itemKey}>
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
                </View>
              );
            })}
          </View>
        ) : (
          <View className="flex-row items-center gap-3 rounded-[20px] bg-card px-4 py-4">
            <SymbolView name="checkmark.circle.fill" size={20} tintColor={palette.hero} />
            <View className="min-w-0 flex-1 gap-0.5">
              <Text textRole="footnote" className="font-t3-semibold text-foreground">
                {gt`All caught up`}
              </Text>
              <Text textRole="label" className="text-foreground-muted">
                {gt`No urgent decisions waiting.`}
              </Text>
            </View>
          </View>
        )}
      </View>

      {waitingCount > 0 ? (
        <View className="gap-2">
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
            ) : null}
          </View>

          {!props.waitingExpanded ? (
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
          ) : (
            <View className="gap-3.5">
              {queue.waitingGroups.map((group) => {
                const groupTitle =
                  group.kind === "named" && group.name
                    ? group.name
                    : group.kind === "deferred"
                      ? gt`Deferred`
                      : gt`Other`;
                return (
                  <View key={group.key} className="gap-1.5">
                    {queue.waitingGroups.length > 1 || group.kind !== "other" ? (
                      <Text
                        textRole="caption"
                        maxFontSizeMultiplier={1.15}
                        className="px-1 font-t3-medium uppercase tracking-wide text-foreground-muted"
                      >
                        {`${groupTitle} · ${group.items.length}`}
                      </Text>
                    ) : null}
                    <View className="overflow-hidden rounded-[20px] bg-card">
                      {group.items.map((item, index) => {
                        const itemKey = decisionItemKey(item);
                        const selected = props.selectedItemKey === itemKey;
                        return (
                          <View key={itemKey}>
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
                          </View>
                        );
                      })}
                    </View>
                  </View>
                );
              })}
            </View>
          )}
        </View>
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
  const desk = decisionDeskLabel(item);
  const age = formatDecisionAge(item.createdAt, props.nowMs, m);
  const meta = [desk, item.asker?.name, age].filter(Boolean).join(" · ");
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
          ) : null}
        </View>
        <Text
          textRole="footnote"
          numberOfLines={props.titleLines}
          className="font-t3-semibold text-foreground"
        >
          {item.title}
        </Text>
        {summary ? (
          <Text textRole="label" numberOfLines={2} className="text-foreground-muted">
            {summary}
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
