import {
  formatHomeChildTrayStatus,
  formatHomeDockCompactSummary,
  formatHomeDockSummary,
  formatHomeTrayBadgeLabel,
  orderHomeThreadChildren,
  resolveHomeDisplayLabel,
  resolveHomeDockIndicator,
  splitHomeDockSummaryAccent,
  summarizeHomeDockStatus,
  type HomeThreadVisualConfig,
} from "@t3tools/client-runtime/cartridges";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useIsFocused } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { useResolveClassNames } from "uniwind";

import { SymbolView } from "../../components/ui/AppSymbol";
import { usePaneRole } from "../../components/ui/Pane";
import { useNowMinuteMs } from "../../lib/clock";
import { useDecisionInbox } from "../decision-inbox/decisionInboxStore";
import { TAB_COLORS } from "../layout/workspace/tab-colors";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useAccentPalette } from "../settings/appearance/useAccentPalette";
import { useHomeSummary } from "./useHomeSummary";

function resolvedColor(style: ReturnType<typeof useResolveClassNames>): string {
  return String((StyleSheet.flatten(style) as Record<string, unknown>).color ?? "#000000");
}

function HomeThreadIcon(props: {
  readonly config: HomeThreadVisualConfig;
  readonly size?: number;
  readonly color: string;
}) {
  const size = props.size ?? 18;
  if (props.config.iconSvgPath) {
    return (
      <Svg width={size} height={size} viewBox={props.config.iconViewBox ?? "0 0 24 24"}>
        <Path
          d={props.config.iconSvgPath}
          fill={props.color}
          {...(props.config.iconFillRule ? { fillRule: props.config.iconFillRule } : {})}
        />
      </Svg>
    );
  }
  return <SymbolView name="house.fill" size={size} tintColor={props.color} />;
}

export function HomeThreadDock(props: {
  readonly parent: EnvironmentThreadShell | null;
  readonly childThreads: readonly EnvironmentThreadShell[];
  readonly visualConfig: HomeThreadVisualConfig;
  readonly selectedThreadKey?: string | null | undefined;
  readonly topInset?: number | undefined;
  readonly surface?: "screen" | "sidebar" | undefined;
  readonly compact?: boolean | undefined;
  /** Whether the list it tops is on screen. */
  readonly visible: boolean;
  readonly onOpenThread: (thread: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { homeDock: palette } = useAccentPalette();
  const { themeAppearance } = useAppearancePreferences();
  const foregroundColor = resolvedColor(useResolveClassNames("text-foreground"));
  const mutedForegroundColor = resolvedColor(useResolveClassNames("text-foreground-muted"));
  const [expanded, setExpanded] = useState(false);
  const nowMs = useNowMinuteMs(expanded);

  const environmentId = props.parent?.environmentId ?? null;
  const serverSummary = useHomeSummary(environmentId, props.visible);
  const focused = useIsFocused();
  const inbox = useDecisionInbox(environmentId, usePaneRole() === "sidebar" || focused);

  if (props.parent === null) return null;

  const parent = props.parent;
  const parentKey = `${parent.environmentId}:${parent.id}`;
  const isSelected = props.selectedThreadKey === parentKey;
  const orderedChildren = orderHomeThreadChildren(props.childThreads);
  const statusSummary = summarizeHomeDockStatus(parent, orderedChildren);
  const summaryLine = formatHomeDockSummary(
    {
      serverSummary,
      decisionInbox: inbox.value,
      parent,
      children: orderedChildren,
    },
    m,
  );
  const summarySegments = splitHomeDockSummaryAccent(summaryLine, m);
  const compactSummary = formatHomeDockCompactSummary(summaryLine);
  const compactSummaryHasAccent = summarySegments.accentPrefix !== null;
  const trayLabel = formatHomeTrayBadgeLabel(statusSummary, m);
  const displayLabel = resolveHomeDisplayLabel(parent, props.visualConfig);
  const indicator = resolveHomeDockIndicator(statusSummary, { selected: isSelected });
  const showStatusDot = indicator !== "idle";
  const statusDotColor =
    indicator === "attention"
      ? palette.warning
      : indicator === "unread"
        ? palette.unreadDot
        : mutedForegroundColor;
  const statusDotOpacity = indicator === "working" ? 0.45 : 1;
  const statusDotTestId =
    indicator === "attention"
      ? "home-dock-status-attention"
      : indicator === "unread"
        ? "home-dock-status-unread"
        : "home-dock-status-working";
  const cardBorderColor = isSelected
    ? palette.activeCardBorder
    : indicator === "attention"
      ? palette.attentionCardBorder
      : indicator === "unread"
        ? palette.unreadCardBorder
        : undefined;
  const badgeBorderColor = isSelected
    ? palette.activeBadgeBorder
    : indicator === "unread"
      ? palette.unreadBadgeBorder
      : palette.badgeBorder;
  const badgeIconColor = isSelected
    ? TAB_COLORS[themeAppearance].crown
    : (palette.badgeIcon ?? foregroundColor);
  const isCompact = Boolean(props.compact) && !expanded;

  return (
    <View
      testID="home-thread-dock"
      className={props.surface === "sidebar" ? "px-2.5 pb-2.5" : "px-4 pb-2.5"}
      style={{
        paddingTop: props.topInset ? props.topInset + 6 : isCompact ? 2 : 4,
        opacity: 1,
      }}
    >
      <View
        className={
          isCompact
            ? "rounded-[12px] border border-border-subtle bg-surface-elevated px-3 py-2"
            : "rounded-[14px] border border-border-subtle bg-surface-elevated px-3.5 py-3.5"
        }
        style={{
          opacity: 1,
          ...(cardBorderColor ? { borderColor: cardBorderColor } : {}),
        }}
      >
        <View className="flex-row items-center gap-2.5" style={{ opacity: 1 }}>
          <Pressable
            testID="home-thread-dock-row"
            accessibilityRole="button"
            accessibilityLabel={displayLabel}
            onPress={() => props.onOpenThread(parent)}
            className={
              isCompact
                ? "min-w-0 flex-1 flex-row items-center gap-2"
                : "min-w-0 flex-1 flex-row items-center gap-3"
            }
            style={{ opacity: 1 }}
          >
            <View
              className={
                isCompact
                  ? "h-6 w-6 shrink-0 items-center justify-center rounded-[7px] border border-border-subtle bg-surface"
                  : "h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-border-subtle bg-surface"
              }
              style={{
                ...(palette.badgeBackground ? { backgroundColor: palette.badgeBackground } : {}),
                ...(badgeBorderColor ? { borderColor: badgeBorderColor } : {}),
              }}
            >
              <HomeThreadIcon
                config={props.visualConfig}
                size={isCompact ? 14 : 20}
                color={badgeIconColor}
              />
            </View>
            {isCompact ? (
              <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
                <Text
                  numberOfLines={1}
                  className="shrink-0 text-[14px] font-semibold leading-5 text-foreground"
                  style={{ opacity: 1 }}
                >
                  {displayLabel}
                </Text>
                {showStatusDot ? (
                  <View
                    testID={statusDotTestId}
                    style={{
                      width: indicator === "working" ? 6 : 7,
                      height: indicator === "working" ? 6 : 7,
                      borderRadius: indicator === "working" ? 3 : 3.5,
                      backgroundColor: statusDotColor,
                      opacity: statusDotOpacity,
                    }}
                  />
                ) : null}
                <Text
                  testID="home-thread-dock-summary"
                  numberOfLines={1}
                  className="min-w-0 shrink text-[13px] leading-5 text-foreground-muted"
                >
                  {"· "}
                  <Text
                    style={
                      compactSummaryHasAccent
                        ? { color: palette.warning, fontWeight: "500" }
                        : undefined
                    }
                  >
                    {compactSummary}
                  </Text>
                </Text>
              </View>
            ) : (
              <View className="min-w-0 flex-1 gap-0.5">
                <View className="flex-row items-center gap-1.5">
                  <Text
                    numberOfLines={1}
                    className="shrink text-[16px] font-semibold leading-5 text-foreground"
                    style={{ opacity: 1 }}
                  >
                    {displayLabel}
                  </Text>
                  {showStatusDot ? (
                    <View
                      testID={statusDotTestId}
                      style={{
                        width: indicator === "working" ? 6 : 8,
                        height: indicator === "working" ? 6 : 8,
                        borderRadius: indicator === "working" ? 3 : 4,
                        backgroundColor: statusDotColor,
                        opacity: statusDotOpacity,
                      }}
                    />
                  ) : null}
                </View>
                <Text
                  testID="home-thread-dock-summary"
                  numberOfLines={2}
                  className="text-[13px] leading-[18px] text-foreground-muted"
                >
                  {summarySegments.accentPrefix ? (
                    <>
                      <Text style={{ color: palette.warning, fontWeight: "500" }}>
                        {summarySegments.accentPrefix}
                      </Text>
                      {summarySegments.rest}
                    </>
                  ) : (
                    summarySegments.rest
                  )}
                </Text>
              </View>
            )}
          </Pressable>

          {trayLabel !== null ? (
            <Pressable
              testID="home-thread-dock-tray-toggle"
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              accessibilityLabel={expanded ? gt`Collapse Home agents` : gt`Expand Home agents`}
              hitSlop={8}
              onPress={() => setExpanded((current) => !current)}
              className={
                isCompact
                  ? "flex-row items-center gap-1 rounded-[8px] border border-border-subtle bg-surface px-2 py-1"
                  : "flex-row items-center gap-1 rounded-[9px] border border-border-subtle bg-surface px-2.5 py-1.5"
              }
              style={{
                ...(expanded && palette.pillExpandedBorder
                  ? { borderColor: palette.pillExpandedBorder }
                  : {}),
                ...(expanded && palette.pillExpandedBackground
                  ? { backgroundColor: palette.pillExpandedBackground }
                  : {}),
              }}
            >
              <Text
                className={isCompact ? "text-[12px] font-medium" : "text-[13px] font-medium"}
                style={{
                  color: statusSummary.pendingCount > 0 ? palette.warning : foregroundColor,
                }}
              >
                {trayLabel}
              </Text>
              <SymbolView
                name={expanded ? "chevron.down" : "chevron.right"}
                size={11}
                tintColor={statusSummary.pendingCount > 0 ? palette.warning : mutedForegroundColor}
              />
            </Pressable>
          ) : null}
        </View>

        {expanded && orderedChildren.length > 0 ? (
          <ScrollView
            testID="home-thread-dock-tray"
            nestedScrollEnabled
            showsVerticalScrollIndicator={false}
            className="mt-3 border-t border-border-subtle"
            style={{ maxHeight: 196 }}
            contentContainerStyle={{ paddingTop: 10, gap: 4 }}
          >
            {orderedChildren.map((child) => {
              const childKey = `${child.environmentId}:${child.id}`;
              const childSelected = props.selectedThreadKey === childKey;
              const childStatus = formatHomeChildTrayStatus(child, nowMs, m);
              return (
                <Pressable
                  key={childKey}
                  testID={`home-thread-child:${childKey}`}
                  accessibilityRole="button"
                  accessibilityLabel={child.title}
                  onPress={() => props.onOpenThread(child)}
                  className={
                    childSelected
                      ? "flex-row items-center gap-2.5 rounded-lg bg-surface px-2 py-1.5"
                      : "flex-row items-center gap-2.5 rounded-lg px-2 py-1.5"
                  }
                >
                  {childStatus.state === "done" ? (
                    <SymbolView name="checkmark.circle.fill" size={15} tintColor={palette.live} />
                  ) : (
                    <View
                      style={{
                        width: 15,
                        height: 15,
                        borderRadius: 7.5,
                        backgroundColor: palette.warningHalo,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <View
                        style={{
                          width: 7,
                          height: 7,
                          borderRadius: 3.5,
                          backgroundColor: palette.warning,
                        }}
                      />
                    </View>
                  )}
                  <Text
                    numberOfLines={1}
                    className="min-w-0 flex-1 text-[13.5px] leading-5 text-foreground"
                  >
                    {child.title}
                  </Text>
                  <Text
                    numberOfLines={1}
                    className="shrink-0 text-[12.5px] leading-5 text-foreground-muted"
                  >
                    {childStatus.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}
      </View>
    </View>
  );
}
