import { HStack, Image, Link, Spacer, Text, VStack } from "@expo/ui/swift-ui";
import type { ComponentProps } from "react";
import {
  accessibilityElement,
  accessibilityLabel,
  activityBackgroundTint,
  font,
  foregroundStyle,
  frame,
  layoutPriority,
  lineLimit,
  minimumScaleFactor,
  padding,
  resizable,
  widgetURL,
} from "@expo/ui/swift-ui/modifiers";
import {
  createLiveActivity,
  type LiveActivityComponent,
  type LiveActivityLayout,
} from "expo-widgets";

type LiveActivityEnvironment = Parameters<LiveActivityComponent<AgentActivityProps>>[1];

export type AgentActivityPhase =
  | "starting"
  | "running"
  | "waiting_for_approval"
  | "waiting_for_input"
  | "completed"
  | "failed"
  | "stale";

export interface AgentActivityRowProps {
  readonly environmentId: string;
  readonly threadId: string;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly modelTitle: string;
  readonly phase: AgentActivityPhase;
  readonly status: string;
  readonly updatedAt: string;
  readonly deepLink: string;
}

/**
 * Copy for the widget extension, which runs without the app's catalogs. Count-keyed tables hold
 * one string per count. Live Activities updated by push have none and fall back to English.
 */
export interface AgentActivityText {
  readonly outOfDate: string;
  readonly failed: string;
  readonly done: string;
  readonly workFailed: string;
  readonly workCompleted: string;
  readonly statusOutOfDate: string;
  readonly approval: string;
  readonly input: string;
  readonly noActiveAgents: string;
  readonly activeAgents: Readonly<Record<string, string>>;
  readonly active: Readonly<Record<string, string>>;
  readonly needAttention: Readonly<Record<string, string>>;
  readonly needYou: Readonly<Record<string, string>>;
}

export interface AgentActivityProps {
  readonly text?: AgentActivityText;
  readonly title: string;
  readonly subtitle: string;
  readonly activeCount: number;
  readonly updatedAt: string;
  readonly activities: ReadonlyArray<AgentActivityRowProps>;
}

// Widget serialization excludes module helpers; use only imported view/modifier factories.
function AgentActivity(
  props: AgentActivityProps,
  environment: LiveActivityEnvironment,
): LiveActivityLayout {
  "widget";

  const text = props.text;
  // Hierarchical foregrounds inherit system tint and vibrancy.
  type Foreground = Parameters<typeof foregroundStyle>[0];
  const primaryForeground = { type: "hierarchical", style: "primary" } as const;
  const secondaryForeground = { type: "hierarchical", style: "secondary" } as const;
  const monochrome =
    environment.widgetRenderingMode === "accented" || environment.widgetRenderingMode === "vibrant";

  // iPhone uses dark Live Activity material, macOS light; choose the web palette variant by color scheme.
  const isLightScheme = environment.colorScheme === "light";
  const phaseTint = (phase: AgentActivityPhase | undefined): Foreground => {
    if (environment.isLuminanceReduced) {
      return secondaryForeground;
    }
    if (monochrome) {
      return primaryForeground;
    }
    switch (phase) {
      case "waiting_for_approval":
        return isLightScheme ? "#d97706" : "#fcd34d";
      case "waiting_for_input":
        return isLightScheme ? "#4f46e5" : "#a5b4fc";
      case "failed":
        return isLightScheme ? "#dc2626" : "#fca5a5";
      case "completed":
        return isLightScheme ? "#059669" : "#6ee7b7";
      case "stale":
        return secondaryForeground;
      case "starting":
      case "running":
      default:
        return isLightScheme ? "#0284c7" : "#7dd3fc";
    }
  };

  // Mark in-flight rows stale after expiry so they cannot claim agents still work.
  const activities: ReadonlyArray<AgentActivityRowProps> = environment.isStale
    ? props.activities.map((row) =>
        row.phase === "completed" || row.phase === "failed"
          ? row
          : { ...row, phase: "stale", status: text?.outOfDate ?? "Out of date" },
      )
    : props.activities;
  const attentionRows = activities.filter(
    (row) => row.phase === "waiting_for_approval" || row.phase === "waiting_for_input",
  );
  const attentionRow = attentionRows[0];
  const failedRow = activities.find((row) => row.phase === "failed");
  const heroRow = attentionRow ?? failedRow ?? activities[0];
  const tint = phaseTint(heroRow?.phase);
  // Only waits get a line. A relay that still sends working agents gets a bare count.
  const row0 = attentionRow ?? (environment.isStale ? heroRow : undefined);
  const row1 = attentionRows[1];
  const hiddenCount = attentionRows.length - 2;

  const allDone = props.activeCount === 0;
  const doneLabel = failedRow ? (text?.failed ?? "Failed") : (text?.done ?? "Done");
  const outcomeLabel = failedRow
    ? (text?.workFailed ?? "Agent work failed")
    : (text?.workCompleted ?? "Agent work completed");

  const agentWord = props.activeCount === 1 ? "agent" : "agents";
  const agentsLabel = allDone
    ? outcomeLabel
    : environment.isStale
      ? (text?.statusOutOfDate ?? "Agent status out of date")
      : (text?.activeAgents[String(props.activeCount)] ??
        `${props.activeCount} active ${agentWord}`);
  const activeLabel = allDone
    ? doneLabel
    : environment.isStale
      ? (text?.outOfDate ?? "Out of date")
      : (text?.active[String(props.activeCount)] ?? `${props.activeCount} active`);
  const showCompactGlyph = !attentionRow && !failedRow && !allDone && !environment.isStale;

  const rowLabel = (row: AgentActivityRowProps): string => {
    // The decision inbox row's status is its urgent count.
    if (row.threadId === "decision-inbox") return row.status;
    if (row.phase === "waiting_for_approval") {
      // oxlint-disable-next-line t3code/no-untranslated-copy -- fallback for a Live Activity without translated text
      return text?.approval ?? "Approval";
    }
    if (row.phase === "waiting_for_input") {
      // oxlint-disable-next-line t3code/no-untranslated-copy -- fallback for a Live Activity without translated text
      return text?.input ?? "Input";
    }
    return row.status;
  };

  const rowURL = (row: AgentActivityRowProps | undefined): string | null =>
    row && row.deepLink.startsWith("/") && !row.deepLink.startsWith("//")
      ? `t3code://${row.deepLink.slice(1)}`
      : null;
  const deepLink = rowURL(heroRow);
  const linkModifiers = deepLink ? [widgetURL(deepLink)] : [];

  type SFName = NonNullable<ComponentProps<typeof Image>["systemName"]>;
  const phaseSymbol = (phase: AgentActivityPhase): SFName => {
    switch (phase) {
      case "waiting_for_approval":
        return "exclamationmark.circle.fill";
      case "waiting_for_input":
        return "questionmark.circle.fill";
      case "failed":
        return "xmark.octagon.fill";
      case "completed":
        return "checkmark.circle.fill";
      case "starting":
        return "circle.dotted";
      case "stale":
        return "clock.arrow.circlepath";
      case "running":
      default:
        // Matches the thread list's Working indicator.
        return "circle.dashed";
    }
  };

  // SF Symbols, like the logo, ignore frame/foregroundStyle applied directly to
  // the image; size + tint them through a container the resizable symbol fills.
  const renderGlyph = (
    systemName: SFName,
    size: number,
    color: Foreground,
    modifiers: typeof linkModifiers = [],
  ) => (
    <HStack
      modifiers={[frame({ width: size, height: size }), foregroundStyle(color), ...modifiers]}
    >
      <Image systemName={systemName} modifiers={[resizable()]} />
    </HStack>
  );

  // A Link replaces the inherited foreground with the accent color, so the title sets its own.
  const titleForeground: Foreground = monochrome
    ? primaryForeground
    : isLightScheme
      ? "#000000"
      : "#ffffff";
  const renderRow = (row: AgentActivityRowProps, hidden = 0) => {
    const content = (
      <HStack spacing={5} alignment="center">
        <Text
          modifiers={[
            font({ weight: "semibold", size: 13 }),
            foregroundStyle(phaseTint(row.phase)),
            lineLimit(1),
            layoutPriority(1),
          ]}
        >
          {rowLabel(row)}
        </Text>
        <Text modifiers={[font({ size: 13 }), foregroundStyle(phaseTint(row.phase))]}>·</Text>
        <Text
          modifiers={[
            font({ weight: "semibold", size: 13 }),
            foregroundStyle(titleForeground),
            lineLimit(1),
          ]}
        >
          {row.threadTitle}
        </Text>
        <Spacer minLength={0} />
        {hidden > 0 ? (
          <Text
            modifiers={[
              font({ weight: "semibold", size: 11 }),
              foregroundStyle(titleForeground),
              layoutPriority(1),
            ]}
          >{`+${hidden}`}</Text>
        ) : null}
      </HStack>
    );
    const url = rowURL(row);
    return url ? <Link destination={url}>{content}</Link> : content;
  };

  // Image views only honor `resizable` directly (frame/foregroundStyle are
  // dropped), so we size it via a container frame the resizable image fills and
  // tint it through the container's foreground style, which the template image
  // inherits.
  const renderLogo = (height: number, color: Foreground, modifiers: typeof linkModifiers = []) => (
    <HStack
      modifiers={[frame({ width: height * 1.5, height }), foregroundStyle(color), ...modifiers]}
    >
      <Image assetName="T3Mark" modifiers={[resizable()]} />
    </HStack>
  );

  return {
    banner: (
      <HStack
        alignment="center"
        spacing={10}
        modifiers={[
          padding({ all: 14 }),
          // A clear tint reveals iOS 26's glass material; older hosts keep the standard surface.
          activityBackgroundTint(environment.isLiquidGlassAvailable ? "clear" : null),
          ...linkModifiers,
        ]}
      >
        {renderLogo(13, primaryForeground)}
        <VStack alignment="leading" spacing={6}>
          {row0 ? (
            renderRow(row0)
          ) : (
            <Text
              modifiers={[
                font({ weight: "semibold", size: 13 }),
                foregroundStyle(allDone ? tint : primaryForeground),
                lineLimit(1),
              ]}
            >
              {agentsLabel}
            </Text>
          )}
          {row1 ? renderRow(row1, hiddenCount) : null}
        </VStack>
        <Spacer minLength={0} />
      </HStack>
    ),
    bannerSmall: (
      <VStack alignment="leading" spacing={5} modifiers={[padding({ all: 10 }), ...linkModifiers]}>
        <HStack spacing={7} alignment="center">
          {renderLogo(14, primaryForeground)}
          <Text
            modifiers={[font({ weight: "bold", size: 13 }), foregroundStyle(tint), lineLimit(1)]}
          >
            {row0 ? rowLabel(row0) : activeLabel}
          </Text>
          <Spacer minLength={6} />
        </HStack>
        {row0 ? (
          <Text
            modifiers={[
              font({ weight: "semibold", size: 12 }),
              foregroundStyle(primaryForeground),
              lineLimit(1),
            ]}
          >
            {row0.threadTitle}
          </Text>
        ) : null}
      </VStack>
    ),
    compactLeading: renderLogo(14, tint, linkModifiers),
    // While agents are only working, stay quiet: the thread list's Working
    // glyph marks the activity without a count. Labels appear only for
    // attention or outcomes.
    compactTrailing: showCompactGlyph ? (
      <HStack
        modifiers={[
          accessibilityElement("ignore"),
          accessibilityLabel(agentsLabel),
          ...linkModifiers,
        ]}
      >
        {renderGlyph(phaseSymbol(heroRow?.phase ?? "running"), 14, tint)}
      </HStack>
    ) : (
      <Text
        modifiers={[
          font({ weight: "semibold", size: 11 }),
          foregroundStyle(tint),
          lineLimit(1),
          minimumScaleFactor(0.5),
          ...linkModifiers,
        ]}
      >
        {attentionRow
          ? rowLabel(attentionRow)
          : failedRow
            ? // oxlint-disable-next-line t3code/no-untranslated-copy -- fallback for a Live Activity without translated text
              (text?.failed ?? "Failed")
            : activeLabel}
      </Text>
    ),
    minimal: heroRow
      ? renderGlyph(phaseSymbol(heroRow.phase), 13, phaseTint(heroRow.phase), linkModifiers)
      : renderLogo(11, tint, linkModifiers),
    expandedLeading: (
      <HStack spacing={5} alignment="center" modifiers={[padding({ leading: 4, vertical: 4 })]}>
        {renderLogo(15, tint)}
        <Text modifiers={[font({ weight: "bold", size: 13 }), foregroundStyle(tint)]}>
          {attentionRow ? `${attentionRows.length}` : activeLabel}
        </Text>
      </HStack>
    ),
    expandedCenter: null,
    expandedTrailing: null,
    expandedBottom: (
      <VStack
        alignment="leading"
        spacing={5}
        modifiers={
          deepLink
            ? [padding({ vertical: 2, horizontal: 8 }), widgetURL(deepLink)]
            : [padding({ vertical: 2, horizontal: 8 })]
        }
      >
        {row0 ? renderRow(row0) : null}
        {row1 ? renderRow(row1, hiddenCount) : null}
      </VStack>
    ),
  };
}

export default createLiveActivity<AgentActivityProps>("AgentActivity", AgentActivity);
