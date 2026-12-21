import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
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
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { useResolveClassNames } from "uniwind";

import { SymbolView } from "../../components/ui/AppSymbol";
import { useBarInset } from "../../components/ui/useBarInset";
import { useWorkspacePaneState } from "../layout/adaptive-workspace-context";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { resolveHomeDisplayLabel, useHomeSummary } from "./homeThread";
import { useThreadListShelfPreferences } from "./use-thread-list-shelf-preferences";

const AMBER_ACCENT = "#f59e0b";
const EMERALD_ACCENT = "#10b981";
const IDLE_CHILD_DOT = "#71717a";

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

function childDotColor(child: EnvironmentThreadShell): string {
  if (resolveThreadRequest(child) !== null) return AMBER_ACCENT;
  const status = resolveThreadListStatus(child);
  if (status === "working" || status === "preparing" || status === "waiting") {
    return EMERALD_ACCENT;
  }
  return IDLE_CHILD_DOT;
}

export function HomeThreadDock(props: {
  readonly parent: EnvironmentThreadShell | null;
  readonly childThreads: readonly EnvironmentThreadShell[];
  readonly visualConfig: HomeThreadVisualConfig;
  readonly selectedThreadKey?: string | null | undefined;
  readonly topInset?: number | undefined;
  readonly surface?: "screen" | "sidebar" | undefined;
  readonly onOpenThread: (thread: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const foregroundColor = resolvedColor(useResolveClassNames("text-foreground"));
  const mutedForegroundColor = resolvedColor(useResolveClassNames("text-foreground-muted"));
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

  return (
    <View
      testID="home-thread-dock"
      className={props.surface === "sidebar" ? "px-2.5 pb-2.5" : "px-4 pb-2.5"}
      style={{
        paddingTop: props.topInset ? props.topInset + 6 : 4,
        opacity: 1,
      }}
    >
      <View
        className={
          isSelected
            ? "rounded-[14px] border border-border bg-surface-elevated px-3.5 py-3.5"
            : "rounded-[14px] border border-border-subtle bg-surface-elevated px-3.5 py-3.5"
        }
        style={{ opacity: 1 }}
      >
        <View className="flex-row items-center gap-2.5" style={{ opacity: 1 }}>
          <Pressable
            testID="home-thread-dock-row"
            accessibilityRole="button"
            accessibilityLabel={displayLabel}
            onPress={() => props.onOpenThread(parent)}
            className="min-w-0 flex-1 flex-row items-center gap-3"
            style={{ opacity: 1 }}
          >
            <View className="h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-border-subtle bg-surface">
              <HomeThreadIcon config={props.visualConfig} size={22} color={foregroundColor} />
            </View>
            <View className="min-w-0 flex-1 gap-0.5">
              <View className="flex-row items-center gap-1.5">
                <Text
                  numberOfLines={1}
                  className="shrink text-[16px] font-semibold leading-5 text-foreground"
                  style={{ opacity: 1 }}
                >
                  {displayLabel}
                </Text>
                {statusSummary.tone === "attention" ? (
                  <View
                    testID="home-dock-status-attention"
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 4,
                      backgroundColor: AMBER_ACCENT,
                    }}
                  />
                ) : statusSummary.tone === "working" ? (
                  <View
                    testID="home-dock-status-working"
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 4,
                      backgroundColor: EMERALD_ACCENT,
                    }}
                  />
                ) : null}
              </View>
              <Text
                testID="home-thread-dock-summary"
                numberOfLines={2}
                className="text-[13px] leading-[18px] text-foreground-muted"
              >
                {summaryLine}
              </Text>
            </View>
          </Pressable>

          {trayLabel !== null ? (
            <Pressable
              testID="home-thread-dock-tray-toggle"
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              accessibilityLabel={expanded ? gt`Collapse Home agents` : gt`Expand Home agents`}
              hitSlop={8}
              onPress={() => setExpanded((current) => !current)}
              className="flex-row items-center gap-1 rounded-full border border-border-subtle bg-surface px-2.5 py-1.5"
            >
              <Text
                className="text-[12px] font-medium"
                style={{
                  color:
                    statusSummary.pendingCount > 0
                      ? AMBER_ACCENT
                      : statusSummary.runningCount > 0
                        ? EMERALD_ACCENT
                        : mutedForegroundColor,
                }}
              >
                {trayLabel}
              </Text>
              <SymbolView
                name={expanded ? "chevron.down" : "chevron.right"}
                size={11}
                tintColor={
                  statusSummary.pendingCount > 0
                    ? AMBER_ACCENT
                    : statusSummary.runningCount > 0
                      ? EMERALD_ACCENT
                      : mutedForegroundColor
                }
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
            style={{ maxHeight: 192 }}
            contentContainerStyle={{ paddingTop: 8, gap: 2 }}
          >
            {orderedChildren.map((child) => {
              const childKey = `${child.environmentId}:${child.id}`;
              const childSelected = props.selectedThreadKey === childKey;
              return (
                <Pressable
                  key={childKey}
                  testID={`home-thread-child:${childKey}`}
                  accessibilityRole="button"
                  accessibilityLabel={child.title}
                  onPress={() => props.onOpenThread(child)}
                  className={
                    childSelected
                      ? "flex-row items-center gap-2 rounded-lg bg-surface px-2.5 py-1.5"
                      : "flex-row items-center gap-2 rounded-lg px-2.5 py-1.5"
                  }
                >
                  <View
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: 3,
                      backgroundColor: childDotColor(child),
                    }}
                  />
                  <Text numberOfLines={1} className="min-w-0 flex-1 text-[13px] text-foreground">
                    {child.title}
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

export function HomeReturnBanner(props: {
  readonly activeEnvironmentId: EnvironmentId;
  readonly activeThreadId: ThreadId;
  readonly onDismissPresentation?: (() => void) | undefined;
  readonly isInspector?: boolean | undefined;
}) {
  const gt = useGT();
  const foregroundColor = resolvedColor(useResolveClassNames("text-foreground"));
  const barInset = useBarInset();
  const { panes } = useWorkspacePaneState();
  const selectDetail = useSelectWorkspaceDetail();
  const { homeThread } = useThreadListShelfPreferences();

  const homeParent = homeThread.homeParent;
  if (panes.primarySidebarVisible || homeParent === null) return null;
  if (
    homeParent.environmentId === props.activeEnvironmentId &&
    homeParent.id === props.activeThreadId
  ) {
    return null;
  }

  const displayLabel = resolveHomeDisplayLabel(homeParent, homeThread.visualConfig);
  const statusSummary = summarizeHomeDockStatus(homeParent, homeThread.homeThreadShells);

  const handlePress = () => {
    props.onDismissPresentation?.();
    selectDetail({
      name: "Thread",
      params: {
        environmentId: String(homeParent.environmentId),
        threadId: String(homeParent.id),
      },
    });
  };

  return (
    <View
      testID="home-return-banner"
      className="flex-row items-center border-b border-border-subtle bg-thread-canvas px-3 py-1.5"
      style={{
        paddingTop: Platform.OS === "ios" && !props.isInspector ? barInset + 6 : 6,
        zIndex: 10,
      }}
    >
      <Pressable
        testID="home-return-button"
        accessibilityRole="button"
        accessibilityLabel={gt`Return to ${{ label: displayLabel }}`}
        onPress={handlePress}
        hitSlop={6}
        className="flex-row items-center gap-1.5 rounded-full bg-surface-elevated px-2.5 py-1"
      >
        <HomeThreadIcon config={homeThread.visualConfig} size={15} color={foregroundColor} />
        <Text numberOfLines={1} className="text-[13px] font-medium text-foreground">
          {displayLabel}
        </Text>
        {statusSummary.tone === "attention" ? (
          <View
            style={{
              width: 7,
              height: 7,
              borderRadius: 3.5,
              backgroundColor: AMBER_ACCENT,
            }}
          />
        ) : statusSummary.tone === "working" ? (
          <View
            style={{
              width: 7,
              height: 7,
              borderRadius: 3.5,
              backgroundColor: EMERALD_ACCENT,
            }}
          />
        ) : null}
      </Pressable>
    </View>
  );
}
