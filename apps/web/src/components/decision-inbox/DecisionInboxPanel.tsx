import { groupDecisionInboxItems } from "@t3tools/client-runtime/cartridges";
import type {
  DecisionInboxItem,
  DecisionInboxItemKind,
  DecisionInboxUrgency,
  EnvironmentId,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { InboxIcon, TriangleAlertIcon } from "lucide-react";
import { useRef, useState, type KeyboardEvent } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { Alert, AlertAction, AlertDescription } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { Skeleton } from "~/components/ui/skeleton";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { cn } from "~/lib/utils";
import { DECISION_GUARD_LABELS, DecisionCard, type DecisionNotice } from "./DecisionCard";
import {
  DECISION_URGENCIES,
  decisionFailureText,
  decisionKey,
  resolveDecisionSelection,
  type DecisionSelection,
} from "./decisionInbox.logic";
import { useDecisionInboxStore } from "./decisionInboxStore";
import { useRefreshDecisionInbox } from "./useDecisionInbox";

const URGENCY_LABELS = {
  now: msg({ context: "decision urgency" })`Now`,
  today: msg({ context: "decision urgency" })`Today`,
  later: msg({ context: "decision urgency" })`Later`,
} as const;

const KIND_LABELS = {
  decision: msg({ context: "inbox item kind" })`Decision`,
  approval: msg({ context: "inbox item kind" })`Approval`,
  blocked: msg({ context: "inbox item kind" })`Blocked`,
  done: msg({ context: "inbox item kind" })`Done`,
  fyi: msg({ context: "inbox item kind" })`FYI`,
} as const satisfies Record<DecisionInboxItemKind, unknown>;

const isUrgency = (value: unknown): value is DecisionInboxUrgency =>
  DECISION_URGENCIES.some((urgency) => urgency === value);

// Arrow keys already move between these controls' own options or text.
const OWNS_ARROW_KEYS =
  'input, textarea, select, [contenteditable="true"], [role="radio"], [data-slot="toggle-group"]';

export function DecisionInboxPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly onPullIntoChat: (text: string) => void;
}) {
  const { environmentId, onPullIntoChat } = props;
  const gt = useGT();
  const messages = useMessages();
  const snapshot = useDecisionInboxStore((state) => state.byEnvironment[environmentId]);
  const refresh = useRefreshDecisionInbox();
  const rootRef = useRef<HTMLDivElement>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [chosen, setChosen] = useState<DecisionSelection | null>(null);
  const [notice, setNotice] = useState<DecisionNotice | null>(null);

  const response = snapshot?.response ?? null;
  const groups = groupDecisionInboxItems(response?.items ?? []);
  const selection = resolveDecisionSelection(groups, chosen);
  const items = selection === null ? [] : groups[selection.urgency];

  const reload = async () => {
    setRefreshing(true);
    await refresh(environmentId);
    setRefreshing(false);
  };
  const choose = (urgency: DecisionInboxUrgency, index: number) => {
    const item = groups[urgency][index];
    if (item === undefined) return;
    setNotice(null);
    setChosen({ urgency, key: decisionKey(item), index });
  };
  const step = (direction: 1 | -1) => {
    if (selection === null) return;
    // The pressed arrow button leaves with its card, and the arrow keys need focus in the panel.
    rootRef.current?.focus({ preventScroll: true });
    choose(selection.urgency, selection.index + direction);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if ((event.target as Element).closest(OWNS_ARROW_KEYS)) return;
    event.preventDefault();
    step(event.key === "ArrowRight" ? 1 : -1);
  };

  const refreshButton = (
    <Button
      variant="ghost-muted"
      size="icon-xs"
      aria-label={gt`Refresh inbox`}
      disabled={refreshing}
      onClick={() => void reload()}
    >
      <RefreshIcon refreshing={refreshing} />
    </Button>
  );

  if (response === null) {
    if (snapshot === undefined) return <DecisionInboxSkeleton />;
    return (
      <Empty size="compact">
        <EmptyMedia variant="icon">
          <TriangleAlertIcon />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>
            <T>Can't load the inbox</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>Decisions may still be waiting on you.</T>
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button size="sm" variant="outline" disabled={refreshing} onClick={() => void reload()}>
            <T>Try again</T>
          </Button>
        </EmptyContent>
      </Empty>
    );
  }

  return (
    <div
      ref={rootRef}
      data-decision-inbox
      data-workspace-focus-default
      role="region"
      aria-label={gt`Decision inbox`}
      tabIndex={0}
      onKeyDown={onKeyDown}
      className="flex min-h-0 flex-1 flex-col outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2">
        <ToggleGroup
          aria-label={gt`Decision urgency`}
          value={selection === null ? [] : [selection.urgency]}
          onValueChange={(next) => {
            if (isUrgency(next[0])) choose(next[0], 0);
          }}
        >
          {DECISION_URGENCIES.map((urgency) => (
            <Toggle key={urgency} value={urgency} disabled={groups[urgency].length === 0}>
              {messages(URGENCY_LABELS[urgency])}
              <span className="tabular-nums opacity-70">{groups[urgency].length}</span>
            </Toggle>
          ))}
        </ToggleGroup>
        {refreshButton}
      </div>

      {snapshot?.failure ? (
        <div className="shrink-0 px-4 pt-3">
          <Alert variant="warning" size="compact">
            <TriangleAlertIcon />
            <AlertDescription>
              {response.observedAt ? (
                <T>
                  Can't refresh the inbox. Last read{" "}
                  <Var>
                    <RelativeTime timestamp={response.observedAt} />
                  </Var>
                  .
                </T>
              ) : (
                <T>Can't refresh the inbox. This list may be out of date.</T>
              )}
            </AlertDescription>
            <AlertAction>
              <Button
                size="xs"
                variant="warning-outline"
                disabled={refreshing}
                onClick={() => void reload()}
              >
                <T>Try again</T>
              </Button>
            </AlertAction>
          </Alert>
        </div>
      ) : null}

      {notice ? (
        <div className="shrink-0 px-4 pt-3">
          <Alert
            size="compact"
            variant={notice.kind === "failure" ? "warning" : "success"}
            role={notice.kind === "failure" ? "alert" : "status"}
          >
            <AlertDescription>
              {notice.kind === "failure"
                ? decisionFailureText(notice.failure, messages)
                : notice.kind === "answered"
                  ? gt`Answer signed.`
                  : gt`Moved to Later. It is still unanswered.`}
            </AlertDescription>
          </Alert>
        </div>
      ) : null}

      {selection === null ? (
        <Empty size="compact">
          <EmptyMedia variant="icon">
            <InboxIcon />
          </EmptyMedia>
          <EmptyHeader>
            <EmptyTitle>
              {snapshot?.failure ? (
                <T>No decisions in the last read</T>
              ) : (
                <T>No decisions waiting</T>
              )}
            </EmptyTitle>
          </EmptyHeader>
        </Empty>
      ) : (
        <>
          {items.length > 1 ? (
            <ul className="flex max-h-44 shrink-0 flex-col overflow-y-auto border-b border-border p-1.5">
              {items.map((item, index) => (
                <li key={decisionKey(item)}>
                  <DecisionRow
                    item={item}
                    selected={index === selection.index}
                    onSelect={() => choose(selection.urgency, index)}
                  />
                </li>
              ))}
            </ul>
          ) : null}
          <DecisionCard
            key={selection.key}
            environmentId={environmentId}
            item={selection.item}
            index={selection.index}
            count={items.length}
            onStep={step}
            onNotice={setNotice}
            onPullIntoChat={onPullIntoChat}
          />
        </>
      )}
    </div>
  );
}

function DecisionRow(props: {
  readonly item: DecisionInboxItem;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const { item, selected, onSelect } = props;
  const messages = useMessages();
  return (
    <button
      type="button"
      aria-current={selected ? "true" : undefined}
      onClick={onSelect}
      className={cn(
        "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        selected ? "bg-accent" : "hover:bg-accent/50",
      )}
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-sm text-foreground">{item.title}</span>
        <span className="truncate text-xs text-muted-foreground">
          {item.project}
          {" · "}
          <RelativeTime timestamp={item.createdAt} />
        </span>
      </span>
      <Badge variant={item.guard ? "error" : "secondary"}>
        {item.badgeLabel ??
          messages(item.guard ? DECISION_GUARD_LABELS[item.guard.class] : KIND_LABELS[item.kind])}
      </Badge>
    </button>
  );
}

function DecisionInboxSkeleton() {
  const gt = useGT();
  return (
    <div role="status" aria-label={gt`Loading inbox`} className="flex flex-col gap-4 p-4">
      <Skeleton className="h-7 w-48" />
      <Skeleton className="h-5 w-3/4" />
      <Skeleton shape="card" className="h-20 w-full" />
      <Skeleton shape="card" className="h-14 w-full" />
      <Skeleton shape="card" className="h-14 w-full" />
    </div>
  );
}
