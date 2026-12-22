import type { DecisionSideChatLink } from "@t3tools/client-runtime/cartridges";
import { useGT } from "gt-react-native";
import { Pressable, StyleSheet, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useAccentPalette } from "../settings/appearance/useAccentPalette";
import { decisionDeskLabel } from "./decisionLabels";

export function DecisionSideChatEmptyState(props: {
  readonly link: DecisionSideChatLink;
  readonly homeLabel: string;
  readonly disabled?: boolean;
  readonly onSendStarter: (prompt: string) => void;
}) {
  const gt = useGT();
  const palette = useAccentPalette();
  const { colors } = useControlTheme();
  const { item } = props.link;
  const desk = decisionDeskLabel(item);
  const isUrgent = item.urgency === "now" && item.status !== "deferred";
  const summary = item.statusSummary?.trim() || item.why.trim();
  const facts = item.facts?.slice(0, 3) ?? [];
  const disabled = props.disabled === true;

  const starters = [
    gt`Why is this needed?`,
    gt`What's the tradeoff?`,
    gt`Check the history on this`,
  ];

  return (
    <View className="w-full max-w-[460px] self-center gap-3.5 py-2">
      <View className="overflow-hidden rounded-[20px] border border-border-subtle bg-card px-4 py-3.5">
        <View className="flex-row items-center gap-1.5">
          <View
            className="size-1.5 shrink-0 rounded-full"
            style={{
              backgroundColor: isUrgent ? palette.urgent : colors["--color-foreground-muted"],
            }}
          />
          <Text
            textRole="caption"
            maxFontSizeMultiplier={1.15}
            numberOfLines={1}
            className="font-t3-semibold uppercase tracking-wide"
            style={{ color: isUrgent ? palette.urgent : colors["--color-foreground-muted"] }}
          >
            {isUrgent ? gt`Urgent decision` : gt`Waiting decision`}
          </Text>
          <Text
            textRole="caption"
            maxFontSizeMultiplier={1.15}
            numberOfLines={1}
            className="min-w-0 flex-1 text-foreground-muted"
          >
            {`· ${desk}`}
          </Text>
        </View>

        <Text
          textRole="body"
          maxFontSizeMultiplier={1.15}
          numberOfLines={3}
          className="mt-1.5 font-t3-semibold text-foreground"
        >
          {item.title}
        </Text>

        {summary ? (
          <Text
            textRole="footnote"
            maxFontSizeMultiplier={1.15}
            numberOfLines={3}
            className="mt-1 text-foreground-muted"
          >
            {summary}
          </Text>
        ) : null}

        {facts.length > 0 ? (
          <View
            className="mt-3 gap-1.5 pt-2.5"
            style={{
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: colors["--color-border-subtle"],
            }}
          >
            {facts.map((fact) => (
              <View
                key={`${fact.k}:${fact.v}`}
                className="flex-row items-baseline justify-between gap-3"
              >
                <Text textRole="caption" className="shrink-0 text-foreground-muted">
                  {fact.k}
                </Text>
                <Text
                  textRole="caption"
                  numberOfLines={2}
                  className="min-w-0 flex-1 text-right font-t3-medium text-foreground"
                >
                  {fact.v}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </View>

      <View className="gap-2">
        <Text
          textRole="caption"
          maxFontSizeMultiplier={1.15}
          className="px-1 text-foreground-muted"
        >
          {gt`Ask ${{ home: props.homeLabel }} anything about this decision, or tap a starter:`}
        </Text>
        <View className="flex-row flex-wrap gap-2">
          {starters.map((starter) => (
            <Pressable
              key={starter}
              accessibilityRole="button"
              accessibilityLabel={starter}
              disabled={disabled}
              onPress={() => props.onSendStarter(starter)}
              className="min-h-[40px] flex-row items-center gap-1.5 rounded-full border border-border bg-card px-3.5 py-2 active:opacity-75"
              style={disabled ? { opacity: 0.5 } : undefined}
            >
              <SymbolView name="arrow.up.right" size={12} tintColor={palette.hero} />
              <Text
                textRole="footnote"
                maxFontSizeMultiplier={1.15}
                className="font-t3-medium text-foreground"
              >
                {starter}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>
    </View>
  );
}
