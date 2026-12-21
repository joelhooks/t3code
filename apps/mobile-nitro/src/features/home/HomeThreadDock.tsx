import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  formatHomeDockSummary,
  formatHomeTrayBadgeLabel,
  orderHomeThreadChildren,
  summarizeHomeDockStatus,
  type HomeThreadVisualConfig,
} from "@t3tools/client-runtime/cartridges";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveThreadListStatus,
  resolveThreadRequest,
} from "@t3tools/client-runtime/state/thread-status";
import { useState } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useIsSplitExpanded } from "../../navigation/splitView.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { resolveHomeDisplayLabel, useHomeSummary, useHomeThread } from "./homeThread.ts";

function childStatusColor(
  child: EnvironmentThreadShell,
  colors: { readonly warning: string; readonly working: string; readonly muted: string },
): string {
  if (resolveThreadRequest(child) !== null) return colors.warning;
  const status = resolveThreadListStatus(child);
  if (status === "working" || status === "preparing" || status === "waiting") {
    return colors.working;
  }
  return colors.muted;
}

export function HomeThreadDock(props: {
  readonly parent: EnvironmentThreadShell | null;
  readonly childThreads: readonly EnvironmentThreadShell[];
  readonly visualConfig: HomeThreadVisualConfig;
  readonly selectedThreadKey?: string | null | undefined;
  readonly sidebarPane?: boolean | undefined;
  readonly onOpenThread: (thread: EnvironmentThreadShell) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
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
  const trayLabel = formatHomeTrayBadgeLabel(statusSummary, m);
  const displayLabel = resolveHomeDisplayLabel(parent, props.visualConfig);
  const titleColor = props.sidebarPane ? theme.drawerForeground : theme.foreground;
  const mutedColor = props.sidebarPane ? theme.drawerForegroundMuted : theme.muted;
  const dotColors = {
    warning: theme.warning,
    working: theme.online,
    muted: mutedColor,
  };

  return (
    <View style={{ opacity: 1 }}>
      <View
        layout={{
          paddingLeft: props.sidebarPane ? 10 : 12,
          paddingRight: props.sidebarPane ? 10 : 12,
          paddingTop: 6,
          paddingBottom: 8,
          gap: 4,
        }}
        style={{ opacity: 1 }}
      >
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            paddingLeft: 14,
            paddingRight: 14,
            paddingTop: 14,
            paddingBottom: 14,
          }}
          style={{
            cornerRadius: 14,
            background: isSelected ? theme.threadSelected : theme.card,
            opacity: 1,
          }}
        >
          <Pressable
            onPress={() => props.onOpenThread(parent)}
            layout={{
              flex: 1,
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
            }}
          >
            <View
              layout={{
                width: 36,
                height: 36,
                alignItems: "center",
                justifyContent: "center",
              }}
              style={{ cornerRadius: 10, background: theme.screen }}
            >
              <Icon name="crown.fill" size={20} color={titleColor} />
            </View>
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
                {statusSummary.tone === "attention" ? (
                  <View
                    layout={{ width: 8, height: 8 }}
                    style={{ cornerRadius: 4, background: theme.warning }}
                  />
                ) : statusSummary.tone === "working" ? (
                  <View
                    layout={{ width: 8, height: 8 }}
                    style={{ cornerRadius: 4, background: theme.online }}
                  />
                ) : null}
              </View>
              <Text fontSize={12} lineHeight={16} color={mutedColor} numberOfLines={2}>
                {summaryLine}
              </Text>
            </View>
          </Pressable>

          {trayLabel !== null ? (
            <Pressable
              onPress={() => setExpanded((current) => !current)}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingLeft: 8,
                paddingRight: 8,
                paddingTop: 4,
                paddingBottom: 4,
              }}
              style={{
                cornerRadius: 999,
                background: theme.card,
              }}
            >
              <Text
                fontSize={11}
                fontWeight="medium"
                color={
                  statusSummary.pendingCount > 0
                    ? theme.warning
                    : statusSummary.runningCount > 0
                      ? theme.online
                      : mutedColor
                }
                numberOfLines={1}
                iosRenderer="core-text"
              >
                {trayLabel}
              </Text>
              <Icon
                name={expanded ? "chevron.down" : "chevron.right"}
                size={10}
                color={
                  statusSummary.pendingCount > 0
                    ? theme.warning
                    : statusSummary.runningCount > 0
                      ? theme.online
                      : mutedColor
                }
              />
            </Pressable>
          ) : null}
        </View>

        {expanded && orderedChildren.length > 0 ? (
          <ScrollView layout={{ maxHeight: 192 }} showsVerticalScrollIndicator={false}>
            <ScrollViewContent
              layout={{
                paddingLeft: 28,
                paddingRight: 4,
                paddingTop: 2,
                gap: 2,
              }}
            >
              {orderedChildren.map((child) => {
                const childKey = `${child.environmentId}:${child.id}`;
                const childSelected = props.selectedThreadKey === childKey;
                return (
                  <Pressable
                    key={childKey}
                    onPress={() => props.onOpenThread(child)}
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                      paddingLeft: 10,
                      paddingRight: 10,
                      paddingTop: 6,
                      paddingBottom: 6,
                    }}
                    style={{
                      cornerRadius: 8,
                      ...(childSelected ? { background: theme.threadSelected } : {}),
                    }}
                  >
                    <View
                      layout={{ width: 6, height: 6 }}
                      style={{
                        cornerRadius: 3,
                        background: childStatusColor(child, dotColors),
                      }}
                    />
                    <Text
                      fontSize={13}
                      color={titleColor}
                      numberOfLines={1}
                      iosRenderer="core-text"
                      layout={{ flex: 1 }}
                    >
                      {child.title}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollViewContent>
          </ScrollView>
        ) : null}
      </View>
      <View
        layout={{ height: 1 }}
        style={{ background: props.sidebarPane ? theme.drawerBorder : theme.borderSubtle }}
      />
    </View>
  );
}

export function HomeReturnBar(props: {
  readonly activeEnvironmentId: EnvironmentId;
  readonly activeThreadId: ThreadId;
  readonly onOpenThread: (thread: EnvironmentThreadShell) => void;
}) {
  const theme = useTheme();
  const splitExpanded = useIsSplitExpanded();
  const homePreference = useAtomValue(preferencesAtom, (preferences) => preferences.homeThreadId);
  const homeThread = useHomeThread(homePreference);

  const homeParent = homeThread.homeParent;
  if (splitExpanded || homeParent === null) return null;
  if (
    homeParent.environmentId === props.activeEnvironmentId &&
    homeParent.id === props.activeThreadId
  ) {
    return null;
  }

  const displayLabel = resolveHomeDisplayLabel(homeParent, homeThread.visualConfig);
  const statusSummary = summarizeHomeDockStatus(homeParent, homeThread.homeThreadShells);

  return (
    <View style={{ background: theme.screen }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: 6,
          paddingBottom: 6,
        }}
      >
        <Pressable
          onPress={() => props.onOpenThread(homeParent)}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingLeft: 10,
            paddingRight: 10,
            paddingTop: 5,
            paddingBottom: 5,
          }}
          style={{
            cornerRadius: 999,
            background: theme.card,
          }}
        >
          <Icon name="house.fill" size={14} color={theme.foreground} />
          <Text
            fontSize={13}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="core-text"
          >
            {displayLabel}
          </Text>
          {statusSummary.tone === "attention" ? (
            <View
              layout={{ width: 7, height: 7 }}
              style={{ cornerRadius: 3.5, background: theme.warning }}
            />
          ) : statusSummary.tone === "working" ? (
            <View
              layout={{ width: 7, height: 7 }}
              style={{ cornerRadius: 3.5, background: theme.online }}
            />
          ) : null}
        </Pressable>
      </View>
      <View layout={{ height: 1 }} style={{ background: theme.borderSubtle }} />
    </View>
  );
}
