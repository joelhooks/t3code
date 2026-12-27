import {
  buildDecisionInboxQueue,
  decisionDisplayText,
  decisionOriginLabel,
  decisionItemKey,
  resolveDecisionQueueSelection,
  type DecisionInboxSection,
  type DecisionInboxWaitingGroup,
} from "@t3tools/client-runtime/cartridges";
import type { DecisionInboxItem } from "@t3tools/contracts/decisionInbox";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { CheckCircle2Icon, ChevronDownIcon, InboxIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { Alert, AlertAction, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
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
import { Spinner } from "~/components/ui/spinner";
import { toastManager } from "~/components/ui/toast";
import { useHomeThread } from "~/lib/homeThread";
import { cn } from "~/lib/utils";
import { DecisionCard, type DecisionNotice } from "./DecisionCard";
import { decisionFailureText, decisionSettledLabel } from "./decisionInbox.logic";
import {
  clearMissingDecisionInboxNotice,
  setDecisionSelection,
  setDecisionWaitingExpanded,
  useActiveDecisionSideChatStatusForItem,
  useDecisionInboxStore,
} from "./decisionInboxStore";
import { useRefreshDecisionInbox } from "./useDecisionInbox";
import { useDecisionSideChat } from "./useDecisionSideChat";

// Arrow keys already move between these controls' own options or text.
const OWNS_ARROW_KEYS = 'input, textarea, select, [contenteditable="true"], [role="radio"]';

export function DecisionInboxPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly homeThreadRef?: ScopedThreadRef | null | undefined;
  readonly homeLabel?: string | undefined;
  readonly onPullIntoChat: (text: string) => void;
}) {
  const { environmentId, homeThreadRef = null, homeLabel, onPullIntoChat } = props;
  const gt = useGT();
  const messages = useMessages();
  const { visualConfig: homeVisualConfig } = useHomeThread();
  const sideChat = useDecisionSideChat({
    environmentId,
    homeThreadRef,
    onFallbackPullIntoChat: onPullIntoChat,
  });
  const snapshot = useDecisionInboxStore((state) => state.byEnvironment[environmentId]);
  const chosen = useDecisionInboxStore(
    (state) => state.selectedByEnvironment[environmentId] ?? null,
  );
  const waitingExpanded = useDecisionInboxStore(
    (state) => state.waitingExpandedByEnvironment[environmentId] ?? false,
  );
  const pendingDeepLinkItem = useDecisionInboxStore(
    (state) => state.pendingItemByEnvironment[environmentId] ?? null,
  );
  const missingItemNoticeId = useDecisionInboxStore(
    (state) => state.missingItemNoticeByEnvironment[environmentId] ?? null,
  );
  const refresh = useRefreshDecisionInbox();
  const rootRef = useRef<HTMLDivElement>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<DecisionNotice | null>(null);
  const refreshedPendingIdRef = useRef<number | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes the inbox when a deep link requests an item not yet in the current snapshot
  useEffect(() => {
    if (pendingDeepLinkItem === null || refreshedPendingIdRef.current === pendingDeepLinkItem.id) {
      return;
    }
    refreshedPendingIdRef.current = pendingDeepLinkItem.id;
    void refresh(environmentId);
  }, [environmentId, pendingDeepLinkItem, refresh]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- surfaces a one-shot toast when a linked decision is no longer waiting in the inbox
  useEffect(() => {
    if (missingItemNoticeId === null) return;
    clearMissingDecisionInboxNotice(environmentId, missingItemNoticeId);
    toastManager.add({
      type: "info",
      title: gt`Decision is no longer waiting`,
    });
  }, [environmentId, gt, missingItemNoticeId]);

  const response = snapshot?.response ?? null;
  const queue = buildDecisionInboxQueue(response?.items ?? []);
  const selection = resolveDecisionQueueSelection(queue, chosen, { fallbackToFirstUrgent: true });
  const sectionItems = selection?.items ?? [];
  const resolvedHomeLabel = homeLabel?.trim() || homeVisualConfig.label || gt`Home`;
  const hasAnyItems = queue.urgent.length > 0 || queue.waiting.length > 0;

  const reload = async () => {
    setRefreshing(true);
    await refresh(environmentId);
    setRefreshing(false);
  };
  const choose = (section: DecisionInboxSection, item: DecisionInboxItem) => {
    const list = section === "urgent" ? queue.urgent : queue.waiting;
    const itemKey = decisionItemKey(item);
    const index = list.findIndex((candidate) => decisionItemKey(candidate) === itemKey);
    if (index === -1) return;
    setNotice(null);
    setDecisionSelection(environmentId, { section, key: itemKey, index });
  };
  const step = (direction: 1 | -1) => {
    if (selection === null) return;
    const nextItem = sectionItems[selection.index + direction];
    if (nextItem === undefined) return;
    // The pressed arrow button leaves with its card, and the arrow keys need focus in the panel.
    rootRef.current?.focus({ preventScroll: true });
    choose(selection.section, nextItem);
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

  const waitingSummary = gt`${plural(
    { count: queue.waiting.length },
    {
      one: part`${{ count: queue.waiting.length }} lower-priority item`,
      other: part`${{ count: queue.waiting.length }} lower-priority items`,
    },
  )}`;

  const noticeText =
    notice === null
      ? null
      : notice.kind === "failure"
        ? decisionFailureText(notice.failure, messages)
        : notice.kind === "answered"
          ? decisionSettledLabel(notice.settlement, messages)
          : gt`Moved to Waiting`;

  const waitingGroupTitle = (group: DecisionInboxWaitingGroup): string => {
    if (group.kind === "named" && group.name) return group.name;
    if (group.kind === "deferred") return gt`Deferred`;
    return gt`Other`;
  };

  return (
    <div
      ref={rootRef}
      data-decision-inbox
      data-workspace-focus-default
      role="region"
      aria-label={gt`Decision inbox`}
      tabIndex={0}
      onKeyDown={onKeyDown}
      className="@container/decision-inbox flex min-h-0 flex-1 flex-col outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2">
        <div className="flex min-w-0 items-center gap-2 text-xs font-medium">
          {queue.urgent.length > 0 ? (
            <>
              <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning" />
              <span className="truncate text-warning">
                <T>Urgent</T>
              </span>
              <span className="tabular-nums text-muted-foreground">{queue.urgent.length}</span>
            </>
          ) : (
            <span className="truncate text-muted-foreground">
              <T>Inbox</T>
            </span>
          )}
        </div>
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

      {notice && noticeText ? (
        <div className="shrink-0 px-4 pt-3">
          <Alert
            size="compact"
            variant={notice.kind === "failure" ? "warning" : "success"}
            role={notice.kind === "failure" ? "alert" : "status"}
          >
            <AlertDescription>{noticeText}</AlertDescription>
          </Alert>
        </div>
      ) : null}

      {!hasAnyItems ? (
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
        <div className="flex min-h-0 flex-1 flex-col @[680px]/decision-inbox:flex-row">
          <aside
            aria-label={gt`Decision queue`}
            className={cn(
              "flex shrink-0 flex-col overflow-y-auto border-b border-border @[680px]/decision-inbox:w-72 @[680px]/decision-inbox:max-h-none @[680px]/decision-inbox:border-r @[680px]/decision-inbox:border-b-0",
              selection !== null && "max-h-[45%]",
            )}
          >
            {queue.urgent.length > 0 ? (
              <section data-decision-urgent-section className="flex flex-col p-2">
                <div className="flex items-center gap-1.5 px-2 pb-1 text-2xs font-semibold tracking-wide uppercase text-warning">
                  <span>
                    <T>Urgent</T>
                  </span>
                  <span aria-hidden>·</span>
                  <span className="tabular-nums">{queue.urgent.length}</span>
                </div>
                <ul className="flex flex-col gap-0.5">
                  {queue.urgent.map((item) => (
                    <li key={decisionItemKey(item)}>
                      <DecisionRow
                        environmentId={environmentId}
                        item={item}
                        urgent
                        selected={
                          selection?.section === "urgent" && selection.key === decisionItemKey(item)
                        }
                        onSelect={() => choose("urgent", item)}
                      />
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            {queue.waiting.length > 0 ? (
              <Collapsible
                open={waitingExpanded}
                onOpenChange={(open) => setDecisionWaitingExpanded(environmentId, open)}
              >
                <div
                  data-decision-waiting-section
                  className={cn(queue.urgent.length > 0 && "border-t border-border")}
                >
                  <CollapsibleTrigger
                    data-decision-waiting-toggle
                    className="flex w-full items-center justify-between gap-2 px-4 py-2 text-left @[680px]/decision-inbox:py-2.5 transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  >
                    <span className="flex min-w-0 flex-col">
                      <span className="text-xs font-semibold text-foreground">
                        <T>Waiting</T>
                      </span>
                      <span className="truncate text-xs text-muted-foreground">
                        {waitingSummary}
                      </span>
                    </span>
                    <ChevronDownIcon
                      aria-hidden
                      className={cn(
                        "size-4 shrink-0 text-muted-foreground transition-transform",
                        !waitingExpanded && "-rotate-90",
                      )}
                    />
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    <div className="flex flex-col gap-3 px-2 pt-1 pb-3">
                      {queue.waitingGroups.map((group) => (
                        <section key={group.key} data-decision-waiting-group={group.key}>
                          <div className="flex items-center justify-between gap-2 px-2 pb-1 text-2xs font-medium text-muted-foreground">
                            <span className="truncate">{waitingGroupTitle(group)}</span>
                            <span className="shrink-0 tabular-nums">{group.items.length}</span>
                          </div>
                          <ul className="flex flex-col gap-0.5">
                            {group.items.map((item) => (
                              <li key={decisionItemKey(item)}>
                                <DecisionRow
                                  environmentId={environmentId}
                                  item={item}
                                  urgent={false}
                                  selected={
                                    selection?.section === "waiting" &&
                                    selection.key === decisionItemKey(item)
                                  }
                                  onSelect={() => choose("waiting", item)}
                                />
                              </li>
                            ))}
                          </ul>
                        </section>
                      ))}
                    </div>
                  </CollapsiblePanel>
                </div>
              </Collapsible>
            ) : null}
          </aside>

          {selection === null ? (
            <div
              data-decision-caught-up
              className="flex min-h-0 flex-1 items-center justify-center"
            >
              <Empty size="compact">
                <EmptyMedia variant="icon">
                  <CheckCircle2Icon />
                </EmptyMedia>
                <EmptyHeader>
                  <EmptyTitle>
                    <T>All caught up</T>
                  </EmptyTitle>
                  <EmptyDescription>
                    <T>No urgent decisions waiting.</T>
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            </div>
          ) : (
            <DecisionCard
              key={selection.key}
              environmentId={environmentId}
              selection={selection}
              homeLabel={resolvedHomeLabel}
              startingSideChat={sideChat.startingItemKey === selection.key}
              sendingNote={sideChat.sendingNoteItemKey === selection.key}
              onStep={step}
              onNotice={setNotice}
              onAskHome={() => void sideChat.openOrAsk(selection.item)}
              onSendNote={(note) => sideChat.sendNote(selection.item, note)}
            />
          )}
        </div>
      )}
    </div>
  );
}

function DecisionRow(props: {
  readonly environmentId: EnvironmentId;
  readonly item: DecisionInboxItem;
  readonly urgent: boolean;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const { environmentId, item, urgent, selected, onSelect } = props;
  const gt = useGT();
  const { link: activeSideChat, activity: sideChatActivity } =
    useActiveDecisionSideChatStatusForItem(environmentId, item);
  const originLabel = decisionOriginLabel(item);
  return (
    <button
      type="button"
      aria-current={selected ? "true" : undefined}
      onClick={onSelect}
      className={cn(
        "flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-md px-2.5 py-1.5 text-left @[680px]/decision-inbox:py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        selected ? "bg-accent" : "hover:bg-accent/50",
      )}
    >
      {urgent ? (
        <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-warning" />
      ) : null}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="line-clamp-2 text-sm leading-snug font-medium wrap-anywhere text-foreground">
          {decisionDisplayText(item.title)}
        </span>
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <span className="min-w-0 truncate">
            {originLabel}
            {" · "}
            <RelativeTime timestamp={item.createdAt} />
          </span>
          {activeSideChat !== null && sideChatActivity === "working" ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-2xs font-medium text-primary">
              <Spinner size="xs" />
              {gt`Working…`}
            </span>
          ) : activeSideChat !== null && sideChatActivity === "replied" ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/10 px-1.5 py-0.5 text-2xs font-medium text-primary">
              <span aria-hidden className="size-1.5 rounded-full bg-warning" />
              {gt`New reply`}
            </span>
          ) : item.snoozeReason === "investigating" ? (
            <span className="inline-flex shrink-0 items-center rounded-full bg-muted px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
              {gt`Investigating`}
            </span>
          ) : null}
        </span>
      </span>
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
