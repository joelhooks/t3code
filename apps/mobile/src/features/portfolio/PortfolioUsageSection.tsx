import {
  classifyQuotaPace,
  sortPortfolioWorkstreams,
  type QuotaPace,
} from "@t3tools/client-runtime/cartridges";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  PortfolioMilestone,
  PortfolioQuotaProvider,
  PortfolioWorkstream,
} from "@t3tools/contracts/portfolio";
import { msg, part, plural, useGT, useMessages } from "gt-react-native";
import { Fragment, use, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useOpenThreadLink } from "../threads/useOpenThreadLink";
import { usePortfolioPalette } from "./portfolioPalette";
import {
  formatMultiplier,
  managerThreads,
  portfolioLayout,
  projectRanks,
  type PortfolioLayout,
} from "./portfolioPresentation";
import { QuotaBurnSparkline, ShippedBarSparkline } from "./PortfolioSparklines";
import { usePortfolio } from "./usePortfolio";

type NarrowView = "quota" | "projects";

const NONE = "–";

const PROJECT_STATUS_LABEL = {
  active: msg({ context: "project with no agents running" })`Idle`,
  blocked: msg({ context: "project status" })`Blocked`,
  paused: msg({ context: "project status" })`Paused`,
  done: msg({ context: "project status" })`Done`,
} as const;

const MILESTONE_STATUS_LABEL = {
  done: msg({ context: "milestone status" })`Done`,
  in_progress: msg({ context: "milestone status" })`Running`,
  queued: msg({ context: "milestone status" })`Queued`,
  blocked: msg({ context: "milestone status" })`Blocked`,
} as const;

/** One environment's projects and quota pace. Renders nothing until it reports either. */
export function PortfolioUsageSection(props: {
  readonly environmentId: EnvironmentId;
  /** Set when several environments are shown, to tell their portfolios apart. */
  readonly environmentLabel: string | null;
  readonly contentWidth: number;
  readonly active: boolean;
}) {
  const gt = useGT();
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const portfolio = usePortfolio(props.environmentId, props.active && tabActive);
  const [view, setView] = useState<NarrowView>("quota");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  if (portfolio === null || props.contentWidth <= 0) return null;

  const { providers } = portfolio.snapshot;
  const projects = sortPortfolioWorkstreams(portfolio.snapshot.workstreams);
  const ranks = projectRanks(projects);
  const selected = projects.find((project) => project.id === selectedId) ?? projects[0];
  const layout = portfolioLayout({
    contentWidth: props.contentWidth,
    hasProjects: projects.length > 0,
  });

  const quota =
    providers.length > 0 ? (
      <QuotaPaceCard providers={providers} live={portfolio.live} layout={layout} />
    ) : null;
  const detail = selected ? (
    <ProjectDetail
      project={selected}
      rank={ranks[projects.indexOf(selected)] ?? 1}
      environmentId={props.environmentId}
      table={layout.table}
    />
  ) : null;
  const projectList = (
    <View className="gap-3">
      <SectionTitle>{gt`Active Projects`}</SectionTitle>
      {projects.map((project, index) => (
        <Fragment key={project.id}>
          <ProjectCard
            project={project}
            rank={ranks[index] ?? index + 1}
            selected={project === selected}
            onPress={() => setSelectedId(project.id)}
          />
          {/* One column opens the detail under its card, where the tap was. */}
          {!layout.twoColumns && project === selected ? detail : null}
        </Fragment>
      ))}
    </View>
  );

  return (
    <View className="gap-4 pb-2">
      {props.environmentLabel ? (
        <Text className="text-sm text-foreground-muted">{props.environmentLabel}</Text>
      ) : null}
      {layout.twoColumns ? (
        <View className="flex-row items-start gap-5">
          <View style={{ width: layout.projectsWidth }}>{projectList}</View>
          <View className="min-w-0 flex-1 gap-6">
            {quota}
            {detail}
          </View>
        </View>
      ) : quota !== null && projects.length > 0 ? (
        <>
          <SegmentedControl
            options={[
              { value: "quota", label: gt`Quota & Pace` },
              { value: "projects", label: gt`Projects` },
            ]}
            selected={view}
            onSelect={setView}
            role="tab"
          />
          {view === "quota" ? quota : projectList}
        </>
      ) : (
        (quota ?? projectList)
      )}
    </View>
  );
}

function SectionTitle(props: { readonly children: string }) {
  return (
    <Text accessibilityRole="header" className="text-sm font-t3-bold text-foreground">
      {props.children}
    </Text>
  );
}

function Pill(props: { readonly label: string; readonly color: string }) {
  return (
    <View
      className="self-start rounded-full border px-2.5 py-0.5"
      style={{ backgroundColor: `${props.color}26`, borderColor: `${props.color}59` }}
    >
      <Text
        className="text-xs font-t3-medium tabular-nums"
        style={{ color: props.color }}
        numberOfLines={1}
      >
        {props.label}
      </Text>
    </View>
  );
}

function ProjectCard(props: {
  readonly project: PortfolioWorkstream;
  readonly rank: number;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  const { project } = props;
  const gt = useGT();
  const m = useMessages();
  const palette = usePortfolioPalette();
  const running = project.runningCount > 0;
  const watches = project.activeWatchesCount ?? 0;
  const status = running
    ? gt`${{ count: project.runningCount }} running`
    : m(PROJECT_STATUS_LABEL[project.status]);
  const watching =
    watches > 0
      ? gt`${plural(
          { count: watches },
          {
            one: part`${{ count: watches }} active watch`,
            other: part`${{ count: watches }} active watches`,
          },
        )}`
      : null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.selected }}
      accessibilityLabel={[String(props.rank), project.name, status, project.goal, watching]
        .filter(Boolean)
        .join(", ")}
      onPress={props.onPress}
      className={cn(
        "gap-1 rounded-[18px] border-2 border-continuous bg-grouped-card p-3.5 active:opacity-70",
        props.selected ? "border-focus" : "border-border-subtle",
      )}
    >
      <View className="flex-row items-center gap-2">
        <Text className="min-w-0 flex-1 text-base font-t3-medium text-foreground" numberOfLines={1}>
          {`${props.rank} · ${project.name}`}
        </Text>
        {running ? (
          <Pill label={status} color={palette.live} />
        ) : (
          <Text className="text-xs text-foreground-muted">{status}</Text>
        )}
      </View>
      {project.goal ? (
        <Text className="text-sm text-foreground-muted" numberOfLines={2}>
          {project.goal}
        </Text>
      ) : null}
      {watching ? <Text className="text-xs text-foreground-tertiary">{watching}</Text> : null}
    </Pressable>
  );
}

function QuotaPaceCard(props: {
  readonly providers: readonly PortfolioQuotaProvider[];
  readonly live: boolean;
  readonly layout: PortfolioLayout;
}) {
  const gt = useGT();
  const palette = usePortfolioPalette();
  const { table, burnWidth } = props.layout;
  const noted = props.providers.filter((provider) => provider.bonusNote);
  return (
    <View className="gap-3">
      <View className="flex-row flex-wrap items-center gap-x-3 gap-y-2">
        <View className="flex-row items-center gap-2">
          <View
            className="size-2 rounded-full"
            style={{ backgroundColor: props.live ? palette.live : palette.muted }}
          />
          <SectionTitle>
            {props.live ? gt`Quota & Pace (Live)` : gt`Quota & Pace (Out of date)`}
          </SectionTitle>
        </View>
        {noted.map((provider) => (
          <View
            key={provider.id}
            className="shrink rounded-full border border-inline-skill-border bg-inline-skill-background px-2.5 py-0.5"
          >
            <Text className="text-xs font-t3-medium text-inline-skill-foreground" numberOfLines={2}>
              {`${provider.label} · ${provider.bonusNote}`}
            </Text>
          </View>
        ))}
      </View>
      <View className="overflow-hidden rounded-[18px] border border-border-subtle border-continuous bg-grouped-card">
        {table ? (
          <View className="flex-row items-center gap-2 border-b border-border-subtle px-3.5 py-2.5">
            <HeaderCell className="min-w-0 flex-1">{gt`Provider`}</HeaderCell>
            <HeaderCell className="w-12">{gt({ context: "share of quota left" })`Left`}</HeaderCell>
            <HeaderCell className="w-14">{gt({ context: "quota burn rate" })`Pace`}</HeaderCell>
            <View style={{ width: burnWidth + 34 }}>
              <HeaderCell>{gt`6h burn`}</HeaderCell>
            </View>
            <HeaderCell className="w-24 text-right">{gt`Empty in / before reset`}</HeaderCell>
          </View>
        ) : null}
        {props.providers.map((provider, index) => (
          <QuotaRow
            key={provider.id}
            provider={provider}
            first={index === 0}
            table={table}
            burnWidth={burnWidth}
          />
        ))}
      </View>
    </View>
  );
}

function HeaderCell(props: { readonly children: string; readonly className?: string }) {
  return (
    <Text className={cn("text-xs text-foreground-muted", props.className)}>{props.children}</Text>
  );
}

function QuotaRow(props: {
  readonly provider: PortfolioQuotaProvider;
  readonly first: boolean;
  readonly table: boolean;
  readonly burnWidth: number;
}) {
  const { provider, table } = props;
  const gt = useGT();
  const locale = useFormattingLocale();
  const palette = usePortfolioPalette();
  const pace = classifyQuotaPace(provider);
  const color = palette.pace[pace];
  const share = new Intl.NumberFormat(locale, { style: "percent" }).format(
    provider.percentLeft / 100,
  );
  const multiplier = formatMultiplier(provider.paceMultiplier, locale);
  const seatCount = provider.seatsCount ?? 0;
  const seats =
    seatCount > 0
      ? gt`${plural(
          { count: seatCount },
          {
            one: part`${{ count: seatCount }} seat`,
            other: part`${{ count: seatCount }} seats`,
          },
        )}`
      : null;
  const paceStatus: Record<QuotaPace, string> = {
    burning: gt`Runs out before the reset`,
    tight: gt`Close to budget`,
    safe: gt`Lasts until the reset`,
  };
  const emptyIn = provider.emptyInLabel ?? null;
  const resetsIn = provider.resetsInLabel ?? null;
  const spoken = [
    provider.label,
    seats,
    gt`${{ share }} left`,
    multiplier ? gt`${{ multiplier }} budget` : null,
    paceStatus[pace],
    emptyIn ? gt`Empty in ${{ duration: emptyIn }}` : null,
    resetsIn ? gt`Resets in ${{ duration: resetsIn }}` : null,
  ]
    .filter(Boolean)
    .join(", ");

  const name = (
    <View className="min-w-0 flex-1">
      <Text className="text-base font-t3-medium text-foreground" numberOfLines={1}>
        {provider.label}
      </Text>
      {seats ? <Text className="text-xs text-foreground-muted">{seats}</Text> : null}
    </View>
  );
  const remaining = (
    <View className={table ? "w-12" : "items-end"}>
      <Text className="text-base font-t3-medium tabular-nums text-foreground">{share}</Text>
      <Text className="text-xs text-foreground-muted">
        {gt({ context: "under a percentage of quota" })`left`}
      </Text>
    </View>
  );
  const rate = (
    <View className={table ? "w-14" : "items-end"}>
      <Text className="text-base font-t3-medium tabular-nums" style={{ color }}>
        {multiplier ?? NONE}
      </Text>
      <Text className="text-xs text-foreground-muted">
        {gt({ context: "under a multiple of the planned burn rate" })`budget`}
      </Text>
    </View>
  );
  const burn = (
    <View className="flex-row items-center gap-1">
      <QuotaBurnSparkline
        samples={provider.burn6h}
        pace={pace}
        width={props.burnWidth}
        height={table ? 34 : 44}
      />
      <Text className="w-[30px] text-3xs tabular-nums text-foreground-tertiary">
        {formatMultiplier(1, locale)}
      </Text>
    </View>
  );
  const runway =
    emptyIn || resetsIn ? (
      <Pill label={`${emptyIn ?? NONE} / ${resetsIn ?? NONE}`} color={color} />
    ) : (
      <Text className="text-xs text-foreground-muted">{NONE}</Text>
    );

  const rowClassName = props.first ? undefined : "border-t border-border-subtle";
  if (table) {
    return (
      <View
        accessible
        accessibilityLabel={spoken}
        className={cn("flex-row items-center gap-2 px-3.5 py-3", rowClassName)}
      >
        {name}
        {remaining}
        {rate}
        {burn}
        <View className="w-24 items-end">{runway}</View>
      </View>
    );
  }
  return (
    <View accessible accessibilityLabel={spoken} className={cn("gap-2.5 p-4", rowClassName)}>
      <View className="flex-row items-start gap-5">
        {name}
        {remaining}
        {rate}
      </View>
      {burn}
      <View className="flex-row items-center justify-between gap-3">
        <Text className="shrink text-xs text-foreground-muted">{gt`Empty in / before reset`}</Text>
        {runway}
      </View>
    </View>
  );
}

function ProjectDetail(props: {
  readonly project: PortfolioWorkstream;
  readonly rank: number;
  readonly environmentId: EnvironmentId;
  readonly table: boolean;
}) {
  const { project } = props;
  const gt = useGT();
  const locale = useFormattingLocale();
  const openThread = useOpenThreadLink(props.environmentId);
  const threads = managerThreads(project.managers);
  const shipped = project.shipped7dTotal ?? null;
  const agentHours = project.agentHours7d ?? null;
  const hours =
    agentHours === null
      ? null
      : new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(agentHours);

  return (
    <View className="gap-4 rounded-[18px] border border-border-subtle border-continuous bg-grouped-card p-4">
      <View className="flex-row flex-wrap items-center gap-3">
        <View className="min-w-0 shrink grow">
          <SectionTitle>{`${props.rank} · ${project.name}`}</SectionTitle>
        </View>
        {threads.map((thread) => (
          <Button
            key={`${thread.environmentId}:${thread.threadId}`}
            label={threads.length === 1 ? gt`Open Thread` : thread.label}
            accessibilityLabel={gt`Open thread ${{ name: thread.label }}`}
            icon="arrow.up.right"
            tone="primary"
            size="compact"
            onPress={() =>
              openThread(
                {
                  environmentId:
                    thread.environmentId === null
                      ? props.environmentId
                      : EnvironmentId.make(thread.environmentId),
                  threadId: ThreadId.make(thread.threadId),
                },
                thread.label,
              )
            }
          />
        ))}
      </View>
      {project.goal ? <DetailText label={gt`Goal`}>{project.goal}</DetailText> : null}
      {project.finishLine ? (
        <DetailText label={gt`Finish line`}>{project.finishLine}</DetailText>
      ) : null}
      {project.shipped7d.length > 0 || shipped !== null || hours !== null ? (
        <View className="flex-row flex-wrap items-center gap-x-4 gap-y-2 rounded-xl bg-subtle px-3 py-2.5">
          {shipped !== null ? (
            <Text className="text-sm tabular-nums text-foreground">
              {gt`${{ count: shipped }} shipped (7d)`}
            </Text>
          ) : null}
          {project.shipped7d.length > 0 ? (
            <ShippedBarSparkline days={project.shipped7d} width={64} height={22} />
          ) : null}
          {hours !== null ? (
            <Text className="text-sm tabular-nums text-foreground-muted">
              {gt`${{ hours }}h agent time (7d)`}
            </Text>
          ) : null}
        </View>
      ) : null}
      {project.milestones.length > 0 ? (
        <Milestones milestones={project.milestones} table={props.table} />
      ) : null}
    </View>
  );
}

function DetailText(props: { readonly label: string; readonly children: string }) {
  return (
    <View className="gap-0.5">
      <Text className="text-xs font-t3-medium text-foreground-muted">{props.label}</Text>
      <Text className="text-sm text-foreground">{props.children}</Text>
    </View>
  );
}

function MilestoneStatus(props: { readonly status: PortfolioMilestone["status"] }) {
  const m = useMessages();
  const palette = usePortfolioPalette();
  return (
    <Pill label={m(MILESTONE_STATUS_LABEL[props.status])} color={palette.milestone[props.status]} />
  );
}

function Milestones(props: {
  readonly milestones: readonly PortfolioMilestone[];
  readonly table: boolean;
}) {
  const gt = useGT();
  if (!props.table) {
    return (
      <View className="gap-3">
        {props.milestones.map((milestone) => {
          const estimate = [
            milestone.estLeft ? gt`${{ duration: milestone.estLeft }} left` : null,
            milestone.basis,
          ]
            .filter(Boolean)
            .join(" · ");
          return (
            <View key={milestone.id} accessible className="gap-1">
              <View className="flex-row items-start gap-3">
                <Text className="min-w-0 flex-1 text-sm text-foreground">{milestone.title}</Text>
                <MilestoneStatus status={milestone.status} />
              </View>
              {estimate ? <Text className="text-xs text-foreground-muted">{estimate}</Text> : null}
            </View>
          );
        })}
      </View>
    );
  }
  return (
    <View>
      <View className="flex-row gap-3 pb-2">
        <HeaderCell className="min-w-0 flex-[3]">{gt`Milestone`}</HeaderCell>
        <HeaderCell className="w-24">{gt({ context: "table column" })`Status`}</HeaderCell>
        <HeaderCell className="w-14">{gt`Est. left`}</HeaderCell>
        <HeaderCell className="min-w-0 flex-[2]">
          {gt({ context: "what a milestone's status or estimate is based on" })`Basis`}
        </HeaderCell>
      </View>
      {props.milestones.map((milestone) => (
        <View
          key={milestone.id}
          accessible
          className="flex-row items-center gap-3 border-t border-border-subtle py-2.5"
        >
          <Text className="min-w-0 flex-[3] text-sm text-foreground">{milestone.title}</Text>
          <View className="w-24">
            <MilestoneStatus status={milestone.status} />
          </View>
          <Text className="w-14 text-sm tabular-nums text-foreground-muted">
            {milestone.estLeft ?? NONE}
          </Text>
          <Text className="min-w-0 flex-[2] text-sm text-foreground-muted">
            {milestone.basis ?? NONE}
          </Text>
        </View>
      ))}
    </View>
  );
}
