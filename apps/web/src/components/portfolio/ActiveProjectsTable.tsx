import { sortPortfolioWorkstreams } from "@t3tools/client-runtime/cartridges";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  PortfolioManagerLink,
  PortfolioMilestoneStatus,
  PortfolioWorkstream,
  PortfolioWorkstreamStatus,
} from "@t3tools/contracts/portfolio";
import { Link } from "@tanstack/react-router";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, ChevronRightIcon } from "lucide-react";
import { Fragment, useId, useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import { buildThreadRouteParams } from "~/threadRoutes";
import { ShippedSparkline } from "./Sparklines";
import { PORTFOLIO_CELL, PORTFOLIO_HEAD, PORTFOLIO_TABLE } from "./tableStyles";

const COLUMN_COUNT = 7;

const STATUS_LABELS = {
  active: msg({ context: "project status" })`Active`,
  blocked: msg({ context: "project status" })`Blocked`,
  paused: msg({ context: "project status" })`Paused`,
  done: msg({ context: "project status" })`Done`,
} as const satisfies Record<PortfolioWorkstreamStatus, unknown>;

const STATUS_DOTS: Record<PortfolioWorkstreamStatus, string> = {
  active: "bg-success",
  blocked: "bg-error",
  paused: "bg-muted-foreground/60",
  done: "bg-info",
};

const MILESTONE_LABELS = {
  done: msg({ context: "milestone status" })`Done`,
  in_progress: msg({ context: "milestone status" })`In progress`,
  queued: msg({ context: "milestone status" })`Queued`,
  blocked: msg({ context: "milestone status" })`Blocked`,
} as const satisfies Record<PortfolioMilestoneStatus, unknown>;

const MILESTONE_VARIANTS = {
  done: "success",
  in_progress: "warning",
  queued: "secondary",
  blocked: "error",
} as const satisfies Record<PortfolioMilestoneStatus, string>;

const formatHours = (hours: number) =>
  hours >= 10 ? Math.round(hours) : Math.round(hours * 10) / 10;

function managerThreadRef(manager: PortfolioManagerLink, environmentId: EnvironmentId) {
  if (!manager.threadId) return null;
  return scopeThreadRef(
    manager.environmentId ? EnvironmentId.make(manager.environmentId) : environmentId,
    ThreadId.make(manager.threadId),
  );
}

export function ActiveProjectsTable(props: {
  readonly environmentId: EnvironmentId;
  readonly projects: ReadonlyArray<PortfolioWorkstream>;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  return (
    <div className="overflow-x-auto">
      <table className={PORTFOLIO_TABLE}>
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className={cn(PORTFOLIO_HEAD, "ps-2")}>
              <T context="project rank">Priority</T>
            </th>
            <th scope="col" className={PORTFOLIO_HEAD}>
              <T context="what a project is doing now">State</T>
            </th>
            <th scope="col" className={PORTFOLIO_HEAD}>
              <T>Project and goal</T>
            </th>
            <th scope="col" className={PORTFOLIO_HEAD}>
              <T>Progress</T>
            </th>
            <th scope="col" className={PORTFOLIO_HEAD}>
              <T>Shipped (7d)</T>
            </th>
            <th scope="col" className={PORTFOLIO_HEAD}>
              <T>Agent time</T>
            </th>
            <th scope="col" className={PORTFOLIO_HEAD}>
              <T>Models</T>
            </th>
          </tr>
        </thead>
        <tbody>
          {sortPortfolioWorkstreams(props.projects).map((project) => (
            <ProjectRows
              key={project.id}
              project={project}
              environmentId={props.environmentId}
              open={project.id === openId}
              onToggle={() => setOpenId(project.id === openId ? null : project.id)}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ProjectRows(props: {
  readonly project: PortfolioWorkstream;
  readonly environmentId: EnvironmentId;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const { project, environmentId, open, onToggle } = props;
  const gt = useGT();
  const messages = useMessages();
  const detailId = useId();
  const watches = project.activeWatchesCount ?? 0;
  const shipped =
    project.shipped7dTotal ?? project.shipped7d.reduce((total, value) => total + value, 0);
  return (
    <>
      <tr
        data-portfolio-project={project.id}
        onClick={(event) => {
          if (!(event.target as Element).closest("a, button")) onToggle();
        }}
        className={cn(
          "cursor-pointer border-b border-border transition-colors last:border-b-0 hover:bg-accent/40",
          open && "bg-accent/40",
        )}
      >
        <td className={cn(PORTFOLIO_CELL, "ps-2 font-medium text-foreground")}>
          {project.priority ?? "–"}
        </td>
        <td className={PORTFOLIO_CELL}>
          <span className="flex items-center gap-1.5 whitespace-nowrap text-foreground">
            <span
              aria-hidden
              className={cn("size-2 shrink-0 rounded-full", STATUS_DOTS[project.status])}
            />
            {messages(STATUS_LABELS[project.status])}
          </span>
          <span className="block text-xs whitespace-nowrap text-muted-foreground">
            {gt`${{ running: project.runningCount }} running · ${{ open: project.openCount }} open`}
          </span>
          {watches > 0 ? (
            <Badge size="sm" variant="info" className="mt-1">
              {gt`${plural(
                { count: watches },
                {
                  one: part`${{ count: watches }} watch`,
                  other: part`${{ count: watches }} watches`,
                },
              )}`}
            </Badge>
          ) : null}
        </td>
        <td className={cn(PORTFOLIO_CELL, "min-w-56")}>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={open ? detailId : undefined}
            onClick={onToggle}
            className="flex cursor-pointer items-center gap-1 rounded-sm text-left font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            <ChevronRightIcon
              aria-hidden
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground transition-transform",
                open && "rotate-90",
              )}
            />
            {project.name}
          </button>
          {project.goal && !open ? (
            <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{project.goal}</p>
          ) : null}
          <ManagerLinks managers={project.managers} environmentId={environmentId} />
        </td>
        <td className={cn(PORTFOLIO_CELL, "whitespace-nowrap")}>
          <span className="text-foreground">
            {project.progressPercent == null ? "–" : `${Math.round(project.progressPercent)}%`}
          </span>
          {project.etaLabel ? (
            <span className="block text-xs text-muted-foreground">{project.etaLabel}</span>
          ) : null}
        </td>
        <td className={PORTFOLIO_CELL}>
          <ShippedSparkline days={project.shipped7d} />
          <span className="block text-xs whitespace-nowrap text-muted-foreground">
            {gt`${{ count: shipped }} this week`}
          </span>
        </td>
        <td className={cn(PORTFOLIO_CELL, "whitespace-nowrap text-foreground")}>
          {project.agentHours7d == null
            ? "–"
            : gt({
                context: "hours, abbreviated",
              })`${{ count: formatHours(project.agentHours7d) }}h`}
        </td>
        <td className={cn(PORTFOLIO_CELL, "min-w-28 text-xs text-muted-foreground")}>
          {project.modelMix.length === 0
            ? "–"
            : project.modelMix.map((share) => (
                <span key={share.model} className="block whitespace-nowrap">
                  {share.model} {Math.round(share.percent)}%
                </span>
              ))}
        </td>
      </tr>
      {open ? (
        <tr id={detailId} className="border-b border-border last:border-b-0">
          <td colSpan={COLUMN_COUNT} className="p-0">
            <ProjectDetail project={project} environmentId={environmentId} />
          </td>
        </tr>
      ) : null}
    </>
  );
}

function ManagerLinks(props: {
  readonly managers: ReadonlyArray<PortfolioManagerLink>;
  readonly environmentId: EnvironmentId;
}) {
  if (props.managers.length === 0) return null;
  return (
    <p className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs">
      {props.managers.map((manager) => {
        const ref = managerThreadRef(manager, props.environmentId);
        const key = `${manager.environmentId ?? ""}:${manager.threadId ?? manager.label}`;
        if (ref === null) {
          return (
            <span key={key} className="text-muted-foreground">
              {manager.label}
            </span>
          );
        }
        return (
          <Link
            key={key}
            to="/$environmentId/$threadId"
            params={buildThreadRouteParams(ref)}
            className="inline-flex items-center gap-0.5 rounded-sm text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            {manager.label}
            <ArrowUpRightIcon aria-hidden className="size-3 text-muted-foreground" />
          </Link>
        );
      })}
    </p>
  );
}

function ProjectDetail(props: {
  readonly project: PortfolioWorkstream;
  readonly environmentId: EnvironmentId;
}) {
  const { project, environmentId } = props;
  const messages = useMessages();
  const threadRef = project.managers
    .map((manager) => managerThreadRef(manager, environmentId))
    .find((ref) => ref !== null);
  return (
    <div className="flex flex-col gap-4 bg-card px-4 py-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <dl className="grid min-w-0 flex-1 basis-72 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
          {project.goal ? (
            <Fragment>
              <dt className="text-muted-foreground">
                <T context="what a project is for">Goal</T>
              </dt>
              <dd className="wrap-anywhere text-foreground">{project.goal}</dd>
            </Fragment>
          ) : null}
          {project.finishLine ? (
            <Fragment>
              <dt className="text-muted-foreground">
                <T>Finish line</T>
              </dt>
              <dd className="wrap-anywhere text-foreground">{project.finishLine}</dd>
            </Fragment>
          ) : null}
        </dl>
        {threadRef ? (
          <Button
            size="sm"
            variant="outline"
            render={
              <Link to="/$environmentId/$threadId" params={buildThreadRouteParams(threadRef)} />
            }
          >
            <T>Open Thread</T>
            <ArrowUpRightIcon />
          </Button>
        ) : null}
      </div>
      {project.milestones.length > 0 ? (
        <div className="overflow-x-auto">
          <table className={PORTFOLIO_TABLE}>
            <thead>
              <tr className="border-b border-border">
                <th scope="col" className={PORTFOLIO_HEAD}>
                  <T>Milestone</T>
                </th>
                <th scope="col" className={PORTFOLIO_HEAD}>
                  <T context="milestone status">Status</T>
                </th>
                <th scope="col" className={PORTFOLIO_HEAD}>
                  <T>Est. left</T>
                </th>
                <th scope="col" className={PORTFOLIO_HEAD}>
                  <T context="what an estimate rests on">Basis</T>
                </th>
              </tr>
            </thead>
            <tbody>
              {project.milestones.map((milestone) => (
                <tr key={milestone.id} className="border-b border-border last:border-b-0">
                  <td className={cn(PORTFOLIO_CELL, "min-w-48 text-foreground")}>
                    {milestone.title}
                  </td>
                  <td className={PORTFOLIO_CELL}>
                    <Badge variant={MILESTONE_VARIANTS[milestone.status]}>
                      {messages(MILESTONE_LABELS[milestone.status])}
                    </Badge>
                  </td>
                  <td className={cn(PORTFOLIO_CELL, "whitespace-nowrap text-muted-foreground")}>
                    {milestone.estLeft ?? "–"}
                  </td>
                  <td className={cn(PORTFOLIO_CELL, "min-w-40 text-muted-foreground")}>
                    {milestone.basis ?? "–"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}
