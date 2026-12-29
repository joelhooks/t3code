import { type ComposerTap } from "@t3tools/client-runtime/draft-origin";
import {
  canConfirmDecision,
  decisionItemKey,
  decisionNoteSend,
  type DecisionNoteSend,
  editDecisionNote,
  decisionDraftStoreKey,
  decisionUndoAtom,
  inlineDecisionStatus,
  resolveDecisionAnswerDraft,
  resolveInlineDecision,
  type DecisionItemRef,
  formatDecisionDueDate,
  DECISION_PREVIEW_LINES,
  decisionContextKind,
  decisionDisplayText,
  decisionOriginLabel,
  decisionPreviewLabel,
  decisionRiskBadge,
  toggleDecisionRow,
  unansweredDecisionChoiceCount,
  type DecisionAnswerDraft,
} from "@t3tools/client-runtime/cartridges";
import type { DecisionInboxItem } from "@t3tools/contracts/decisionInbox";
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useEffect, useLayoutEffect, useState, type ReactNode, type RefObject } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type ScrollViewInstance,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

import { tap } from "../diagnostics/uiTapCounts";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { Notice } from "../../components/ui/Notice";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useReduceMotionEnabled } from "../../lib/appState";
import { cn } from "../../lib/cn";
import { MOBILE_MOTION } from "../../lib/designTokens";
import { dismissKeyboard } from "../../lib/dismissKeyboard";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { useAccentPalette } from "../settings/appearance/useAccentPalette";
import { AnimatedDisclosure, AnimatedDisclosureChevron } from "./AnimatedDisclosure";
import {
  ACCEPTED_CHECKMARK_ENTERING,
  PILL_PRESS_IN_TIMING,
  PILL_PRESS_OUT_TIMING,
} from "./decisionInboxAnimations";
import { DecisionNoteBar, DecisionNoteRow, InlineDecisionNote } from "./DecisionNoteField";
import { FAILURE_NOTICES, formatDecisionAge } from "./decisionLabels";
import { useNowMinuteMs } from "../../lib/clock";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentScope } from "../../state/session";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import {
  clearDecisionSubmission,
  decisionDraftsAtom,
  decisionSubmissionsAtom,
  recheckUnknownDecisionSubmission,
  requestDecisionInboxDeepLink,
  setDecisionDraft,
  submitDecisionAction,
  useLiveDecisionInbox,
  type DecisionSubmission,
} from "./decisionInboxStore";
import { useActiveDecisionSideChatStatusForItem } from "./decisionSideChatStore";

const FOOTER_ENTER_TIMING = {
  duration: MOBILE_MOTION.enter,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
};
const FOOTER_EXIT_TIMING = {
  duration: MOBILE_MOTION.exit,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
};

export function InlineDecisionCard({
  thread,
  decision,
  visibility,
}: {
  readonly thread: ScopedThreadRef;
  readonly decision: DecisionItemRef;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const { environmentId, threadId } = thread;
  const storeKey = decisionDraftStoreKey(environmentId, decision);
  const live = useLiveDecisionInbox(environmentId);
  const connected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected";
  const state = resolveInlineDecision(
    connected ? live : { status: "pending" },
    decision,
    visibility,
  );
  const selectTab = useSelectWorkspaceTab();
  const m = useMessages();
  const gt = useGT();
  const nowMs = useNowMinuteMs();
  const canAnswer = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const undo = useAtomValue(decisionUndoAtom(storeKey));
  const savedDraft = useAtomValue(decisionDraftsAtom, (drafts) => drafts[storeKey]);
  const submission = useAtomValue(decisionSubmissionsAtom, (submissions) => submissions[storeKey]);

  if (state.kind === "guarded" || state.kind === "inherited") {
    return (
      <View className="gap-3 rounded-2xl border border-border p-4">
        <View className="flex-row flex-wrap items-center gap-2">
          {state.kind === "guarded" ? (
            <Text
              textRole="caption"
              className="rounded-full bg-danger px-2.5 py-1 font-t3-semibold text-danger-foreground"
            >
              {m(state.badge)}
            </Text>
          ) : null}
          <Text textRole="caption" className="text-foreground-muted">
            {m(inlineDecisionStatus(state.status))}
          </Text>
        </View>
        <Text accessibilityRole="header" textRole="title" className="font-t3-bold text-foreground">
          {state.title}
        </Text>
        {state.kind === "guarded" ? (
          <Text selectable textRole="body" className="font-mono text-foreground">
            {state.specifics}
          </Text>
        ) : null}
        <Pressable
          accessibilityRole="button"
          className="min-h-[44px] items-center justify-center rounded-full bg-subtle-strong px-4 active:opacity-75"
          onPress={() => {
            requestDecisionInboxDeepLink({ environmentId, itemId: state.key });
            selectTab("inbox");
          }}
        >
          <Text
            textRole="body"
            className="font-t3-semibold text-foreground"
          >{gt`Open in Inbox`}</Text>
        </Pressable>
      </View>
    );
  }
  if (state.kind !== "ordinary") {
    return (
      <View className="flex-row items-center justify-between gap-3 rounded-2xl border border-border px-4 py-2">
        <View className="min-w-0 flex-1 flex-row items-center gap-2">
          {state.kind === "answered" ? (
            <Text
              textRole="footnote"
              numberOfLines={1}
              className="min-w-0 shrink font-t3-medium text-foreground"
            >
              {state.title}
            </Text>
          ) : null}
          <Text textRole="footnote" className="shrink-0 text-foreground-muted">
            {undo ? gt`Answered` : m(inlineDecisionStatus(state.kind))}
          </Text>
        </View>
        {undo ? (
          <Pressable
            accessibilityRole="button"
            className="min-h-[44px] justify-center px-3"
            onPress={undo.run}
          >
            <Text textRole="body" className="font-t3-semibold text-foreground">
              {gt`Undo`}
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  }
  const { selection } = state;
  const { item } = selection;
  const submit = (action: "answer" | "defer") =>
    void submitDecisionAction({ environmentId, threadId, selection, action, resolve: m });
  return (
    <View className="rounded-2xl border border-border pt-2">
      <DecisionCard
        key={storeKey}
        inline
        item={item}
        environmentId={environmentId}
        nowMs={nowMs}
        showAskHomeInline={false}
        draft={resolveDecisionAnswerDraft(item, savedDraft)}
        onChangeDraft={(change) =>
          setDecisionDraft(
            storeKey,
            change(
              resolveDecisionAnswerDraft(item, appAtomRegistry.get(decisionDraftsAtom)[storeKey]),
            ),
          )
        }
        canAnswer={canAnswer}
        submission={submission}
        bottomInset={0}
        sideInsets={{ left: 0, right: 0 }}
        onDefer={() => submit("defer")}
        onConfirm={() => submit("answer")}
        onRecheckUnknown={() =>
          void recheckUnknownDecisionSubmission({
            environmentId,
            selection,
            inline: true,
            resolve: m,
          })
        }
      />
    </View>
  );
}

export function DecisionCard({
  scrollRef,
  ...props
}: {
  readonly item: DecisionInboxItem;
  readonly environmentId: EnvironmentId;
  readonly inline?: boolean;
  readonly homeLabel?: string;
  readonly nowMs: number;
  readonly showAskHomeInline: boolean;
  readonly draft: DecisionAnswerDraft;
  readonly readNote?: () => DecisionAnswerDraft;
  readonly onChangeDraft: (change: (draft: DecisionAnswerDraft) => DecisionAnswerDraft) => void;
  readonly canAnswer: boolean;
  readonly submission: DecisionSubmission | undefined;
  readonly startingSideChat?: boolean;
  readonly sendingNote?: boolean;
  readonly scrollRef?: RefObject<ScrollViewInstance | null>;
  readonly bottomInset: number;
  readonly sideInsets: { readonly left: number; readonly right: number };
  readonly onAskHome?: () => void;
  readonly onSendNote?: (note: DecisionNoteSend) => Promise<boolean>;
  readonly onDefer?: () => void;
  readonly onConfirm: () => void;
  readonly onRecheckUnknown: () => void;
  readonly outOfDateNotice?: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const palette = useAccentPalette();
  const { colors, colorScheme } = useControlTheme();
  const reduceMotion = useReduceMotionEnabled();
  const { item, draft, submission } = props;
  const { link: activeSideChat, activity: sideChatActivity } =
    useActiveDecisionSideChatStatusForItem(props.environmentId, item);
  const hasActiveSideChat = activeSideChat !== null;
  const startingSideChat = props.startingSideChat === true;
  const sendingNote = props.sendingNote === true;
  const itemKey = decisionItemKey(item);
  const context = decisionContextKind(item);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const contextExpanded = expandedKey === draft.terms;

  const [noteState, setNoteState] = useState<{ readonly key: string; readonly open: boolean }>(
    () => ({ key: itemKey, open: false }),
  );
  const [dictationBusy, setDictationBusy] = useState(false);
  const [noteBarHeight, setNoteBarHeight] = useState(88);
  const [footerHeight, setFooterHeight] = useState(76 + props.bottomInset);
  const noteOpen = (noteState.key === itemKey && noteState.open) || dictationBusy;
  const footerOpacity = useSharedValue(noteOpen ? 0 : 1);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the Reanimated footer opacity animation on unmount
  useLayoutEffect(
    () => () => {
      cancelAnimation(footerOpacity);
    },
    [footerOpacity],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- crossfades the action footer cleanly while keeping its layout space stable
  useEffect(() => {
    footerOpacity.set(
      withTiming(noteOpen ? 0 : 1, noteOpen ? FOOTER_EXIT_TIMING : FOOTER_ENTER_TIMING),
    );
  }, [footerOpacity, noteOpen]);

  const footerAnimatedStyle = useAnimatedStyle(() => ({
    opacity: footerOpacity.value,
  }));

  const openNote = () => setNoteState({ key: itemKey, open: true });
  const closeNoteIfIdle = () => {
    if (!dictationBusy && !sendingNote) {
      dismissKeyboard();
      setNoteState({ key: itemKey, open: false });
    }
  };
  const handleSendNote = (tap?: ComposerTap) => {
    if (!props.onSendNote || !props.readNote) return;
    const latestNote = decisionNoteSend(props.readNote(), tap);
    if (latestNote.text.length === 0) return;
    void props.onSendNote(latestNote).then((sent) => {
      if (sent) {
        dismissKeyboard();
        setNoteState({ key: itemKey, open: false });
      }
    });
  };

  const isSubmitting = submission?.tag === "submitting";
  const isAccepted = submission?.tag === "accepted";
  const isFailed = submission?.tag === "failed";
  const isUnknownFailure = isFailed && submission.effect === "unknown";
  const locked = !props.canAnswer || isSubmitting || isAccepted;

  const deferDisabled = locked || item.status === "deferred";
  const desk = decisionOriginLabel(item);
  const age = formatDecisionAge(item.createdAt, props.nowMs, m);
  const due = item.dueBy ? formatDecisionDueDate(item.dueBy, props.nowMs, locale) : null;
  const risk = decisionRiskBadge(item);
  const fallback = item.choices
    .flatMap((choice) => choice.options)
    .find((option) => option.id === item.defaultOption);
  const remainingChoices = unansweredDecisionChoiceCount(item, draft);
  const confirmReady = canConfirmDecision(item, draft);

  const radioRingColor = colorScheme === "dark" ? "#7f849c" : colors["--color-border"];

  const confirmLabel =
    isSubmitting && submission.action === "answer"
      ? gt`Sending…`
      : isAccepted
        ? submission.settlement === "recorded"
          ? gt`Recorded`
          : gt`Sent`
        : isUnknownFailure
          ? gt`Check again`
          : isFailed
            ? gt`Try again`
            : remainingChoices > 0 && item.choices.length > 1
              ? gt`Choose ${{ count: remainingChoices }} more`
              : gt({ context: "verb, submits chosen decision" })`Confirm`;

  const confirmDisabled =
    isSubmitting || isAccepted || (!isUnknownFailure && (!props.canAnswer || !confirmReady));

  return (
    <View className={props.inline ? undefined : "flex-1"}>
      <DecisionCardContent
        inline={props.inline}
        scrollRef={scrollRef}
        onDrag={closeNoteIfIdle}
        insets={{
          paddingTop: props.showAskHomeInline ? 14 : 8,
          paddingBottom: Math.max(24, noteOpen ? noteBarHeight - footerHeight + 24 : 24),
          paddingLeft: props.sideInsets.left + 16,
          paddingRight: props.sideInsets.right + 16,
        }}
      >
        {props.outOfDateNotice ? (
          <Notice message={props.outOfDateNotice} icon="exclamationmark.triangle" tone="default" />
        ) : null}

        <View className={cn("gap-4", isSubmitting && "opacity-60")}>
          <View className="flex-row items-center justify-between gap-3">
            <Text
              textRole="caption"
              maxFontSizeMultiplier={1.15}
              numberOfLines={1}
              className="min-w-0 flex-1 text-foreground-muted"
            >
              {[
                desk,
                age,
                item.snoozeReason === "investigating" ? gt`Investigating` : null,
                item.signed ? gt({ context: "the request carries a signature" })`Signed` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
              {due ? (
                <Text
                  textRole="caption"
                  maxFontSizeMultiplier={1.15}
                  style={{ color: palette.danger }}
                >
                  {` · ${gt`due ${{ date: due }}`}`}
                </Text>
              ) : null}
            </Text>
            {props.inline && item.status === "deferred" ? (
              <Text textRole="caption" className="shrink-0 font-t3-semibold text-foreground">
                {gt`Deferred`}
              </Text>
            ) : null}
            {props.showAskHomeInline ? (
              <Pressable
                accessibilityRole="button"
                accessibilityHint={
                  hasActiveSideChat
                    ? gt`Opens the active side chat for this decision`
                    : gt`Starts a side chat to discuss this decision`
                }
                accessibilityState={{ busy: startingSideChat, disabled: startingSideChat }}
                disabled={startingSideChat}
                onPress={() => {
                  dismissKeyboard();
                  closeNoteIfIdle();
                  props.onAskHome?.();
                }}
                hitSlop={6}
                className="min-h-[44px] max-w-48 shrink-0 flex-row items-center gap-1.5 rounded-full border border-border bg-card px-3.5 active:opacity-70"
                style={hasActiveSideChat ? { borderColor: palette.hero } : undefined}
              >
                {startingSideChat || sideChatActivity === "working" ? (
                  <AppActivityIndicator size={13} color={palette.hero} />
                ) : hasActiveSideChat ? (
                  <View
                    className="size-2 shrink-0 rounded-full"
                    style={{
                      backgroundColor:
                        sideChatActivity === "replied" ? palette.urgent : palette.hero,
                    }}
                  />
                ) : (
                  <SymbolView name="bubble.left" size={14} tintColor={palette.hero} />
                )}
                <Text
                  textRole="footnote"
                  maxFontSizeMultiplier={1.15}
                  className="shrink font-t3-medium text-foreground"
                  style={hasActiveSideChat ? { color: palette.hero } : undefined}
                  numberOfLines={1}
                >
                  {hasActiveSideChat
                    ? sideChatActivity === "replied"
                      ? gt`New reply`
                      : sideChatActivity === "working"
                        ? gt`Working…`
                        : gt`Open chat`
                    : gt`Ask ${{ name: props.homeLabel ?? "" }}`}
                </Text>
                {hasActiveSideChat ? (
                  <SymbolView
                    name="chevron.right"
                    size={11}
                    tintColor={palette.hero}
                    weight="semibold"
                  />
                ) : null}
              </Pressable>
            ) : null}
          </View>

          <View className="gap-2">
            <Text
              accessibilityRole="header"
              textRole="title"
              maxFontSizeMultiplier={1.15}
              className="font-t3-bold text-foreground"
            >
              {decisionDisplayText(item.title)}
            </Text>
            {item.why ? (
              <DecisionPreview
                key={item.why}
                field="why"
                inline={props.inline === true}
                text={decisionDisplayText(item.why)}
              />
            ) : null}
          </View>
          {risk ? (
            <View className="self-start rounded-full bg-danger px-2.5 py-1">
              <Text
                textRole="caption"
                maxFontSizeMultiplier={1.15}
                className="font-t3-medium text-danger-foreground"
              >
                {m(risk)}
              </Text>
            </View>
          ) : null}
          {item.guard ? (
            <View className="gap-2">
              <Text
                textRole="caption"
                maxFontSizeMultiplier={1.15}
                className="px-1 font-t3-medium uppercase tracking-wide text-foreground-muted"
              >
                {gt`Specifics`}
              </Text>
              <View
                className="rounded-[20px] border border-border px-4 py-3"
                style={{ backgroundColor: palette.inset }}
              >
                <DecisionPreview
                  key={item.guard.specifics}
                  field="specifics"
                  text={item.guard.specifics}
                />
              </View>
            </View>
          ) : null}

          {item.choices.map((choice) => (
            <View key={choice.key} accessibilityRole="radiogroup" className="gap-2">
              {choice.label.trim() ? (
                <Text
                  textRole="caption"
                  maxFontSizeMultiplier={1.15}
                  className="px-1 font-t3-medium uppercase tracking-wide text-foreground-muted"
                >
                  {choice.label}
                </Text>
              ) : null}
              <View className="overflow-hidden rounded-[20px] bg-card">
                {choice.options.map((option, index) => {
                  const selected = draft.values[choice.key] === option.id;
                  const recommended = option.id === choice.suggest;
                  return (
                    <View key={option.id}>
                      {index > 0 ? (
                        <View
                          className="ml-4 bg-border-subtle"
                          style={{ height: StyleSheet.hairlineWidth }}
                        />
                      ) : null}
                      <Pressable
                        accessibilityRole="radio"
                        accessibilityLabel={
                          recommended ? gt`${{ option: option.label }}, recommended` : option.label
                        }
                        accessibilityHint={option.outcome || undefined}
                        accessibilityState={{ checked: selected, disabled: locked }}
                        disabled={locked}
                        onPress={() => {
                          if (!props.inline) tap("card.choice");
                          dismissKeyboard();
                          closeNoteIfIdle();
                          props.onChangeDraft((current) => ({
                            ...current,
                            values: { ...current.values, [choice.key]: option.id },
                          }));
                        }}
                        className={cn(
                          "min-h-[44px] flex-row items-center gap-3 px-4 py-3 active:opacity-75",
                          locked && "opacity-60",
                        )}
                        style={selected ? { backgroundColor: palette.heroFill } : undefined}
                      >
                        <View className="min-w-0 flex-1 gap-0.5">
                          <Text textRole="body" className="font-t3-medium text-foreground">
                            {option.label}
                          </Text>
                          {recommended ? (
                            <Text
                              textRole="caption"
                              maxFontSizeMultiplier={1.15}
                              className="font-t3-medium"
                              style={{ color: palette.hero }}
                            >
                              {gt`Recommended`}
                            </Text>
                          ) : null}
                          {option.outcome ? (
                            <Text textRole="label" className="text-foreground-muted">
                              {option.outcome}
                            </Text>
                          ) : null}
                        </View>
                        <View
                          className="size-6 shrink-0 items-center justify-center rounded-full"
                          style={
                            selected
                              ? { backgroundColor: palette.hero }
                              : { borderWidth: 1.5, borderColor: radioRingColor }
                          }
                        >
                          {selected ? (
                            <SymbolView
                              name="checkmark"
                              size={12}
                              tintColor={palette.onHero}
                              weight="bold"
                            />
                          ) : null}
                        </View>
                      </Pressable>
                    </View>
                  );
                })}
              </View>
            </View>
          ))}

          {item.rows ? (
            <View className="gap-2">
              {item.rows.label.trim() ? (
                <Text
                  textRole="caption"
                  maxFontSizeMultiplier={1.15}
                  className="px-1 font-t3-medium uppercase tracking-wide text-foreground-muted"
                >
                  {item.rows.label}
                </Text>
              ) : null}
              <View className="overflow-hidden rounded-[20px] bg-card">
                {item.rows.items.map((row, index) => {
                  const checked = draft.rows.includes(row.v);
                  return (
                    <View key={row.v}>
                      {index > 0 ? (
                        <View
                          className="ml-4 bg-border-subtle"
                          style={{ height: StyleSheet.hairlineWidth }}
                        />
                      ) : null}
                      <Pressable
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked, disabled: locked }}
                        disabled={locked}
                        onPress={() => {
                          if (!props.inline) tap("card.choice");
                          dismissKeyboard();
                          closeNoteIfIdle();
                          props.onChangeDraft((current) => toggleDecisionRow(current, row.v));
                        }}
                        className={cn(
                          "min-h-[44px] flex-row items-center gap-3 px-4 py-3 active:opacity-75",
                          locked && "opacity-60",
                        )}
                        style={checked ? { backgroundColor: palette.heroFill } : undefined}
                      >
                        <Text textRole="body" className="min-w-0 flex-1 text-foreground">
                          {row.label}
                        </Text>
                        <View
                          className="size-5 shrink-0 items-center justify-center rounded-md"
                          style={
                            checked
                              ? { backgroundColor: palette.hero }
                              : { borderWidth: 1.5, borderColor: radioRingColor }
                          }
                        >
                          {checked ? (
                            <SymbolView
                              name="checkmark"
                              size={11}
                              tintColor={palette.onHero}
                              weight="bold"
                            />
                          ) : null}
                        </View>
                      </Pressable>
                    </View>
                  );
                })}
              </View>
            </View>
          ) : null}

          {fallback ? (
            <Text
              textRole="caption"
              maxFontSizeMultiplier={1.15}
              className="px-1 text-foreground-muted"
            >
              {gt`If it goes unanswered: ${{ option: fallback.label }}`}
            </Text>
          ) : null}

          {props.inline ? (
            <InlineDecisionNote
              editable={!locked}
              value={draft.note}
              onChangeText={(note) =>
                props.onChangeDraft((current) => editDecisionNote(current, note, "editor"))
              }
            />
          ) : (
            <DecisionNoteRow
              value={draft.note}
              disabled={locked}
              sendingNote={sendingNote}
              onPress={openNote}
              onSendNote={handleSendNote}
            />
          )}
          {context ? (
            <View className="overflow-hidden rounded-[20px] bg-card">
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: contextExpanded }}
                onPress={() => {
                  dismissKeyboard();
                  if (!props.inline) tap("card.context");
                  setExpandedKey(contextExpanded ? null : draft.terms);
                }}
                className="min-h-[44px] flex-row items-center justify-between gap-2 px-4 py-3 active:opacity-75"
              >
                <Text textRole="footnote" className="font-t3-medium text-foreground-secondary">
                  {context === "exact-text" ? gt`Read the exact text` : gt`Full context`}
                </Text>
                <AnimatedDisclosureChevron
                  expanded={contextExpanded}
                  name="chevron.right"
                  size={12}
                  tintColorClassName="accent-chevron"
                />
              </Pressable>
              <AnimatedDisclosure expanded={contextExpanded}>
                <View
                  className="gap-3 px-4 pb-4 pt-3"
                  style={{
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: colors["--color-border-subtle"],
                  }}
                >
                  {item.statusSummary?.trim() ? (
                    <Text textRole="footnote" className="text-foreground">
                      {decisionDisplayText(item.statusSummary)}
                    </Text>
                  ) : null}
                  {item.facts && item.facts.length > 0 ? (
                    <View className="overflow-hidden rounded-[20px] bg-card">
                      {item.facts.map((fact, index) => (
                        <View key={`${fact.k}:${fact.v}`}>
                          {index > 0 ? (
                            <View
                              className="ml-4 bg-border-subtle"
                              style={{ height: StyleSheet.hairlineWidth }}
                            />
                          ) : null}
                          <View className="min-h-[44px] flex-row items-center justify-between gap-3 px-4 py-3">
                            <Text textRole="footnote" className="shrink-0 text-foreground-muted">
                              {decisionDisplayText(fact.k)}
                            </Text>
                            <Text
                              textRole="footnote"
                              className="min-w-0 flex-1 text-right font-t3-medium text-foreground"
                            >
                              {decisionDisplayText(fact.v)}
                            </Text>
                          </View>
                        </View>
                      ))}
                    </View>
                  ) : null}

                  {item.notes && item.notes.length > 0 ? (
                    <View className="gap-2">
                      <Text
                        accessibilityRole="header"
                        textRole="caption"
                        maxFontSizeMultiplier={1.15}
                        className="px-1 font-t3-medium uppercase tracking-wide text-foreground-muted"
                      >
                        {gt`Notes`}
                      </Text>
                      <View className="overflow-hidden rounded-[20px] bg-card">
                        {item.notes.map((note, index) => {
                          const authorLabel =
                            note.author === "side_chat" ? gt`Side chat` : gt`Update`;
                          const noteAge = formatDecisionAge(note.at, props.nowMs, m);
                          return (
                            <View
                              key={`${note.at}:${note.author}:${note.threadId ?? ""}:${note.body}`}
                            >
                              {index > 0 ? (
                                <View
                                  className="ml-4 bg-border-subtle"
                                  style={{ height: StyleSheet.hairlineWidth }}
                                />
                              ) : null}
                              <View className="gap-1 px-4 py-3">
                                <View className="flex-row items-center justify-between gap-2">
                                  <Text
                                    textRole="caption"
                                    maxFontSizeMultiplier={1.15}
                                    className="font-t3-semibold text-foreground-muted"
                                  >
                                    {authorLabel}
                                  </Text>
                                  {noteAge ? (
                                    <Text
                                      textRole="caption"
                                      maxFontSizeMultiplier={1.15}
                                      className="shrink-0 text-foreground-muted"
                                    >
                                      {noteAge}
                                    </Text>
                                  ) : null}
                                </View>
                                <Text selectable textRole="footnote" className="text-foreground">
                                  {note.body}
                                </Text>
                              </View>
                            </View>
                          );
                        })}
                      </View>
                    </View>
                  ) : null}

                  {item.stakes ? (
                    <Text textRole="footnote" className="text-foreground">
                      <T>
                        <Text textRole="footnote" className="font-t3-bold">
                          Stakes:
                        </Text>{" "}
                        <Var>{item.stakes}</Var>
                      </T>
                    </Text>
                  ) : null}
                  {item.reversible?.why ? (
                    <Text textRole="label" className="text-foreground-muted">
                      {item.reversible.why}
                    </Text>
                  ) : null}
                  {item.body.trim() ? <DecisionBody markdown={item.body} /> : null}
                  {item.assumes?.length ? (
                    <Text textRole="label" className="text-foreground-muted">
                      {gt`Assumes: ${{ list: item.assumes.join("; ") }}`}
                    </Text>
                  ) : null}
                  {item.source?.trim() ? (
                    <Text
                      textRole="caption"
                      maxFontSizeMultiplier={1.15}
                      className="text-foreground-muted"
                    >
                      {item.source.trim()}
                    </Text>
                  ) : null}
                  {item.refs.length > 0 ? (
                    <Text selectable className="font-mono text-xs text-foreground-muted">
                      {item.refs.join("\n")}
                    </Text>
                  ) : null}
                </View>
              </AnimatedDisclosure>
            </View>
          ) : null}
        </View>
      </DecisionCardContent>

      {/* Keep the action footer mounted in-flow so toggling the note bar never resizes the ScrollView. */}
      <Animated.View
        accessibilityElementsHidden={noteOpen}
        importantForAccessibility={noteOpen ? "no-hide-descendants" : "auto"}
        pointerEvents={noteOpen ? "none" : "auto"}
        onLayout={(event) => {
          const nextHeight = Math.round(event.nativeEvent.layout.height);
          if (nextHeight > 0 && nextHeight !== footerHeight) setFooterHeight(nextHeight);
        }}
        className="gap-2 pt-2"
        style={[
          {
            paddingLeft: props.sideInsets.left + 16,
            paddingRight: props.sideInsets.right + 16,
            paddingBottom: props.bottomInset + 10,
          },
          footerAnimatedStyle,
        ]}
      >
        {isFailed ? (
          <Notice
            message={m(FAILURE_NOTICES[submission.failure])}
            icon="exclamationmark.triangle"
            tone="danger"
            onDismiss={() =>
              clearDecisionSubmission(decisionDraftStoreKey(props.environmentId, item))
            }
          />
        ) : null}
        {!props.canAnswer ? (
          <Text
            textRole="caption"
            maxFontSizeMultiplier={1.15}
            className="px-2 text-foreground-muted"
          >
            <T>This connection cannot submit answers.</T>
          </Text>
        ) : null}
        <GlassSurface
          className="flex-row items-center gap-2 rounded-full p-1.5"
          fallbackColor={colors["--color-card"]}
          style={{ borderRadius: 999 }}
        >
          {props.onDefer ? (
            <ActionPill
              accessibilityLabel={gt({ context: "verb, defers the item" })`Later`}
              disabled={deferDisabled}
              busy={isSubmitting && submission.action === "defer"}
              reduceMotion={reduceMotion}
              containerClassName="shrink-0"
              pressableClassName={cn(
                "min-h-[48px] min-w-[96px] flex-row items-center justify-center gap-1.5 rounded-full bg-subtle-strong px-5 active:opacity-80",
                deferDisabled && "opacity-50",
              )}
              onPress={() => {
                dismissKeyboard();
                if (!props.inline) tap("card.later");
                props.onDefer?.();
              }}
            >
              {isSubmitting && submission.action === "defer" ? (
                <AppActivityIndicator size={14} colorClassName="accent-foreground" />
              ) : null}
              <Text
                textRole="body"
                maxFontSizeMultiplier={1.15}
                numberOfLines={1}
                className="font-t3-semibold text-foreground"
              >
                {gt({ context: "verb, defers the item" })`Later`}
              </Text>
            </ActionPill>
          ) : null}
          <ActionPill
            accessibilityLabel={confirmLabel}
            disabled={confirmDisabled}
            busy={isSubmitting && submission.action === "answer"}
            reduceMotion={reduceMotion}
            containerClassName="flex-1"
            pressableClassName={cn(
              "min-h-[48px] flex-row items-center justify-center gap-2 rounded-full px-5 active:opacity-85",
              confirmDisabled && !isSubmitting && !isAccepted && "opacity-45",
            )}
            pressableStyle={{ backgroundColor: palette.hero }}
            onPress={() => {
              dismissKeyboard();
              if (isUnknownFailure) {
                props.onRecheckUnknown();
              } else {
                if (!props.inline) tap("card.confirm");
                props.onConfirm();
              }
            }}
          >
            {isSubmitting && submission.action === "answer" ? (
              <AppActivityIndicator size={14} color={palette.onHero} />
            ) : isAccepted ? (
              <Animated.View entering={reduceMotion ? undefined : ACCEPTED_CHECKMARK_ENTERING}>
                <SymbolView name="checkmark" size={15} tintColor={palette.onHero} weight="bold" />
              </Animated.View>
            ) : null}
            <Text
              textRole="body"
              maxFontSizeMultiplier={1.15}
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.8}
              className="font-t3-semibold"
              style={{ color: palette.onHero }}
            >
              {confirmLabel}
            </Text>
          </ActionPill>
        </GlassSurface>
      </Animated.View>

      {props.readNote ? (
        <DecisionNoteBar
          key={itemKey}
          open={noteOpen}
          environmentId={props.environmentId}
          ownerKey={`decision-note:${props.environmentId}:${itemKey}`}
          label={decisionDisplayText(item.title)}
          value={draft.note}
          readValue={() => props.readNote?.().note ?? ""}
          disabled={locked}
          sendingNote={sendingNote}
          bottomInset={props.bottomInset}
          sideInsets={props.sideInsets}
          onChange={(note, source) =>
            props.onChangeDraft((current) => editDecisionNote(current, note, source))
          }
          onDone={() => {
            dismissKeyboard();
            setNoteState({ key: itemKey, open: false });
          }}
          onSendNote={handleSendNote}
          onDictationBusyChange={setDictationBusy}
          onHeightChange={setNoteBarHeight}
        />
      ) : null}
    </View>
  );
}

function DecisionCardContent({
  scrollRef,
  ...props
}: {
  readonly inline: boolean | undefined;
  readonly scrollRef: RefObject<ScrollViewInstance | null> | undefined;
  readonly onDrag: () => void;
  readonly insets: ViewStyle;
  readonly children: ReactNode;
}) {
  if (props.inline) return <View className="gap-4 px-4 py-2">{props.children}</View>;
  return (
    <ScrollView
      ref={scrollRef}
      className="flex-1"
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
      contentInsetAdjustmentBehavior="never"
      onScrollBeginDrag={props.onDrag}
      contentContainerClassName="gap-4"
      contentContainerStyle={props.insets}
    >
      {props.children}
    </ScrollView>
  );
}

function DecisionPreview({
  inline,
  field,
  text,
}: {
  readonly inline?: boolean;
  readonly field: keyof typeof DECISION_PREVIEW_LINES;
  readonly text: string;
}) {
  const m = useMessages();
  const palette = useAccentPalette();
  const [expanded, setExpanded] = useState(false);
  const [lines, setLines] = useState(0);
  const limit = DECISION_PREVIEW_LINES[field];
  const typography =
    field === "specifics" ? { className: "font-mono text-sm" } : { textRole: "footnote" as const };
  return (
    <View>
      {/* A clamped native Text can report only its visible lines. Measure at the same width without the clamp. */}
      <Text
        {...typography}
        aria-hidden
        pointerEvents="none"
        style={{ position: "absolute", left: 0, right: 0, opacity: 0 }}
        onTextLayout={(event) => setLines(event.nativeEvent.lines.length)}
      >
        {text}
      </Text>
      <Text
        {...typography}
        selectable={field === "specifics"}
        numberOfLines={expanded ? undefined : limit}
      >
        {text}
      </Text>
      {lines > limit ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => {
            if (!inline && field === "why") tap("card.why");
            setExpanded(!expanded);
          }}
          className="min-h-[44px] self-start justify-center active:opacity-70"
        >
          <Text textRole="footnote" className="font-t3-medium" style={{ color: palette.hero }}>
            {m(decisionPreviewLabel(field, expanded, lines))}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function ActionPill(props: {
  readonly accessibilityLabel: string;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly reduceMotion: boolean;
  readonly containerClassName?: string;
  readonly pressableClassName: string;
  readonly pressableStyle?: StyleProp<ViewStyle>;
  readonly onPress: () => void;
  readonly children: ReactNode;
}) {
  const scale = useSharedValue(1);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the Reanimated pill press scale animation on unmount
  useLayoutEffect(
    () => () => {
      cancelAnimation(scale);
    },
    [scale],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resets pill press scale to rest if the button disables mid-press
  useEffect(() => {
    if (props.disabled) {
      scale.set(props.reduceMotion ? 1 : withTiming(1, PILL_PRESS_OUT_TIMING));
    }
  }, [props.disabled, props.reduceMotion, scale]);

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));

  return (
    <Animated.View className={props.containerClassName} style={animatedStyle}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.accessibilityLabel}
        accessibilityState={{
          disabled: props.disabled,
          busy: props.busy,
        }}
        disabled={props.disabled}
        onPressIn={() => {
          if (!props.reduceMotion && !props.disabled) {
            scale.set(withTiming(0.97, PILL_PRESS_IN_TIMING));
          }
        }}
        onPressOut={() => {
          if (!props.reduceMotion) {
            scale.set(withTiming(1, PILL_PRESS_OUT_TIMING));
          }
        }}
        onPress={props.onPress}
        className={props.pressableClassName}
        style={props.pressableStyle}
      >
        {props.children}
      </Pressable>
    </Animated.View>
  );
}

function DecisionBody(props: { readonly markdown: string }) {
  const styles = useMarkdownPreviewStyles();
  const openLink = useOpenPullRequest();
  return (
    <SelectableMarkdownText
      markdown={props.markdown}
      textStyle={styles.nativeTextStyle}
      onLinkPress={(href) => void openLink(href)}
      preserveSoftBreaks
    />
  );
}
