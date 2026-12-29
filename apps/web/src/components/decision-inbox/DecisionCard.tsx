import {
  buildDecisionInboxQueue,
  canConfirmDecision,
  classifyDecisionInboxFailure,
  decisionAfterInSection,
  decisionDraftStoreKey,
  decisionUndoAtom,
  offerDecisionUndo,
  inlineDecisionStatus,
  resolveInlineDecision,
  type DecisionItemRef,
  decisionAnswerSummaryLabel,
  decisionItemKey,
  decisionNoteSend,
  type DecisionNoteSend,
  editDecisionNote,
  prepareDecisionAnswerRequest,
  resolveDecisionAction,
  resolveDecisionAnswerDraft,
  resolveDecisionQueueSelection,
  DECISION_PREVIEW_LINES,
  decisionContextKind,
  decisionDisplayText,
  decisionOriginLabel,
  decisionPreviewLabel,
  decisionRiskBadge,
  type DecisionAnswerDraft,
  type DecisionInboxFailure,
  type DecisionQueueSelection,
} from "@t3tools/client-runtime/cartridges";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type {
  DecisionInboxChoice,
  DecisionInboxRowGroup,
  DecisionInboxSettlement,
} from "@t3tools/contracts/decisionInbox";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { formatDayShort } from "@t3tools/shared/usageFormat";
import { T, useGT, useLocale, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  MessageSquareIcon,
} from "lucide-react";
import { use, useId, useState } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { RelativeTime } from "~/components/RelativeTime";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Radio, RadioGroup } from "~/components/ui/radio-group";
import { Spinner } from "~/components/ui/spinner";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { usePrimarySettings } from "~/hooks/useSettings";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { useEnvironmentConnected } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatUpcomingTimestamp } from "~/timestampFormat";
import { decisionFailureText, decisionSettledLabel } from "./decisionInbox.logic";
import {
  clearDecisionDraftNote,
  useLiveDecisionInboxSync,
  getOrCreateDecisionSubmissionKey,
  markDecisionReopened,
  markDecisionSettled,
  markDecisionSleepingForInvestigation,
  saveDecisionDraft,
  selectDecisionItem,
  setDecisionSelection,
  setDecisionSubmission,
  useActiveDecisionSideChatStatusForItem,
  useDecisionInboxStore,
} from "./decisionInboxStore";
import { decisionInboxCommands, useRefreshDecisionInbox } from "./useDecisionInbox";
import type { DecisionSideChatNoteResult } from "./useDecisionSideChat";

export type DecisionNotice =
  | { readonly kind: "answered"; readonly settlement: DecisionInboxSettlement }
  | { readonly kind: "deferred" }
  | { readonly kind: "failure"; readonly failure: DecisionInboxFailure };

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/u;

function remainingDecisionUndoMs(undoUntil: string | undefined): number | null {
  if (!undoUntil) return null;
  const undoUntilMs = Date.parse(undoUntil);
  if (!Number.isFinite(undoUntilMs)) return null;
  const remaining = undoUntilMs - Date.now();
  return remaining > 500 ? remaining : null;
}

function useDueLabel(dueBy: string | undefined): string | null {
  const locale = useLocale();
  const messages = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  if (!dueBy) return null;
  // A bare date has no zone, so reading it as an instant can show the day before.
  if (DATE_ONLY.test(dueBy)) return formatDayShort(dueBy, locale);
  return formatUpcomingTimestamp(dueBy, timestampFormat, undefined, undefined, messages) || dueBy;
}

export function InlineDecisionCard({
  thread,
  decision,
  visibility,
  canOperate,
}: {
  readonly thread: ScopedThreadRef;
  readonly decision: DecisionItemRef;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly canOperate: boolean;
}) {
  const live = useLiveDecisionInboxSync(thread.environmentId);
  const connected = useEnvironmentConnected(thread.environmentId);
  const state = resolveInlineDecision(
    connected ? live : { status: "pending" },
    decision,
    visibility,
  );
  const storeKey = decisionDraftStoreKey(thread.environmentId, decision);
  const undo = useAtomValue(decisionUndoAtom(storeKey));
  const navigate = useNavigate();
  const m = useMessages();
  const gt = useGT();
  return (
    <div className="my-2 overflow-hidden rounded-xl border border-border bg-card">
      {state.kind === "ordinary" ? (
        <DecisionCard
          key={storeKey}
          environmentId={thread.environmentId}
          threadId={thread.threadId}
          canOperateThread={canOperate}
          selection={state.selection}
          onNotice={(notice) => {
            if (notice?.kind === "failure")
              toastManager.add({ type: "warning", title: decisionFailureText(notice.failure, m) });
          }}
        />
      ) : state.kind === "guarded" || state.kind === "inherited" ? (
        <article className="flex flex-col items-start gap-3 p-4">
          <div className="flex flex-wrap items-center gap-2">
            {state.kind === "guarded" ? <Badge variant="error">{m(state.badge)}</Badge> : null}
            <span className="text-xs text-muted-foreground">
              {m(inlineDecisionStatus(state.status))}
            </span>
          </div>
          <h3 className="text-base font-semibold wrap-anywhere">{state.title}</h3>
          {state.kind === "guarded" ? (
            <pre
              aria-label={gt`Exact terms`}
              className="w-full rounded-lg bg-code p-3 text-sm whitespace-pre-wrap wrap-anywhere"
            >
              {state.specifics}
            </pre>
          ) : null}
          <Button
            size="sm"
            onClick={() =>
              void navigate({
                to: "/inbox/$environmentId/$itemId",
                params: { environmentId: thread.environmentId, itemId: state.key },
              })
            }
          >{gt`Open in Inbox`}</Button>
        </article>
      ) : (
        <div
          role="status"
          className="flex items-center justify-between gap-3 px-4 py-3 text-sm text-muted-foreground"
        >
          <span className="flex min-w-0 items-center gap-2">
            {state.kind === "answered" ? (
              <span className="truncate font-medium text-foreground">{state.title}</span>
            ) : null}
            <span className="shrink-0">
              {undo ? gt`Answered` : m(inlineDecisionStatus(state.kind))}
            </span>
          </span>
          {undo ? <Button size="sm" variant="outline" onClick={undo.run}>{gt`Undo`}</Button> : null}
        </div>
      )}
    </div>
  );
}

export function DecisionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly selection: DecisionQueueSelection;
  readonly threadId?: ThreadId;
  readonly canOperateThread?: boolean;
  readonly homeLabel?: string;
  readonly startingSideChat?: boolean;
  readonly sendingNote?: boolean;
  readonly onStep?: (direction: 1 | -1) => void;
  readonly onNotice: (notice: DecisionNotice | null) => void;
  readonly onAskHome?: () => void;
  readonly onSendNote?: (note: DecisionNoteSend) => Promise<DecisionSideChatNoteResult>;
}) {
  const {
    environmentId,
    selection,
    homeLabel = "",
    threadId,
    startingSideChat = false,
    sendingNote = false,
    onStep,
    onNotice,
    onAskHome,
    onSendNote,
  } = props;
  const { item, index } = selection;
  const count = selection.items.length;
  const gt = useGT();
  const messages = useMessages();
  const dueLabel = useDueLabel(item.dueBy);
  const canOperate =
    useEnvironmentScope(environmentId, AuthOrchestrationOperateScope) &&
    props.canOperateThread !== false;
  const registry = use(RegistryContext);
  const answer = useAtomCommand(decisionInboxCommands.answer, { reportFailure: false });
  const defer = useAtomCommand(decisionInboxCommands.defer, { reportFailure: false });
  const undo = useAtomCommand(decisionInboxCommands.undo, { reportFailure: false });
  const sleep = useAtomCommand(decisionInboxCommands.sleep, { reportFailure: false });
  const refresh = useRefreshDecisionInbox();
  const { link: activeSideChat, activity: sideChatActivity } =
    useActiveDecisionSideChatStatusForItem(environmentId, item);
  const hasActiveSideChat = activeSideChat !== null;

  const draftKey = decisionDraftStoreKey(environmentId, item);
  const savedDraft = useDecisionInboxStore((state) => state.drafts[draftKey]);
  const submission = useDecisionInboxStore((state) => state.submissions[draftKey]);
  const draft = resolveDecisionAnswerDraft(item, savedDraft);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const contextExpanded = expandedKey === draft.terms;

  const updateDraft = (patch: Partial<DecisionAnswerDraft>) =>
    saveDecisionDraft(draftKey, { ...draft, ...patch });

  const submitting = submission?.tag === "submitting";
  const pendingAction = submission?.tag === "submitting" ? submission.action : null;
  const locked = submitting || !canOperate;
  const context = decisionContextKind(item);
  const originLabel = decisionOriginLabel(item);

  const fail = (failure: DecisionInboxFailure) => {
    // Confirming again needs a fresh choice against the terms that are on screen then.
    if (failure === "specifics-changed" || failure === "rejected") updateDraft({ terms: "" });
    setDecisionSubmission(draftKey, { tag: "failed", failure });
    onNotice({ kind: "failure", failure });
  };

  const undoAnswer = async (undoSubmissionKey: string) => {
    const undoResult = await undo({
      environmentId,
      input: { itemId: item.itemId, project: item.project, submissionKey: undoSubmissionKey },
    });
    if (undoResult._tag === "Failure") {
      if (isAtomCommandInterrupted(undoResult)) return;
      const failure = classifyDecisionInboxFailure(squashAtomCommandFailure(undoResult));
      toastManager.add({
        type: "warning",
        title: failure === "closed" ? gt`Too late to undo` : gt`Couldn't undo answer`,
      });
      await refresh(environmentId);
      return;
    }
    setDecisionSubmission(draftKey, null);
    onNotice(null);
    markDecisionReopened(environmentId, item);
    selectDecisionItem(environmentId, { ...item, status: "open" });
    toastManager.add({
      type: "success",
      title: gt`Answer undone`,
    });
    await refresh(environmentId);
  };

  const confirm = async () => {
    if (locked || useDecisionInboxStore.getState().submissions[draftKey]?.tag === "submitting")
      return;
    setDecisionSubmission(draftKey, { tag: "submitting", action: "answer" });
    onNotice(null);
    const submissionKey = getOrCreateDecisionSubmissionKey(draftKey);
    const prepared = await prepareDecisionAnswerRequest(item, draft, {
      submissionKey,
      ...(threadId === undefined ? {} : { threadId }),
    });
    if (!prepared.ok) {
      fail(prepared.reason === "specifics-unreadable" ? "specifics-unreadable" : "rejected");
      return;
    }
    const result = await answer({ environmentId, input: prepared.request });
    if (result._tag === "Success") {
      const settlement: DecisionInboxSettlement = result.value.settlement ?? "admitted";
      const summary = decisionAnswerSummaryLabel(item, draft);
      setDecisionSubmission(draftKey, { tag: "accepted", settlement });
      onNotice({ kind: "answered", settlement });
      saveDecisionDraft(draftKey, null);
      markDecisionSettled(environmentId, item, "answered");

      const resolvedSubmissionKey = result.value.submissionKey ?? submissionKey;
      const remainingUndoMs = remainingDecisionUndoMs(result.value.undoUntil);
      if (resolvedSubmissionKey.length > 0 && remainingUndoMs !== null) {
        const title =
          settlement === "recorded"
            ? summary
              ? gt`Recorded · ${{ option: summary }}`
              : gt`Recorded`
            : summary
              ? gt`Sent · ${{ option: summary }}`
              : gt`Sent`;
        const timeout = Math.min(15_000, remainingUndoMs);
        const onClick = offerDecisionUndo(registry, draftKey, remainingUndoMs, () => {
          toastManager.close(toastId);
          void undoAnswer(resolvedSubmissionKey);
        });
        const toastId = toastManager.add({
          type: "success",
          title,
          timeout,
          actionProps: {
            children: gt`Undo`,
            onClick,
          },
        });
      }
    } else {
      fail(
        isAtomCommandInterrupted(result)
          ? "unconfirmed"
          : classifyDecisionInboxFailure(squashAtomCommandFailure(result)),
      );
    }
    await refresh(environmentId);
  };

  const putOff = async () => {
    const inbox = useDecisionInboxStore.getState();
    const action = resolveDecisionAction(item, "defer", threadId);
    if (locked || action?.action !== "defer" || inbox.submissions[draftKey]?.tag === "submitting")
      return;
    const target = inbox.selectedByEnvironment[environmentId];
    const keepSelected =
      !action.advance &&
      selection.section === "urgent" &&
      resolveDecisionQueueSelection(
        buildDecisionInboxQueue(inbox.byEnvironment[environmentId]?.response?.items ?? []),
        target ?? null,
        { fallbackToFirstUrgent: true },
      )?.key === selection.key;
    setDecisionSubmission(draftKey, { tag: "submitting", action: "defer" });
    onNotice(null);
    const result = await defer({ environmentId, input: action.input });
    if (result._tag === "Success") {
      setDecisionSubmission(draftKey, null);
      onNotice({ kind: "deferred" });
      markDecisionSettled(environmentId, item, "deferred");
      // The same decision moved sections. Keep it open unless the user picked another while we waited.
      if (
        keepSelected &&
        useDecisionInboxStore.getState().selectedByEnvironment[environmentId] === target
      ) {
        selectDecisionItem(environmentId, { ...item, status: "deferred" });
      }
    } else {
      fail(
        isAtomCommandInterrupted(result)
          ? "unconfirmed"
          : classifyDecisionInboxFailure(squashAtomCommandFailure(result)),
      );
    }
    await refresh(environmentId);
  };

  const sendQuickNote = async () => {
    const trimmed = draft.note.trim();
    if (!onSendNote || locked || sendingNote || trimmed.length === 0) return;
    onNotice(null);
    const sent = await onSendNote(decisionNoteSend(draft));
    if (!sent.ok) {
      if (sent.reason !== "empty" && sent.reason !== "busy") {
        toastManager.add({
          type: "warning",
          title: gt`Couldn't send note to chat`,
        });
      }
      return;
    }

    clearDecisionDraftNote(draftKey);
    const next = decisionAfterInSection(selection);
    const advanceSelection = () => {
      if (next !== null) {
        setDecisionSelection(environmentId, {
          section: selection.section,
          key: decisionItemKey(next),
          index: selection.index,
        });
      }
    };

    const wasAlreadyDeferred = item.status === "deferred";
    if (
      wasAlreadyDeferred &&
      item.snoozeReason === "investigating" &&
      item.sideChatRef?.environmentId === environmentId &&
      item.sideChatRef.threadId === sent.threadId
    ) {
      toastManager.add({
        type: "success",
        title: gt`Note sent to chat`,
      });
      advanceSelection();
      return;
    }

    const sleepResult = await sleep({
      environmentId,
      input: {
        itemId: item.itemId,
        project: item.project,
        sideChatRef: { environmentId, threadId: sent.threadId },
      },
    });
    let usedSleep = sleepResult._tag === "Success";
    let result: typeof sleepResult | Awaited<ReturnType<typeof defer>> = sleepResult;

    if (
      sleepResult._tag === "Failure" &&
      !isAtomCommandInterrupted(sleepResult) &&
      classifyDecisionInboxFailure(squashAtomCommandFailure(sleepResult)) === "unsupported"
    ) {
      if (wasAlreadyDeferred) {
        toastManager.add({
          type: "success",
          title: gt`Note sent to chat`,
        });
        advanceSelection();
        return;
      }
      usedSleep = false;
      result = await defer({
        environmentId,
        input: { itemId: item.itemId, project: item.project },
      });
    }

    if (result._tag === "Success") {
      if (usedSleep) {
        markDecisionSleepingForInvestigation(environmentId, item, sent.threadId);
      } else {
        markDecisionSettled(environmentId, item, "deferred");
      }
      advanceSelection();
      toastManager.add({
        type: "success",
        title: wasAlreadyDeferred
          ? gt`Note sent to chat`
          : gt`Note sent to chat · Moved to Waiting`,
      });
    } else if (isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "info",
        title: gt`Note sent to chat`,
      });
    } else {
      const failure = classifyDecisionInboxFailure(squashAtomCommandFailure(result));
      if (failure === "closed") {
        markDecisionSettled(environmentId, item, "answered");
        advanceSelection();
        toastManager.add({
          type: "warning",
          title: gt`Note sent to chat · Answered elsewhere first`,
        });
      } else {
        toastManager.add({
          type: "warning",
          title: gt`Note sent to chat · Couldn't move to Waiting`,
        });
      }
    }
    await refresh(environmentId);
  };

  const risk = decisionRiskBadge(item);

  const confirmLabel =
    pendingAction === "answer"
      ? gt`Sending…`
      : submission?.tag === "accepted"
        ? decisionSettledLabel(submission.settlement, messages)
        : gt`Confirm`;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className={cn("min-h-0 flex-1 overflow-y-auto", submitting && "opacity-60")}>
        <article className="flex flex-col gap-3 px-4 py-3">
          <header className="flex flex-col gap-1.5">
            <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
              <span data-decision-origin>{originLabel}</span>
              <span aria-hidden>·</span>
              <RelativeTime timestamp={item.createdAt} />
              {threadId !== undefined && item.status === "deferred" ? (
                <Badge>{gt`Deferred`}</Badge>
              ) : null}
              {item.snoozeReason === "investigating" ? (
                <>
                  <span aria-hidden>·</span>
                  <span data-decision-investigating>
                    <T>Investigating</T>
                  </span>
                </>
              ) : null}
              {item.signed ? (
                <>
                  <span aria-hidden>·</span>
                  <span>
                    <T>Signed</T>
                  </span>
                </>
              ) : null}
              {dueLabel ? (
                <>
                  <span aria-hidden>·</span>
                  <span>{gt`Due ${{ time: dueLabel }}`}</span>
                </>
              ) : null}
            </p>
            <h3 className="text-base leading-snug font-semibold wrap-anywhere text-foreground">
              {decisionDisplayText(item.title)}
            </h3>
            {item.why ? (
              <DecisionPreview key={item.why} field="why" text={decisionDisplayText(item.why)} />
            ) : null}
          </header>

          {risk ? (
            <div className="flex flex-col items-start gap-2">
              <Badge variant="error">{messages(risk)}</Badge>
              {item.guard ? (
                <div className="w-full rounded-lg border border-border bg-code px-3 py-1.5">
                  <DecisionPreview
                    key={item.guard.specifics}
                    field="specifics"
                    text={item.guard.specifics}
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          {item.choices.map((choice) => (
            <DecisionChoice
              key={choice.key}
              choice={choice}
              showLabel={item.choices.length > 1}
              value={draft.values[choice.key] ?? null}
              disabled={locked}
              onChange={(value) =>
                updateDraft({ values: { ...draft.values, [choice.key]: value } })
              }
            />
          ))}

          {item.rows ? (
            <DecisionRows
              group={item.rows}
              selected={draft.rows}
              disabled={locked}
              onChange={(rows) => updateDraft({ rows })}
            />
          ) : null}

          <div className="flex flex-col gap-2">
            <Textarea
              size="sm"
              rows={1}
              aria-label={gt`Note`}
              placeholder={gt`Add note...`}
              value={draft.note}
              disabled={locked || sendingNote}
              onChange={(event) => {
                const input = event.nativeEvent;
                const typed =
                  input.isTrusted &&
                  input instanceof InputEvent &&
                  !input.inputType.startsWith("history");
                updateDraft(
                  editDecisionNote(draft, event.target.value, typed ? "editor" : "unverified"),
                );
              }}
            />
            {onSendNote && draft.note.trim().length > 0 ? (
              <div className="flex items-center justify-end">
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={locked || sendingNote}
                  onClick={() => void sendQuickNote()}
                >
                  {sendingNote ? <Spinner size="xs" /> : <ArrowUpIcon />}
                  <T>Send note</T>
                </Button>
              </div>
            ) : null}
          </div>
          {context ? (
            <Collapsible
              open={contextExpanded}
              onOpenChange={(open) => setExpandedKey(open ? draft.terms : null)}
            >
              <div className="rounded-lg border border-border bg-card/40">
                <CollapsibleTrigger
                  data-decision-context-toggle
                  className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                >
                  <span>
                    {context === "exact-text" ? gt`Read the exact text` : gt`Full context`}
                  </span>
                  <ChevronDownIcon
                    aria-hidden
                    className={cn(
                      "size-3.5 shrink-0 transition-transform",
                      !contextExpanded && "-rotate-90",
                    )}
                  />
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <div
                    data-decision-context-panel
                    className="flex flex-col gap-3 border-t border-border px-3 py-3 text-sm"
                  >
                    {item.statusSummary ? (
                      <p
                        data-decision-status-summary
                        className="rounded-md bg-muted/60 px-2.5 py-1.5 text-xs leading-relaxed wrap-anywhere text-muted-foreground"
                      >
                        {decisionDisplayText(item.statusSummary)}
                      </p>
                    ) : null}
                    {item.facts && item.facts.length > 0 ? (
                      <div
                        data-decision-facts
                        className="overflow-hidden rounded-lg border border-border bg-card/50"
                      >
                        <table className="w-full border-collapse text-xs">
                          <tbody className="divide-y divide-border">
                            {item.facts.map((fact) => (
                              <tr key={`${fact.k}:${fact.v}`}>
                                <th
                                  scope="row"
                                  className="w-1/3 px-3 py-2 text-left align-top font-medium wrap-anywhere text-muted-foreground"
                                >
                                  {decisionDisplayText(fact.k)}
                                </th>
                                <td className="px-3 py-2 align-top wrap-anywhere text-foreground">
                                  {decisionDisplayText(fact.v)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : null}

                    {item.notes && item.notes.length > 0 ? (
                      <section
                        data-decision-notes
                        className="flex flex-col gap-2"
                        aria-label={gt`Notes`}
                      >
                        <h4 className="text-xs font-medium text-muted-foreground">
                          <T>Notes</T>
                        </h4>
                        <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card/50">
                          {item.notes.map((note) => (
                            <div
                              key={`${note.at}:${note.author}:${note.threadId ?? ""}:${note.body}`}
                              className="flex flex-col gap-1 px-3 py-2.5"
                            >
                              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                                <span className="font-medium">
                                  {note.author === "side_chat" ? gt`Side chat` : gt`Update`}
                                </span>
                                <RelativeTime timestamp={note.at} />
                              </div>
                              <p className="text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere text-foreground">
                                {note.body}
                              </p>
                            </div>
                          ))}
                        </div>
                      </section>
                    ) : null}

                    {item.stakes ? (
                      <p className="wrap-anywhere">
                        <span className="font-medium text-foreground">
                          <T>Stakes:</T>
                        </span>{" "}
                        <span className="text-muted-foreground">{item.stakes}</span>
                      </p>
                    ) : null}
                    {item.reversible?.why ? (
                      <p className="w-full text-xs wrap-anywhere text-muted-foreground">
                        {item.reversible.why}
                      </p>
                    ) : null}
                    {item.body.trim() ? (
                      <ChatMarkdown text={item.body} cwd={undefined} className="text-sm" />
                    ) : null}
                    {item.assumes && item.assumes.length > 0 ? (
                      <div className="flex flex-col gap-1 text-xs">
                        <p className="font-medium text-muted-foreground">
                          <T>Assumptions</T>
                        </p>
                        <ul className="list-disc space-y-0.5 ps-4 text-muted-foreground">
                          {item.assumes.map((assumption) => (
                            <li key={assumption} className="wrap-anywhere">
                              {assumption}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    {item.source ? (
                      <p
                        data-decision-source
                        className="text-xs wrap-anywhere text-muted-foreground"
                      >
                        <span className="font-medium text-foreground">
                          <T>Source:</T>
                        </span>{" "}
                        {item.source}
                      </p>
                    ) : null}
                    {item.refs.length > 0 ? (
                      <p data-decision-refs className="text-xs wrap-anywhere text-muted-foreground">
                        <span className="font-medium text-foreground">
                          <T>Refs:</T>
                        </span>{" "}
                        {item.refs.join(", ")}
                      </p>
                    ) : null}
                  </div>
                </CollapsiblePanel>
              </div>
            </Collapsible>
          ) : null}
        </article>
      </div>

      <footer className="flex shrink-0 flex-col gap-2 border-t border-border px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={locked || item.status === "deferred"}
            onClick={() => void putOff()}
          >
            <T context="button, puts a decision off">Later</T>
          </Button>
          {onAskHome ? (
            <Button variant="outline" size="sm" disabled={startingSideChat} onClick={onAskHome}>
              {startingSideChat || sideChatActivity === "working" ? (
                <Spinner size="xs" />
              ) : hasActiveSideChat ? (
                <span
                  aria-hidden
                  className={cn(
                    "size-1.5 rounded-full",
                    sideChatActivity === "replied" ? "bg-warning" : "bg-primary",
                  )}
                />
              ) : (
                <MessageSquareIcon />
              )}
              {hasActiveSideChat
                ? sideChatActivity === "replied"
                  ? gt`New reply`
                  : sideChatActivity === "working"
                    ? gt`Working…`
                    : gt`Open chat`
                : gt`Ask ${{ name: homeLabel }}`}
              {hasActiveSideChat ? <ChevronRightIcon /> : null}
            </Button>
          ) : null}
          <div className="ms-auto">
            <Button
              size="sm"
              disabled={locked || !canConfirmDecision(item, draft)}
              onClick={() => void confirm()}
            >
              {confirmLabel}
            </Button>
          </div>
        </div>
        {!canOperate ? (
          <p className="text-xs text-muted-foreground">
            <T>This connection cannot answer decisions.</T>
          </p>
        ) : null}
        {onStep && count > 1 ? (
          <div className="flex items-center justify-end gap-1 text-xs text-muted-foreground tabular-nums">
            <span>{gt`${{ position: index + 1 }} of ${{ count }}`}</span>
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Previous decision`}
              disabled={index === 0}
              onClick={() => onStep(-1)}
            >
              <ArrowLeftIcon />
            </Button>
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Next decision`}
              disabled={index === count - 1}
              onClick={() => onStep(1)}
            >
              <ArrowRightIcon />
            </Button>
          </div>
        ) : null}
      </footer>
    </div>
  );
}

function DecisionPreview({
  field,
  text,
}: {
  readonly field: keyof typeof DECISION_PREVIEW_LINES;
  readonly text: string;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [lines, setLines] = useState(0);
  const watch = (box: HTMLElement | null) => {
    if (!box) return;
    const measure = () => {
      const lineHeight = Number.parseFloat(getComputedStyle(box).lineHeight);
      setLines(Math.round(box.scrollHeight / lineHeight));
    };
    measure();
    return observeResize(box, measure);
  };
  return (
    <div>
      {field === "specifics" ? (
        <pre
          ref={watch}
          data-decision-specifics
          aria-label={gt`Exact terms`}
          className={cn(
            "font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-foreground",
            !expanded && "line-clamp-4",
          )}
        >
          {text}
        </pre>
      ) : (
        <p
          ref={watch}
          data-decision-lead
          className={cn(
            "text-sm leading-5 wrap-anywhere text-foreground",
            !expanded && "line-clamp-3",
          )}
        >
          {text}
        </p>
      )}
      {lines > DECISION_PREVIEW_LINES[field] ? (
        <Button
          size="xs"
          variant="link"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {messages(decisionPreviewLabel(field, expanded, lines))}
        </Button>
      ) : null}
    </div>
  );
}

function DecisionChoice(props: {
  readonly choice: DecisionInboxChoice;
  readonly showLabel: boolean;
  readonly value: string | null;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const { choice, showLabel, value, disabled, onChange } = props;
  const labelId = useId();
  const trimmedLabel = choice.label.trim();
  const hasVisibleLabel = showLabel && trimmedLabel.length > 0;
  return (
    <section className="flex flex-col gap-2">
      {hasVisibleLabel ? (
        <h4 id={labelId} className="text-xs font-medium text-muted-foreground">
          {trimmedLabel}
        </h4>
      ) : null}
      <RadioGroup
        aria-labelledby={hasVisibleLabel ? labelId : undefined}
        aria-label={hasVisibleLabel ? undefined : trimmedLabel || undefined}
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (typeof next === "string") onChange(next);
        }}
      >
        <div className="flex flex-col gap-1.5">
          {choice.options.map((option) => (
            <label
              key={option.id}
              data-decision-option={option.id}
              className={cn(
                "flex min-h-10 cursor-pointer items-center gap-3 rounded-lg border px-3 py-1.5 transition-colors has-data-disabled:cursor-default",
                option.id === value
                  ? "border-ring bg-card ring-1 ring-ring"
                  : "border-border hover:bg-accent/40",
              )}
            >
              <span className="flex h-5 items-center">
                <Radio value={option.id} />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="text-sm leading-5 font-medium wrap-anywhere text-foreground">
                    {option.label}
                  </span>
                  {option.id === choice.suggest ? (
                    <span data-decision-recommended>
                      <Badge size="sm" variant="info">
                        <T>Recommended</T>
                      </Badge>
                    </span>
                  ) : null}
                </span>
                {option.outcome ? (
                  <span className="text-xs wrap-anywhere text-muted-foreground">
                    {option.outcome}
                  </span>
                ) : null}
              </span>
            </label>
          ))}
        </div>
      </RadioGroup>
    </section>
  );
}

function DecisionRows(props: {
  readonly group: DecisionInboxRowGroup;
  readonly selected: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly onChange: (rows: ReadonlyArray<string>) => void;
}) {
  const { group, selected, disabled, onChange } = props;
  return (
    <fieldset className="flex flex-col gap-1">
      <legend className="mb-1 text-xs font-medium text-muted-foreground">{group.label}</legend>
      {group.items.map((row) => (
        <label
          key={row.v}
          className="flex cursor-pointer items-start gap-3 rounded-md px-3 py-1.5 hover:bg-accent/40 has-data-disabled:cursor-default"
        >
          <span className="flex h-5 items-center">
            <Checkbox
              checked={selected.includes(row.v)}
              disabled={disabled}
              onCheckedChange={(checked) =>
                onChange(
                  group.items
                    .map((candidate) => candidate.v)
                    .filter((v) => (v === row.v ? checked : selected.includes(v))),
                )
              }
            />
          </span>
          <span className="min-w-0 text-sm leading-5 wrap-anywhere text-foreground">
            {row.label}
          </span>
        </label>
      ))}
    </fieldset>
  );
}
