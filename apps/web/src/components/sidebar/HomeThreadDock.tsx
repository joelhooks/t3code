import type { ContextMenuSource, ScopedThreadRef } from "@t3tools/contracts";
import {
  formatHomeDockSummary,
  formatHomeTrayBadgeLabel,
  homeThreadChildren,
  orderHomeThreadChildren,
  summarizeHomeDockStatus,
  type HomeThreadVisualConfig,
} from "@t3tools/client-runtime/cartridges";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  resolveThreadListStatus,
  resolveThreadRequest,
} from "@t3tools/client-runtime/state/thread-status";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, HomeIcon } from "lucide-react";
import { useState, type MouseEvent as ReactMouseEvent } from "react";

import { contextMenuSourceOf } from "~/contextMenuSource";
import { resolveHomeDisplayLabel, useHomeSummary } from "../../lib/homeThread";
import { cn } from "../../lib/utils";

export function HomeThreadIcon(props: {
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
  return <HomeIcon aria-hidden="true" className={cn("size-4 shrink-0", props.className)} />;
}

function childStatusDotClass(child: EnvironmentThreadShell): string {
  if (resolveThreadRequest(child) !== null) return "bg-warning";
  const status = resolveThreadListStatus(child);
  if (status === "working" || status === "preparing" || status === "waiting") {
    return "bg-success";
  }
  return "bg-muted-foreground/45";
}

function HomeThreadDockEntry(props: {
  readonly parent: EnvironmentThreadShell;
  readonly allThreads: readonly EnvironmentThreadShell[];
  readonly activeThreadKey: string | null;
  readonly visualConfig: HomeThreadVisualConfig;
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

  const parentRef = scopeThreadRef(props.parent.environmentId, props.parent.id);
  const parentKey = scopedThreadKey(parentRef);
  const isActive = props.activeThreadKey === parentKey;

  const children = orderHomeThreadChildren(homeThreadChildren(props.parent, props.allThreads));
  const statusSummary = summarizeHomeDockStatus(props.parent, children);
  const serverSummary = useHomeSummary(props.parent.environmentId);
  const summaryLine = formatHomeDockSummary(
    {
      serverSummary,
      parent: props.parent,
      children,
    },
    m,
  );
  const trayLabel = formatHomeTrayBadgeLabel(statusSummary, m);
  const displayLabel = resolveHomeDisplayLabel(props.parent, props.visualConfig);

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
      data-thread-item={parentKey}
      className={cn(
        "rounded-xl border px-3 py-2.5 opacity-100 transition-colors",
        isActive
          ? "border-sidebar-border bg-sidebar-row-active text-foreground"
          : "border-sidebar-border/80 bg-sidebar-control-surface/55 text-foreground hover:bg-sidebar-row-hover",
      )}
      onContextMenu={handleContextMenu}
    >
      <div className="flex min-w-0 items-center gap-2 opacity-100">
        <button
          type="button"
          onClick={() => props.onOpenThread(parentRef)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-sm text-left opacity-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-sidebar-border/80 bg-sidebar text-foreground">
            <HomeThreadIcon config={props.visualConfig} className="size-5 shrink-0" />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-sm font-semibold leading-tight text-foreground">
                {displayLabel}
              </span>
              {statusSummary.tone === "attention" ? (
                <span
                  data-home-status-dot="attention"
                  aria-label={gt`Needs attention`}
                  className="size-2 shrink-0 rounded-full bg-warning"
                />
              ) : statusSummary.tone === "working" ? (
                <span
                  data-home-status-dot="working"
                  aria-label={gt`Working`}
                  className="size-2 shrink-0 rounded-full bg-success"
                />
              ) : null}
            </span>
            <span
              data-home-summary=""
              className="line-clamp-2 text-xs leading-snug text-muted-foreground"
            >
              {summaryLine}
            </span>
          </span>
        </button>

        {trayLabel !== null ? (
          <button
            type="button"
            data-home-tray-toggle=""
            aria-expanded={expanded}
            aria-label={expanded ? gt`Collapse Home agents` : gt`Expand Home agents`}
            onClick={() => setExpanded((current) => !current)}
            className={cn(
              "inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-sidebar-border/80 px-2 py-1 text-2xs font-medium leading-none transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              statusSummary.pendingCount > 0
                ? "bg-warning-surface text-warning-foreground hover:bg-warning/20"
                : statusSummary.runningCount > 0
                  ? "bg-success/15 text-success-foreground hover:bg-success/25"
                  : "bg-sidebar text-muted-foreground hover:text-foreground",
            )}
          >
            <span>{trayLabel}</span>
            {expanded ? (
              <ChevronDownIcon className="size-3 shrink-0" aria-hidden="true" />
            ) : (
              <ChevronRightIcon className="size-3 shrink-0" aria-hidden="true" />
            )}
          </button>
        ) : null}
      </div>

      {expanded && children.length > 0 ? (
        <ul
          data-home-thread-tray=""
          aria-label={gt`Home agents`}
          className="mt-2.5 flex max-h-48 flex-col gap-0.5 overflow-y-auto border-t border-sidebar-border/70 pt-2"
        >
          {children.map((child) => {
            const childRef = scopeThreadRef(child.environmentId, child.id);
            const childKey = scopedThreadKey(childRef);
            const childActive = props.activeThreadKey === childKey;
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
                  <span
                    aria-hidden="true"
                    className={cn("size-1.5 shrink-0 rounded-full", childStatusDotClass(child))}
                  />
                  <span className="truncate">{child.title}</span>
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
          onOpenThread={props.onOpenThread}
          onContextMenu={props.onContextMenu}
        />
      ))}
    </div>
  );
}
