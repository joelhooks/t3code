import {
  canConfirmDecision,
  decisionDraftKey,
  formatDecisionDueDate,
  toggleDecisionRow,
  type DecisionAnswerDraft,
} from "@t3tools/client-runtime/cartridges";
import type { DecisionInboxItem, EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { dismissKeyboard } from "../../lib/dismissKeyboard";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { useAccentPalette } from "../settings/appearance/useAccentPalette";
import { DecisionNoteField } from "./DecisionNoteField";
import { decisionRiskBadge } from "./decisionLabels";

export type DecisionAction = "answer" | "defer";

export function DecisionCard(props: {
  readonly item: DecisionInboxItem;
  readonly environmentId: EnvironmentId;
  readonly homeLabel: string;
  readonly nowMs: number;
  readonly framed: boolean;
  readonly draft: DecisionAnswerDraft;
  readonly readNote: () => string;
  readonly onChangeDraft: (change: (draft: DecisionAnswerDraft) => DecisionAnswerDraft) => void;
  readonly canAnswer: boolean;
  readonly pending: DecisionAction | null;
  /** An answer is being sent, for this item or another. */
  readonly busy: boolean;
  readonly position: { readonly index: number; readonly count: number };
  readonly onStep: (offset: -1 | 1) => void;
  readonly onAskHome: () => void;
  readonly onDefer: () => void;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const palette = useAccentPalette();
  const { item, draft, position } = props;
  const locked = !props.canAnswer || props.busy;
  const due = item.dueBy ? formatDecisionDueDate(item.dueBy, props.nowMs, locale) : null;
  const risk = decisionRiskBadge(item);
  const fallback = item.choices
    .flatMap((choice) => choice.options)
    .find((option) => option.id === item.defaultOption);
  const metadata = [
    item.project,
    item.asker?.name,
    item.signed ? gt({ context: "the request carries a signature" })`Signed` : null,
  ].filter(Boolean);
  return (
    <View
      className={cn("gap-3.5", props.framed && "rounded-[20px] border bg-card p-4")}
      style={props.framed ? { borderColor: palette.hero } : undefined}
    >
      <View className="flex-row items-center gap-3">
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={2}>
          {metadata.join(" · ")}
          {due ? (
            <Text className="text-xs" style={{ color: palette.danger }}>
              {` · ${gt`due ${{ date: due }}`}`}
            </Text>
          ) : null}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityHint={gt`Adds this item to your draft in the chat`}
          onPress={props.onAskHome}
          hitSlop={6}
          className="min-h-9 max-w-44 shrink-0 flex-row items-center gap-1.5 rounded-full border border-border bg-subtle-strong px-3 active:opacity-70"
        >
          <SymbolView name="bubble.left" size={13} tintColor={palette.hero} />
          <Text className="shrink text-sm font-t3-medium" numberOfLines={1}>
            {gt`Ask ${{ name: props.homeLabel }}`}
          </Text>
        </Pressable>
      </View>

      <View className="gap-1">
        <Text accessibilityRole="header" textRole="title" className="font-t3-bold">
          {item.title}
        </Text>
        {item.why ? <Text className="text-sm text-foreground-muted">{item.why}</Text> : null}
      </View>

      {item.stakes || risk ? (
        <View className="flex-row flex-wrap items-center gap-2 rounded-2xl border border-border bg-subtle px-3.5 py-3">
          {item.stakes ? (
            <Text className="min-w-40 flex-1 text-sm">
              <T>
                <Text className="text-sm font-t3-bold">Stakes:</Text> <Var>{item.stakes}</Var>
              </T>
            </Text>
          ) : null}
          {risk ? (
            <View className="rounded-full bg-danger px-2.5 py-1">
              <Text className="text-xs font-t3-medium text-danger-foreground">{m(risk)}</Text>
            </View>
          ) : null}
          {item.reversible?.why ? (
            <Text className="w-full text-xs text-foreground-muted">{item.reversible.why}</Text>
          ) : null}
        </View>
      ) : null}

      {item.guard ? (
        <View
          className="rounded-2xl border border-border px-3.5 py-3"
          style={{ backgroundColor: palette.inset }}
        >
          <Text selectable className="font-mono text-sm">
            {item.guard.specifics}
          </Text>
        </View>
      ) : null}

      {item.body.trim() ? <DecisionBody markdown={item.body} /> : null}
      {item.assumes?.length ? (
        <Text className="text-xs text-foreground-muted">
          {gt`Assumes: ${{ list: item.assumes.join("; ") }}`}
        </Text>
      ) : null}
      {item.refs.length > 0 ? (
        <Text selectable className="font-mono text-xs text-foreground-muted">
          {item.refs.join("\n")}
        </Text>
      ) : null}

      {item.choices.map((choice) => (
        <View key={choice.key} accessibilityRole="radiogroup" className="gap-2">
          <Text className="text-sm font-t3-medium text-foreground-muted">{choice.label}</Text>
          {choice.options.map((option) => {
            const selected = draft.values[choice.key] === option.id;
            const recommended = option.id === choice.suggest;
            return (
              <Pressable
                key={option.id}
                accessibilityRole="radio"
                accessibilityLabel={
                  recommended ? gt`${{ option: option.label }}, recommended` : option.label
                }
                accessibilityHint={option.outcome || undefined}
                accessibilityState={{ checked: selected, disabled: locked }}
                disabled={locked}
                onPress={() => {
                  dismissKeyboard();
                  props.onChangeDraft((current) => ({
                    ...current,
                    values: { ...current.values, [choice.key]: option.id },
                  }));
                }}
                className={cn(
                  "min-h-13 flex-row items-start gap-3 rounded-2xl border border-border bg-subtle px-3.5 py-3 active:opacity-70",
                  locked && "opacity-60",
                )}
                style={
                  selected
                    ? { borderColor: palette.hero, backgroundColor: palette.heroFill }
                    : undefined
                }
              >
                <View
                  className="mt-0.5 size-5 items-center justify-center rounded-full border-2 border-icon-muted"
                  style={selected ? { borderColor: palette.hero } : undefined}
                >
                  {selected ? (
                    <View
                      className="size-2.5 rounded-full"
                      style={{ backgroundColor: palette.hero }}
                    />
                  ) : null}
                </View>
                <View className="min-w-0 flex-1 gap-0.5">
                  <Text textRole="body" className="font-t3-medium">
                    {option.label}
                  </Text>
                  {option.outcome ? (
                    <Text className="text-sm text-foreground-muted">{option.outcome}</Text>
                  ) : null}
                </View>
                {recommended ? (
                  <View
                    className="rounded-full border px-2 py-0.5"
                    style={{ borderColor: palette.hero }}
                  >
                    <Text className="text-xs font-t3-medium" style={{ color: palette.hero }}>
                      {gt`Recommended`}
                    </Text>
                  </View>
                ) : null}
              </Pressable>
            );
          })}
        </View>
      ))}

      {item.rows ? (
        <View className="gap-2">
          <Text className="text-sm font-t3-medium text-foreground-muted">{item.rows.label}</Text>
          {item.rows.items.map((row) => {
            const checked = draft.rows.includes(row.v);
            return (
              <Pressable
                key={row.v}
                accessibilityRole="checkbox"
                accessibilityState={{ checked, disabled: locked }}
                disabled={locked}
                onPress={() => {
                  dismissKeyboard();
                  props.onChangeDraft((current) => toggleDecisionRow(current, row.v));
                }}
                className={cn(
                  "min-h-11 flex-row items-center gap-3 rounded-2xl border border-border bg-subtle px-3.5 py-2.5 active:opacity-70",
                  locked && "opacity-60",
                )}
              >
                <View
                  className="size-5 items-center justify-center rounded-md border-2 border-icon-muted"
                  style={
                    checked
                      ? { borderColor: palette.hero, backgroundColor: palette.hero }
                      : undefined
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
                <Text textRole="body" className="min-w-0 flex-1">
                  {row.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {fallback ? (
        <Text className="text-xs text-foreground-muted">
          {gt`If it goes unanswered: ${{ option: fallback.label }}`}
        </Text>
      ) : null}

      <DecisionNoteField
        key={decisionDraftKey(item)}
        environmentId={props.environmentId}
        ownerKey={`decision-note:${props.environmentId}:${decisionDraftKey(item)}`}
        label={item.title}
        value={draft.note}
        readValue={props.readNote}
        disabled={locked}
        onChange={(note) => props.onChangeDraft((current) => ({ ...current, note }))}
      />

      <View className="gap-2 border-t border-border-subtle pt-3.5">
        <View className="flex-row items-center gap-2">
          <Button
            label={gt({ context: "verb, defers the item" })`Later`}
            loading={props.pending === "defer"}
            disabled={locked}
            onPress={props.onDefer}
          />
          <View className="min-w-0 flex-1">
            <Button
              fullWidth
              tone="primary"
              label={gt`Confirm & Sign Answer`}
              loading={props.pending === "answer"}
              disabled={locked || !canConfirmDecision(item, draft)}
              onPress={props.onConfirm}
            />
          </View>
        </View>
        {!props.canAnswer ? (
          <Text className="text-xs text-foreground-muted">
            <T>This connection cannot submit answers.</T>
          </Text>
        ) : null}
        {position.count > 1 ? (
          <View className="flex-row items-center justify-end">
            <Text className="mr-1 text-xs tabular-nums text-foreground-muted">
              {gt`${{ position: position.index + 1 }} of ${{ count: position.count }}`}
            </Text>
            {([-1, 1] as const).map((offset) => {
              const target = position.index + offset;
              const disabled = target < 0 || target >= position.count;
              return (
                <Pressable
                  key={offset}
                  accessibilityRole="button"
                  accessibilityLabel={offset < 0 ? gt`Previous item` : gt`Next item`}
                  accessibilityState={{ disabled }}
                  disabled={disabled}
                  onPress={() => props.onStep(offset)}
                  className={cn(
                    "size-11 items-center justify-center active:opacity-70",
                    disabled && "opacity-35",
                  )}
                >
                  <SymbolView
                    name={offset < 0 ? "chevron.left" : "chevron.right"}
                    size={14}
                    tintColorClassName="accent-foreground-muted"
                  />
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </View>
    </View>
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
