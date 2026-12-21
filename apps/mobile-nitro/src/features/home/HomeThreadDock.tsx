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
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { resolveHomeDisplayLabel, useHomeSummary } from "./homeThread.ts";

const AMBER_HALO = "rgba(245, 158, 11, 0.22)";
const EMERALD_CARD_BORDER = "rgba(16, 185, 129, 0.55)";
const EMERALD_BADGE_BORDER = "rgba(16, 185, 129, 0.35)";
const CATPPUCCIN_DARK_CARD_BORDER = "rgba(245, 194, 231, 0.38)";
const CATPPUCCIN_DARK_ACTIVE_BORDER = "rgba(245, 194, 231, 0.68)";
const CATPPUCCIN_LIGHT_CARD_BORDER = "rgba(234, 118, 203, 0.38)";
const CATPPUCCIN_LIGHT_ACTIVE_BORDER = "rgba(234, 118, 203, 0.68)";

export function HomeThreadDock(props: {
  readonly parent: EnvironmentThreadShell | null;
  readonly childThreads: readonly EnvironmentThreadShell[];
  readonly visualConfig: HomeThreadVisualConfig;
  readonly selectedThreadKey?: string | null | undefined;
  readonly sidebarPane?: boolean | undefined;
  readonly compact?: boolean | undefined;
  readonly nowMs: number;
  readonly onOpenThread: (thread: EnvironmentThreadShell) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const isDark = theme.appearance === "dark";
  const activeThemeId = useAtomValue(preferencesAtom, (preferences) =>
    isDark ? preferences.darkThemeId : preferences.lightThemeId,
  );
  const isCatppuccin = activeThemeId === "catppuccin";
  const [expanded, setExpanded] = useState(false);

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
  const trayLabel = formatHomeTrayBadgeLabel(statusSummary, m);
  const displayLabel = resolveHomeDisplayLabel(parent, props.visualConfig);
  const titleColor = props.sidebarPane ? theme.drawerForeground : theme.foreground;
  const mutedColor = props.sidebarPane ? theme.drawerForegroundMuted : theme.muted;
  const borderColor = props.sidebarPane ? theme.drawerBorder : theme.borderSubtle;
  const hasFreshServerSummary = serverSummary != null && !serverSummary.stale;
  const showLiveDot =
    statusSummary.parentNeedsAttention || statusSummary.tone === "working" || hasFreshServerSummary;
  const liveDotColor = statusSummary.parentNeedsAttention
    ? isCatppuccin
      ? isDark
        ? "#fab387"
        : "#fe640b"
      : theme.warning
    : isCatppuccin
      ? isDark
        ? "#a6e3a1"
        : "#40a02b"
      : theme.online;
  const cardBorderColor = isCatppuccin
    ? isSelected
      ? isDark
        ? CATPPUCCIN_DARK_ACTIVE_BORDER
        : CATPPUCCIN_LIGHT_ACTIVE_BORDER
      : isDark
        ? CATPPUCCIN_DARK_CARD_BORDER
        : CATPPUCCIN_LIGHT_CARD_BORDER
    : isSelected
      ? EMERALD_CARD_BORDER
      : borderColor;
  const badgeBackground = isCatppuccin ? (isDark ? "#2d1f30" : "#f9e2f3") : theme.screen;
  const badgeIconColor = isCatppuccin ? (isDark ? "#f5c2e7" : "#ea76cb") : titleColor;
  const badgeBorderColor = isCatppuccin
    ? isDark
      ? CATPPUCCIN_DARK_CARD_BORDER
      : CATPPUCCIN_LIGHT_CARD_BORDER
    : isSelected
      ? EMERALD_BADGE_BORDER
      : borderColor;
  const warningTextColor = isCatppuccin ? (isDark ? "#fab387" : "#fe640b") : theme.warning;
  const doneCheckColor = isCatppuccin ? (isDark ? "#a6e3a1" : "#40a02b") : theme.online;
  const isCompact = Boolean(props.compact) && !expanded;
  const nowMs = props.nowMs;

  return (
    <View style={{ opacity: 1 }}>
      <View
        layout={{
          paddingLeft: props.sidebarPane ? 10 : 16,
          paddingRight: props.sidebarPane ? 10 : 16,
          paddingTop: isCompact ? 2 : 6,
          paddingBottom: 10,
        }}
        style={{ opacity: 1 }}
      >
        <View
          layout={{
            paddingLeft: isCompact ? 12 : 14,
            paddingRight: isCompact ? 12 : 14,
            paddingTop: isCompact ? 8 : 14,
            paddingBottom: isCompact ? 8 : 14,
            borderWidth: 1,
          }}
          style={{
            cornerRadius: isCompact ? 12 : 14,
            background: theme.card,
            borderColor: cardBorderColor,
            opacity: 1,
          }}
        >
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 10,
            }}
          >
            <Pressable
              onPress={() => props.onOpenThread(parent)}
              layout={{
                flex: 1,
                flexDirection: "row",
                alignItems: "center",
                gap: isCompact ? 8 : 12,
              }}
            >
              <View
                layout={{
                  width: isCompact ? 24 : 36,
                  height: isCompact ? 24 : 36,
                  alignItems: "center",
                  justifyContent: "center",
                  borderWidth: 1,
                }}
                style={{
                  cornerRadius: isCompact ? 7 : 10,
                  background: badgeBackground,
                  borderColor: badgeBorderColor,
                }}
              >
                <Icon name="crown.fill" size={isCompact ? 14 : 20} color={badgeIconColor} />
              </View>
              {isCompact ? (
                <View layout={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Text
                    fontSize={14}
                    fontWeight="semibold"
                    color={titleColor}
                    numberOfLines={1}
                    iosRenderer="core-text"
                  >
                    {displayLabel}
                  </Text>
                  {showLiveDot ? (
                    <View
                      layout={{ width: 7, height: 7 }}
                      style={{ cornerRadius: 3.5, background: liveDotColor }}
                    />
                  ) : null}
                  <Text
                    fontSize={13}
                    color={summarySegments.accentPrefix ? warningTextColor : mutedColor}
                    numberOfLines={1}
                    layout={{ flex: 1 }}
                  >
                    {`· ${compactSummary}`}
                  </Text>
                </View>
              ) : (
                <View layout={{ flex: 1, gap: 2 }}>
                  <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <Text
                      fontSize={16}
                      fontWeight="semibold"
                      color={titleColor}
                      numberOfLines={1}
                      iosRenderer="core-text"
                    >
                      {displayLabel}
                    </Text>
                    {showLiveDot ? (
                      <View
                        layout={{ width: 8, height: 8 }}
                        style={{ cornerRadius: 4, background: liveDotColor }}
                      />
                    ) : null}
                  </View>
                  {summarySegments.accentPrefix ? (
                    <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center" }}>
                      <Text
                        fontSize={13}
                        lineHeight={18}
                        fontWeight="medium"
                        color={warningTextColor}
                        numberOfLines={1}
                      >
                        {summarySegments.accentPrefix}
                      </Text>
                      {summarySegments.rest ? (
                        <Text
                          fontSize={13}
                          lineHeight={18}
                          color={mutedColor}
                          numberOfLines={2}
                          layout={{ flex: 1 }}
                        >
                          {summarySegments.rest}
                        </Text>
                      ) : null}
                    </View>
                  ) : (
                    <Text fontSize={13} lineHeight={18} color={mutedColor} numberOfLines={2}>
                      {summarySegments.rest}
                    </Text>
                  )}
                </View>
              )}
            </Pressable>

            {trayLabel !== null ? (
              <Pressable
                onPress={() => setExpanded((current) => !current)}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  paddingLeft: isCompact ? 8 : 10,
                  paddingRight: isCompact ? 8 : 10,
                  paddingTop: isCompact ? 4 : 6,
                  paddingBottom: isCompact ? 4 : 6,
                  borderWidth: 1,
                }}
                style={{
                  cornerRadius: isCompact ? 8 : 9,
                  background: expanded && isCatppuccin ? badgeBackground : theme.screen,
                  borderColor: isCatppuccin ? badgeBorderColor : borderColor,
                }}
              >
                <Text
                  fontSize={isCompact ? 12 : 13}
                  fontWeight="medium"
                  color={statusSummary.pendingCount > 0 ? warningTextColor : titleColor}
                  numberOfLines={1}
                  iosRenderer="core-text"
                >
                  {trayLabel}
                </Text>
                <Icon
                  name={expanded ? "chevron.down" : "chevron.right"}
                  size={10}
                  color={statusSummary.pendingCount > 0 ? warningTextColor : mutedColor}
                />
              </Pressable>
            ) : null}
          </View>

          {expanded && orderedChildren.length > 0 ? (
            <View layout={{ marginTop: 12 }}>
              <View layout={{ height: 1, marginBottom: 8 }} style={{ background: borderColor }} />
              <ScrollView layout={{ maxHeight: 196 }} showsVerticalScrollIndicator={false}>
                <ScrollViewContent layout={{ gap: 4 }}>
                  {orderedChildren.map((child) => {
                    const childKey = `${child.environmentId}:${child.id}`;
                    const childSelected = props.selectedThreadKey === childKey;
                    const childStatus = formatHomeChildTrayStatus(child, nowMs, m);
                    return (
                      <Pressable
                        key={childKey}
                        onPress={() => props.onOpenThread(child)}
                        layout={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 10,
                          paddingLeft: 8,
                          paddingRight: 8,
                          paddingTop: 6,
                          paddingBottom: 6,
                        }}
                        style={{
                          cornerRadius: 8,
                          ...(childSelected ? { background: theme.threadSelected } : {}),
                        }}
                      >
                        {childStatus.state === "done" ? (
                          <Icon name="checkmark.circle.fill" size={15} color={doneCheckColor} />
                        ) : (
                          <View
                            layout={{
                              width: 15,
                              height: 15,
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                            style={{ cornerRadius: 7.5, background: AMBER_HALO }}
                          >
                            <View
                              layout={{ width: 7, height: 7 }}
                              style={{ cornerRadius: 3.5, background: warningTextColor }}
                            />
                          </View>
                        )}
                        <Text
                          fontSize={13}
                          color={titleColor}
                          numberOfLines={1}
                          iosRenderer="core-text"
                          layout={{ flex: 1 }}
                        >
                          {child.title}
                        </Text>
                        <Text
                          fontSize={12}
                          color={mutedColor}
                          numberOfLines={1}
                          iosRenderer="core-text"
                        >
                          {childStatus.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollViewContent>
              </ScrollView>
            </View>
          ) : null}
        </View>
      </View>
    </View>
  );
}
