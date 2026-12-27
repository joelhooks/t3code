import type { DecisionSideChatLink } from "@t3tools/client-runtime/cartridges";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { tap } from "../diagnostics/uiTapCounts";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useAccentPalette } from "../settings/appearance/useAccentPalette";
import { AnimatedDisclosure, AnimatedDisclosureChevron } from "./AnimatedDisclosure";
import { decisionDeskLabel } from "./decisionLabels";

export function DecisionSideChatBanner(props: {
  readonly link: DecisionSideChatLink;
  readonly onBackToInbox: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const palette = useAccentPalette();
  const { colors } = useControlTheme();
  const [expanded, setExpanded] = useState(false);

  const { item } = props.link;
  const desk = decisionDeskLabel(item);
  const isUrgent = item.urgency === "now" && item.status !== "deferred";
  const statusSummary = item.statusSummary?.trim() || "";
  const why = item.why.trim();
  const hasDetails =
    Boolean(why) ||
    Boolean(item.facts && item.facts.length > 0) ||
    item.choices.length > 0 ||
    Boolean(item.stakes?.trim());

  return (
    <View
      className="overflow-hidden rounded-[18px] border border-border bg-card"
      style={{
        shadowColor: "#000",
        shadowOpacity: 0.08,
        shadowRadius: 8,
        shadowOffset: { width: 0, height: 2 },
        elevation: 2,
      }}
    >
      <View className="flex-row items-center justify-between gap-2 px-3 pt-2 pb-1.5">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Back to decision`}
          onPress={() => {
            tap("top.back");
            props.onBackToInbox();
          }}
          hitSlop={8}
          className="min-h-[32px] shrink-0 flex-row items-center gap-1 rounded-full bg-subtle px-2.5 py-1 active:opacity-75"
        >
          <SymbolView name="chevron.left" size={11} tintColor={palette.hero} weight="semibold" />
          <Text
            textRole="caption"
            maxFontSizeMultiplier={1.15}
            className="font-t3-semibold"
            style={{ color: palette.hero }}
          >
            {gt({ context: "back button label to decision inbox" })`Inbox`}
          </Text>
        </Pressable>

        <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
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
            className="shrink-0 font-t3-semibold"
            style={{ color: isUrgent ? palette.urgent : colors["--color-foreground-muted"] }}
          >
            {isUrgent ? gt`Urgent` : gt`Waiting`}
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

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Close side chat`}
          onPress={props.onClose}
          hitSlop={8}
          className="min-h-[32px] shrink-0 flex-row items-center gap-1 rounded-full bg-subtle px-2.5 py-1 active:opacity-75"
        >
          <SymbolView name="xmark" size={10} tintColorClassName="accent-foreground-muted" />
          <Text
            textRole="caption"
            maxFontSizeMultiplier={1.15}
            className="font-t3-medium text-foreground-muted"
          >
            {gt`Close`}
          </Text>
        </Pressable>
      </View>

      <Pressable
        accessibilityRole={hasDetails ? "button" : undefined}
        accessibilityState={hasDetails ? { expanded } : undefined}
        disabled={!hasDetails}
        onPress={hasDetails ? () => setExpanded((current) => !current) : undefined}
        className="flex-row items-start justify-between gap-2 px-3 pb-2.5 pt-0.5 active:opacity-80"
      >
        <View className="min-w-0 flex-1 gap-0.5">
          <Text
            textRole="footnote"
            maxFontSizeMultiplier={1.15}
            numberOfLines={expanded ? undefined : 1}
            className="font-t3-semibold text-foreground"
          >
            {item.title}
          </Text>
          {statusSummary ? (
            <Text
              textRole="caption"
              maxFontSizeMultiplier={1.15}
              numberOfLines={expanded ? undefined : 1}
              className="text-foreground-muted"
            >
              {statusSummary}
            </Text>
          ) : null}
        </View>
        {hasDetails ? (
          <View className="pt-0.5">
            <AnimatedDisclosureChevron
              expanded={expanded}
              name="chevron.down"
              size={11}
              tintColorClassName="accent-chevron"
            />
          </View>
        ) : null}
      </Pressable>

      {hasDetails ? (
        <AnimatedDisclosure expanded={expanded}>
          <View
            className="gap-2 px-3 pb-3 pt-2"
            style={{
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: colors["--color-border-subtle"],
            }}
          >
            {why ? (
              <Text textRole="caption" className="text-foreground">
                {why}
              </Text>
            ) : null}
            {item.facts && item.facts.length > 0 ? (
              <View className="gap-1">
                {item.facts.slice(0, 5).map((fact) => (
                  <View
                    key={`${fact.k}:${fact.v}`}
                    className="flex-row items-baseline justify-between gap-2"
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
            {item.choices.length > 0 ? (
              <Text textRole="caption" className="text-foreground-muted">
                {item.choices
                  .flatMap((choice) =>
                    choice.options.map((option) =>
                      option.id === choice.suggest ? `${option.label} ★` : option.label,
                    ),
                  )
                  .join(" · ")}
              </Text>
            ) : null}
          </View>
        </AnimatedDisclosure>
      ) : null}
    </View>
  );
}
