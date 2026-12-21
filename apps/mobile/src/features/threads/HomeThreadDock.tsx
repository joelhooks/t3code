import {
  formatHomeChildTrayStatus,
  formatHomeDockCompactSummary,
  formatHomeDockSummary,
  formatHomeTrayBadgeLabel,
  orderHomeThreadChildren,
  splitHomeDockSummaryAccent,
  summarizeHomeDockStatus,
  type HomeThreadVisualConfig,
} from "@t3tools/client-runtime/cartridges";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { useResolveClassNames } from "uniwind";

import { SymbolView } from "../../components/ui/AppSymbol";
import { useNowMinuteMs } from "../../lib/clock";
import { resolveHomeDisplayLabel, useHomeSummary } from "./homeThread";

const AMBER_ACCENT = "#f59e0b";
const AMBER_HALO = "rgba(245, 158, 11, 0.22)";
const EMERALD_ACCENT = "#10b981";
const EMERALD_CARD_BORDER = "rgba(16, 185, 129, 0.55)";
const EMERALD_BADGE_BORDER = "rgba(16, 185, 129, 0.35)";

function resolvedColor(style: ReturnType<typeof useResolveClassNames>): string {
  return String((StyleSheet.flatten(style) as Record<string, unknown>).color ?? "#000000");
}

export function HomeThreadIcon(props: {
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
  readonly onOpenThread: (thread: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const foregroundColor = resolvedColor(useResolveClassNames("text-foreground"));
  const mutedForegroundColor = resolvedColor(useResolveClassNames("text-foreground-muted"));
  const [expanded, setExpanded] = useState(false);
  const nowMs = useNowMinuteMs(expanded);

  const serverSummary = useHomeSummary(props.parent?.environmentId ?? null);

  if (props.parent === null) return null;

  const parent = props.parent;
  const parentKey = `${parent.environmentId}:${parent.id}`;
  const isSelected = props.selectedThreadKey === parentKey;
  const orderedChildren = orderHomeThreadChildren(props.childThreads);
  const statusSummary = summarizeHomeDockStatus(parent, orderedChildren);
  const summaryLine = formatHomeDockSummary(
    {
      serverSummary,
      parent,
      children: orderedChildren,
    },
    m,
  );
  const summarySegments = splitHomeDockSummaryAccent(summaryLine);
  const compactSummary = formatHomeDockCompactSummary(summaryLine);
  const compactSummaryHasAccent = summarySegments.accentPrefix !== null;
  const trayLabel = formatHomeTrayBadgeLabel(statusSummary, m);
  const displayLabel = resolveHomeDisplayLabel(parent, props.visualConfig);
  const hasFreshServerSummary = serverSummary != null && !serverSummary.stale;
  const showLiveDot =
    statusSummary.parentNeedsAttention || statusSummary.tone === "working" || hasFreshServerSummary;
  const liveDotColor = statusSummary.parentNeedsAttention ? AMBER_ACCENT : EMERALD_ACCENT;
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
          ...(isSelected ? { borderColor: EMERALD_CARD_BORDER } : {}),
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
              style={isSelected ? { borderColor: EMERALD_BADGE_BORDER } : undefined}
            >
              <HomeThreadIcon
                config={props.visualConfig}
                size={isCompact ? 14 : 20}
                color={foregroundColor}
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
                {showLiveDot ? (
                  <View
                    testID={
                      statusSummary.parentNeedsAttention
                        ? "home-dock-status-attention"
                        : "home-dock-status-working"
                    }
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: 3.5,
                      backgroundColor: liveDotColor,
                    }}
                  />
                ) : null}
                <Text
                  testID="home-thread-dock-summary"
                  numberOfLines={1}
                  className="min-w-0 flex-1 text-[13px] leading-5 text-foreground-muted"
                >
                  {"· "}
                  <Text
                    style={
                      compactSummaryHasAccent
                        ? { color: AMBER_ACCENT, fontWeight: "500" }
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
                  {showLiveDot ? (
                    <View
                      testID={
                        statusSummary.parentNeedsAttention
                          ? "home-dock-status-attention"
                          : "home-dock-status-working"
                      }
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 4,
                        backgroundColor: liveDotColor,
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
                      <Text style={{ color: AMBER_ACCENT, fontWeight: "500" }}>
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
            >
              <Text
                className={isCompact ? "text-[12px] font-medium" : "text-[13px] font-medium"}
                style={{
                  color: statusSummary.pendingCount > 0 ? AMBER_ACCENT : foregroundColor,
                }}
              >
                {trayLabel}
              </Text>
              <SymbolView
                name={expanded ? "chevron.down" : "chevron.right"}
                size={11}
                tintColor={statusSummary.pendingCount > 0 ? AMBER_ACCENT : mutedForegroundColor}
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
                    <SymbolView name="checkmark.circle.fill" size={15} tintColor={EMERALD_ACCENT} />
                  ) : (
                    <View
                      style={{
                        width: 15,
                        height: 15,
                        borderRadius: 7.5,
                        backgroundColor: AMBER_HALO,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <View
                        style={{
                          width: 7,
                          height: 7,
                          borderRadius: 3.5,
                          backgroundColor: AMBER_ACCENT,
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
