import {
  buildDecisionAnswerRequest,
  classifyDecisionInboxFailure,
  computeDecisionSpecificsHash,
  decisionAfter,
  decisionDraftKey,
  decisionItemKey,
  groupDecisionInboxItems,
  initialDecisionAnswerDraft,
  resolveDecisionSelection,
  withDecisionStatus,
  type DecisionInboxFailure,
  type DecisionInboxSelection,
} from "@t3tools/client-runtime/cartridges";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type DecisionInboxItem,
  type DecisionInboxListResponse,
  type DecisionInboxUrgency,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, ScrollView, View, type ScrollViewInstance } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { EmptyState } from "../../components/ui/EmptyState";
import { KeyboardPaddedBody } from "../../components/ui/KeyboardPaddedBody";
import { Notice } from "../../components/ui/Notice";
import { RelativeTime } from "../../components/RelativeTime";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { dismissKeyboard } from "../../lib/dismissKeyboard";
import { appAtomRegistry } from "../../state/atom-registry";
import type { PolledState } from "../../state/polled-resource";
import { useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAccentPalette } from "../settings/appearance/useAccentPalette";
import { DecisionCard, type DecisionAction } from "./DecisionCard";
import { BUCKET_LABELS, DECISION_BUCKETS, decisionBadge, FAILURE_NOTICES } from "./decisionLabels";
import {
  clearDecisionDraft,
  decisionDraftsAtom,
  decisionInbox,
  decisionInboxCommands,
  setDecisionDraft,
} from "./decisionInboxStore";

const SPLIT_MIN_WIDTH = 600;
const QUIET = { reportFailure: false, reportDefect: false } as const;

export function DecisionInboxView(props: {
  readonly environmentId: EnvironmentId;
  readonly homeLabel: string;
  readonly inbox: PolledState<DecisionInboxListResponse>;
  readonly connected: boolean;
  readonly width: number;
  readonly insets: { readonly left: number; readonly right: number; readonly bottom: number };
  readonly onAskHome: (item: DecisionInboxItem) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, insets } = props;
  const nowMs = useNowMinuteMs();
  const scrollRef = useRef<ScrollViewInstance>(null);
  const drafts = useAtomValue(decisionDraftsAtom);
  const canAnswer = !useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const answer = useAtomCommand(decisionInboxCommands.answer, QUIET);
  const defer = useAtomCommand(decisionInboxCommands.defer, QUIET);
  const [picked, setPicked] = useState<{
    readonly bucket: DecisionInboxUrgency | null;
    readonly itemKey: string | null;
  }>({ bucket: null, itemKey: null });
  const [pending, setPending] = useState<{
    readonly itemKey: string;
    readonly action: DecisionAction;
  } | null>(null);
  const [failure, setFailure] = useState<DecisionInboxFailure | null>(null);

  const groups = groupDecisionInboxItems(props.inbox.value?.items ?? []);
  const selection = resolveDecisionSelection(groups, picked);
  const split = props.width - insets.left - insets.right >= SPLIT_MIN_WIDTH;
  const outOfDate = props.inbox.error !== null || !props.connected;

  const pick = (item: DecisionInboxItem, bucket: DecisionInboxUrgency) => {
    dismissKeyboard();
    setFailure(null);
    setPicked({ bucket, itemKey: decisionItemKey(item) });
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  };

  const submit = async (action: DecisionAction, current: DecisionInboxSelection) => {
    const { item, bucket } = current;
    const itemKey = decisionItemKey(item);
    const draftKey = decisionDraftKey(item);
    const next = decisionAfter(current);
    if (pending !== null) return;
    dismissKeyboard();
    setFailure(null);
    setPending({ itemKey, action });
    const send = async () => {
      if (action === "defer")
        return defer({ environmentId, input: { itemId: item.itemId, project: item.project } });
      const hash = item.guard ? await computeDecisionSpecificsHash(item.guard.specifics) : null;
      if (item.guard && hash === null) return null;
      const draft =
        appAtomRegistry.get(decisionDraftsAtom)[draftKey] ?? initialDecisionAnswerDraft(item);
      return answer({ environmentId, input: buildDecisionAnswerRequest(item, draft, hash) });
    };
    const result = await send();
    setPending(null);
    if (result === null) {
      setFailure("specifics-unreadable");
      return;
    }
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const reason = classifyDecisionInboxFailure(squashAtomCommandFailure(result));
        setFailure(reason);
        if (reason === "specifics-changed") clearDecisionDraft(draftKey);
        if (reason === "closed")
          decisionInbox.update(environmentId, (response) =>
            withDecisionStatus(response, item, "answered"),
          );
      }
      void decisionInbox.refresh(environmentId);
      return;
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    if (action === "answer") clearDecisionDraft(draftKey);
    // A tap on another item while this one was sending wins.
    setPicked((latest) =>
      latest.itemKey !== null && latest.itemKey !== itemKey
        ? latest
        : { bucket: next ? bucket : null, itemKey: next && decisionItemKey(next) },
    );
    scrollRef.current?.scrollTo({ y: 0, animated: false });
    decisionInbox.update(environmentId, (response) =>
      withDecisionStatus(response, item, action === "answer" ? "answered" : "deferred"),
    );
    void decisionInbox.refresh(environmentId);
  };

  const notice =
    failure !== null
      ? m(FAILURE_NOTICES[failure])
      : outOfDate && selection !== null
        ? gt`Couldn't refresh the inbox. These items may be out of date.`
        : null;
  const noticeNode =
    notice === null ? null : (
      <Notice
        message={notice}
        icon="exclamationmark.triangle"
        tone={failure !== null ? "danger" : "default"}
        {...(failure !== null ? { onDismiss: () => setFailure(null) } : {})}
      />
    );

  if (selection === null) {
    return (
      <View
        className="flex-1 justify-center"
        style={{
          paddingLeft: insets.left,
          paddingRight: insets.right,
          paddingBottom: insets.bottom,
        }}
      >
        {failure !== null ? <View className="px-4">{noticeNode}</View> : null}
        {outOfDate ? (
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
            title={gt`All clear`}
            detail={gt`Nothing is waiting for you.`}
          />
        )}
      </View>
    );
  }

  const { item, items, index, bucket } = selection;
  const draftKey = decisionDraftKey(item);
  const readDraft = () =>
    appAtomRegistry.get(decisionDraftsAtom)[draftKey] ?? initialDecisionAnswerDraft(item);
  const card = (
    <DecisionCard
      item={item}
      environmentId={environmentId}
      homeLabel={props.homeLabel}
      nowMs={nowMs}
      framed={!split}
      draft={drafts[draftKey] ?? initialDecisionAnswerDraft(item)}
      readNote={() => readDraft().note}
      onChangeDraft={(change) => setDecisionDraft(draftKey, change(readDraft()))}
      canAnswer={canAnswer}
      pending={pending?.itemKey === decisionItemKey(item) ? pending.action : null}
      busy={pending !== null}
      position={{ index, count: items.length }}
      onStep={(offset) => {
        const target = items[index + offset];
        if (target) pick(target, bucket);
      }}
      onAskHome={() => props.onAskHome(item)}
      onDefer={() => void submit("defer", selection)}
      onConfirm={() => void submit("answer", selection)}
    />
  );
  const bottom = { paddingBottom: insets.bottom + 16 };

  if (split) {
    return (
      <View
        className="flex-1 flex-row"
        style={{ paddingLeft: insets.left, paddingRight: insets.right }}
      >
        <ScrollView
          className="w-[36%] max-w-88 grow-0 border-r border-border-subtle"
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          contentInsetAdjustmentBehavior="never"
          contentContainerStyle={bottom}
        >
          {DECISION_BUCKETS.map((candidate) =>
            groups[candidate].length === 0 ? null : (
              <View key={candidate} className="gap-1 px-3 pt-3">
                <BucketHeading bucket={candidate} count={groups[candidate].length} />
                {groups[candidate].map((row) => (
                  <DecisionRow
                    key={decisionItemKey(row)}
                    item={row}
                    selected={decisionItemKey(row) === decisionItemKey(item)}
                    onPress={() => pick(row, candidate)}
                  />
                ))}
              </View>
            ),
          )}
        </ScrollView>
        <View className="min-w-0 flex-1">
          <KeyboardPaddedBody>
            <ScrollView
              ref={scrollRef}
              automaticallyAdjustKeyboardInsets
              keyboardDismissMode="on-drag"
              keyboardShouldPersistTaps="handled"
              contentInsetAdjustmentBehavior="never"
              contentContainerClassName="gap-3.5 px-6 pt-4"
              contentContainerStyle={bottom}
            >
              {noticeNode}
              {card}
            </ScrollView>
          </KeyboardPaddedBody>
        </View>
      </View>
    );
  }

  return (
    <KeyboardPaddedBody>
      <ScrollView
        ref={scrollRef}
        className="flex-1"
        automaticallyAdjustKeyboardInsets
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="never"
        contentContainerClassName="gap-3"
        contentContainerStyle={{
          ...bottom,
          paddingTop: 12,
          paddingLeft: insets.left + 16,
          paddingRight: insets.right + 16,
        }}
      >
        <View className="flex-row flex-wrap gap-2">
          {DECISION_BUCKETS.map((candidate) => (
            <BucketPill
              key={candidate}
              bucket={candidate}
              count={groups[candidate].length}
              selected={candidate === bucket}
              onPress={() => {
                const [first] = groups[candidate];
                if (first) pick(first, candidate);
              }}
            />
          ))}
        </View>
        {noticeNode}
        <BucketHeading bucket={bucket} count={items.length} />
        {card}
        {items.map((row) =>
          row === item ? null : (
            <DecisionRow
              key={decisionItemKey(row)}
              item={row}
              framed
              selected={false}
              onPress={() => pick(row, bucket)}
            />
          ),
        )}
      </ScrollView>
    </KeyboardPaddedBody>
  );
}

function BucketPill(props: {
  readonly bucket: DecisionInboxUrgency;
  readonly count: number;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  const palette = useAccentPalette();
  const disabled = props.count === 0;
  const accent = props.bucket === "now" ? palette.urgent : palette.hero;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.selected, disabled }}
      disabled={disabled}
      hitSlop={4}
      onPress={props.onPress}
      className={cn(
        "min-h-9 justify-center rounded-full border border-border bg-subtle px-3.5 active:opacity-70",
        disabled && "opacity-50",
      )}
      style={props.selected ? { borderColor: accent } : undefined}
    >
      <Text
        className="text-sm font-t3-medium tabular-nums text-foreground-secondary"
        style={props.selected ? { color: accent } : undefined}
      >
        {`${m(BUCKET_LABELS[props.bucket])} (${props.count})`}
      </Text>
    </Pressable>
  );
}

function BucketHeading(props: { readonly bucket: DecisionInboxUrgency; readonly count: number }) {
  const m = useMessages();
  const palette = useAccentPalette();
  return (
    <Text
      accessibilityRole="header"
      className="px-1 font-mono text-xs uppercase tracking-wide text-foreground-muted"
      style={props.bucket === "now" ? { color: palette.urgent } : undefined}
    >
      {`${m(BUCKET_LABELS[props.bucket])} · ${props.count}`}
    </Text>
  );
}

function DecisionRow(props: {
  readonly item: DecisionInboxItem;
  readonly selected: boolean;
  readonly framed?: boolean;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  const palette = useAccentPalette();
  const { item } = props;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.selected }}
      onPress={props.onPress}
      className={cn(
        "flex-row items-center gap-3 overflow-hidden rounded-2xl px-3.5 py-3 active:opacity-70",
        props.framed && "border border-border bg-card",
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
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {item.project}
          {" · "}
          <RelativeTime timestamp={item.createdAt} />
        </Text>
        <Text textRole="body" className="font-t3-medium" numberOfLines={2}>
          {item.title}
        </Text>
        <View
          className={cn(
            "self-start rounded-full px-2 py-0.5",
            item.guard ? "bg-danger" : "bg-warning",
          )}
        >
          <Text
            className={cn(
              "text-xs font-t3-medium",
              item.guard ? "text-danger-foreground" : "text-warning-foreground",
            )}
          >
            {m(decisionBadge(item))}
          </Text>
        </View>
      </View>
      {props.framed ? (
        <SymbolView name="chevron.right" size={12} tintColorClassName="accent-chevron" />
      ) : null}
    </Pressable>
  );
}
