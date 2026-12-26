import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  formatHomeChildTrayStatus,
  formatHomeDockCompactSummary,
  formatHomeDockSummary,
  formatHomeTrayBadgeLabel,
  homeThreadChildren,
  orderHomeThreadChildren,
  resolveHomeDisplayLabel,
  resolveHomeDockIndicator,
  splitHomeDockSummaryAccent,
  summarizeHomeDockStatus,
  type HomeThreadVisualConfig,
} from "@t3tools/client-runtime/cartridges";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useGT, useMessages } from "gt-react";
import { CheckCircle2Icon, ChevronDownIcon, ChevronRightIcon, CrownIcon } from "lucide-react";
import { useId, useState, type MouseEvent as ReactMouseEvent } from "react";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useHomeSummary } from "../../lib/homeThread";
import { cn } from "../../lib/utils";
import { useUiStateStore } from "../../uiStateStore";
import {
  openDecisionInboxPanel,
  useDecisionInboxStore,
  useLiveDecisionInboxSync,
} from "../decision-inbox/decisionInboxStore";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";

function HomeThreadIcon(props: {
  readonly config: HomeThreadVisualConfig;
  readonly className?: string;
}) {
  if (props.config.iconSvgPath) {
    return (
      <svg
        viewBox={props.config.iconViewBox ?? "0 0 24 24"}
        aria-hidden="true"
        className={cn("size-4 shrink-0", props.className)}
      >
        <path
          d={props.config.iconSvgPath}
          fill="currentColor"
          {...(props.config.iconFillRule ? { fillRule: props.config.iconFillRule } : {})}
        />
      </svg>
    );
  }
  return <CrownIcon aria-hidden="true" className={cn("size-4 shrink-0", props.className)} />;
}

function HomeThreadDockEntry(props: {
  readonly parent: EnvironmentThreadShell;
  readonly allThreads: readonly EnvironmentThreadShell[];
  readonly activeThreadKey: string | null;
  readonly visualConfig: HomeThreadVisualConfig;
  readonly compact?: boolean | undefined;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
  readonly onContextMenu?:
    | ((
        threadRef: ScopedThreadRef,
        position: { x: number; y: number },
        source: ContextMenuSource,
      ) => void)
    | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const summaryId = useId();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(nowMinute);

  const parentRef = scopeThreadRef(props.parent.environmentId, props.parent.id);
  const parentKey = scopedThreadKey(parentRef);
  const isActive = props.activeThreadKey === parentKey;
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[parentKey]);
  const resolvedLastVisitedAt = resolveThreadLastVisitedAt(
    props.parent.lastVisitedAt,
    localLastVisitedAt,
  );
  const parentWithVisit: EnvironmentThreadShell =
    resolvedLastVisitedAt === undefined
      ? props.parent
      : { ...props.parent, lastVisitedAt: resolvedLastVisitedAt };

  const children = orderHomeThreadChildren(homeThreadChildren(props.parent, props.allThreads));
  const statusSummary = summarizeHomeDockStatus(parentWithVisit, children);
  const serverSummary = useHomeSummary(props.parent.environmentId);
  useLiveDecisionInboxSync(props.parent.environmentId);
  const decisionInbox = useDecisionInboxStore(
    (state) => state.byEnvironment[props.parent.environmentId]?.response ?? null,
  );
  const summaryLine = formatHomeDockSummary(
    {
      serverSummary,
      decisionInbox,
      parent: parentWithVisit,
      children,
    },
    m,
  );
  const summarySegments = splitHomeDockSummaryAccent(summaryLine, m);
  const compactSummary = formatHomeDockCompactSummary(summaryLine);
  const trayLabel = formatHomeTrayBadgeLabel(statusSummary, m);
  const displayLabel = resolveHomeDisplayLabel(props.parent, props.visualConfig);
  const indicator = resolveHomeDockIndicator(statusSummary, { selected: isActive });
  const showStatusDot = indicator !== "idle";
  const statusDotLabel =
    indicator === "attention"
      ? gt`Needs attention`
      : indicator === "unread"
        ? gt`Done`
        : gt`Working`;
  const isCompact = Boolean(props.compact) && !expanded;

  const openInbox = () => {
    props.onOpenThread(parentRef);
    openDecisionInboxPanel(parentRef);
  };

  const handleContextMenu = (event: ReactMouseEvent) => {
    if (!props.onContextMenu) return;
    event.preventDefault();
    props.onContextMenu(
      parentRef,
      { x: event.clientX, y: event.clientY },
      contextMenuSourceOf(event),
    );
  };

  return (
    <div
      data-home-thread=""
      data-home-status={statusSummary.tone}
      data-home-indicator={indicator}
      data-home-active={isActive ? "true" : "false"}
      data-home-compact={isCompact ? "true" : "false"}
      data-thread-item={parentKey}
      className={cn(
        "border opacity-100 transition-colors",
        isCompact ? "rounded-lg px-2.5 py-1.5" : "rounded-xl px-3 py-3",
        isActive
          ? "border-success/55 bg-sidebar-row-active text-foreground ring-1 ring-success/20"
          : indicator === "attention"
            ? "border-warning/50 bg-sidebar-control-surface/65 text-foreground hover:bg-sidebar-row-hover"
            : indicator === "unread"
              ? "border-primary/45 bg-sidebar-control-surface/65 text-foreground hover:bg-sidebar-row-hover"
              : "border-sidebar-border/80 bg-sidebar-control-surface/65 text-foreground hover:bg-sidebar-row-hover",
      )}
      onContextMenu={handleContextMenu}
    >
      <div className="flex min-w-0 items-center gap-2 opacity-100">
        <div
          className={cn(
            "relative flex min-w-0 flex-1 items-center text-left",
            isCompact ? "gap-2" : "gap-2.5",
          )}
        >
          <span
            data-home-badge=""
            className={cn(
              "flex shrink-0 items-center justify-center border bg-sidebar text-foreground",
              isCompact ? "size-6 rounded-md" : "size-9 rounded-lg",
              isActive ? "border-success/35" : "border-sidebar-border/80",
            )}
          >
            <HomeThreadIcon
              config={props.visualConfig}
              className={cn(
                "shrink-0",
                isCompact ? "size-3.5" : "size-5",
                isActive && "text-crown",
              )}
            />
          </span>
          <span
            className={cn(
              "flex min-w-0 flex-1",
              isCompact ? "items-center gap-1.5" : "flex-col items-start gap-0.5",
            )}
          >
            <button
              type="button"
              aria-describedby={summaryId}
              onClick={() => props.onOpenThread(parentRef)}
              // Its ::after covers the card, so the summary beside it can be a button of its own.
              className={cn(
                "flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 text-left leading-tight font-semibold text-foreground outline-hidden after:absolute after:inset-0 after:rounded-sm focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset",
                isCompact ? "shrink-0 text-xs" : "text-sm",
              )}
            >
              <span className={isCompact ? "shrink-0" : "truncate"}>{displayLabel}</span>
              {showStatusDot ? (
                <span
                  data-home-status-dot={indicator}
                  role="img"
                  aria-label={statusDotLabel}
                  className={cn(
                    "shrink-0 rounded-full",
                    isCompact || indicator === "working" ? "size-1.5" : "size-2",
                    indicator === "working"
                      ? "bg-muted-foreground/45"
                      : indicator === "attention"
                        ? "bg-warning"
                        : "bg-primary",
                  )}
                />
              ) : null}
            </button>
            <span
              id={summaryId}
              data-home-summary=""
              className={cn(
                "min-w-0 text-xs text-muted-foreground",
                isCompact ? "truncate leading-tight" : "line-clamp-2 leading-snug",
              )}
            >
              {isCompact ? "· " : null}
              {summarySegments.accentPrefix ? (
                <button
                  type="button"
                  data-home-summary-accent=""
                  onClick={openInbox}
                  className="relative z-10 cursor-pointer rounded-sm font-medium text-warning underline-offset-2 outline-hidden hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                >
                  {isCompact ? compactSummary : summarySegments.accentPrefix}
                </button>
              ) : null}
              {isCompact
                ? summarySegments.accentPrefix
                  ? null
                  : compactSummary
                : summarySegments.rest}
            </span>
          </span>
        </div>

        {trayLabel !== null ? (
          <button
            type="button"
            data-home-tray-toggle=""
            aria-expanded={expanded}
            aria-label={expanded ? gt`Collapse Home agents` : gt`Expand Home agents`}
            onClick={() => setExpanded((current) => !current)}
            className={cn(
              "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-sidebar-border/80 bg-sidebar font-medium leading-none transition-colors hover:bg-sidebar-row-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              isCompact ? "px-2 py-1 text-2xs" : "px-2.5 py-1.5 text-xs",
              statusSummary.pendingCount > 0 ? "text-warning" : "text-foreground",
            )}
          >
            <span>{trayLabel}</span>
            {expanded ? (
              <ChevronDownIcon
                className="size-3 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
            ) : (
              <ChevronRightIcon
                className="size-3 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
            )}
          </button>
        ) : null}
      </div>

      {expanded && children.length > 0 ? (
        <ul
          data-home-thread-tray=""
          aria-label={gt`Home agents`}
          className="mt-2.5 flex max-h-48 flex-col gap-1 overflow-y-auto border-t border-sidebar-border/70 pt-2"
        >
          {children.map((child) => {
            const childRef = scopeThreadRef(child.environmentId, child.id);
            const childKey = scopedThreadKey(childRef);
            const childActive = props.activeThreadKey === childKey;
            const childStatus = formatHomeChildTrayStatus(child, nowMs, m);
            return (
              <li key={childKey} data-home-child-item={childKey}>
                <button
                  type="button"
                  onClick={() => props.onOpenThread(childRef)}
                  className={cn(
                    "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-left text-xs transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    childActive
                      ? "bg-sidebar-row-active font-medium text-foreground"
                      : "text-foreground/90 hover:bg-sidebar-row-hover hover:text-foreground",
                  )}
                >
                  {childStatus.state === "done" ? (
                    <CheckCircle2Icon
                      data-home-child-done=""
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-success"
                    />
                  ) : (
                    <span
                      data-home-child-running=""
                      aria-hidden="true"
                      className="inline-flex size-3.5 shrink-0 items-center justify-center rounded-full bg-warning/20"
                    >
                      <span className="size-1.5 rounded-full bg-warning" />
                    </span>
                  )}
                  <span data-home-child-title="" className="min-w-0 flex-1 truncate">
                    {child.title}
                  </span>
                  <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                    {childStatus.label}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

export function HomeThreadDock(props: {
  readonly parents: readonly EnvironmentThreadShell[];
  readonly allThreads: readonly EnvironmentThreadShell[];
  readonly activeThreadKey: string | null;
  readonly visualConfig: HomeThreadVisualConfig;
  readonly compact?: boolean | undefined;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
  readonly onContextMenu?:
    | ((
        threadRef: ScopedThreadRef,
        position: { x: number; y: number },
        source: ContextMenuSource,
      ) => void)
    | undefined;
}) {
  if (props.parents.length === 0) return null;
  return (
    <div data-home-thread-dock="" className="mt-1.5 flex flex-col gap-1">
      {props.parents.map((parent) => (
        <HomeThreadDockEntry
          key={`${parent.environmentId}:${parent.id}`}
          parent={parent}
          allThreads={props.allThreads}
          activeThreadKey={props.activeThreadKey}
          visualConfig={props.visualConfig}
          compact={props.compact}
          onOpenThread={props.onOpenThread}
          onContextMenu={props.onContextMenu}
        />
      ))}
    </div>
  );
}
