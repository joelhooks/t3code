import { formatAskHomeDecisionPrompt } from "@t3tools/client-runtime/cartridges";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type DecisionInboxChoice,
  type DecisionInboxGuardClass,
  type DecisionInboxItem,
  type DecisionInboxRowGroup,
  type EnvironmentId,
} from "@t3tools/contracts";
import { formatDayShort } from "@t3tools/shared/usageFormat";
import { msg, T, useGT, useLocale, useMessages } from "gt-react";
import { ArrowLeftIcon, ArrowRightIcon, MessageSquareIcon } from "lucide-react";
import { useId, useState } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Radio, RadioGroup } from "~/components/ui/radio-group";
import { Textarea } from "~/components/ui/textarea";
import { usePrimarySettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatUpcomingTimestamp } from "~/timestampFormat";
import {
  canAnswerDecision,
  classifyDecisionInboxFailure,
  resolveDecisionDraft,
  signDecision,
  type DecisionDraft,
  type DecisionInboxFailure,
} from "./decisionInbox.logic";
import {
  decisionDraftKey,
  markDecisionSettled,
  saveDecisionDraft,
  useDecisionInboxStore,
} from "./decisionInboxStore";
import { decisionInboxCommands, useRefreshDecisionInbox } from "./useDecisionInbox";

export const DECISION_GUARD_LABELS: Record<DecisionInboxGuardClass, string> = {
  money: msg("Money guard"),
  signature: msg("Signature guard"),
  outward: msg("Outward guard"),
};

export type DecisionNotice =
  | { readonly kind: "answered" | "deferred" }
  | { readonly kind: "failure"; readonly failure: DecisionInboxFailure };

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/u;

function useDueLabel(dueBy: string | undefined): string | null {
  const locale = useLocale();
  const messages = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  if (!dueBy) return null;
  // A bare date has no zone, so reading it as an instant can show the day before.
  if (DATE_ONLY.test(dueBy)) return formatDayShort(dueBy, locale);
  return formatUpcomingTimestamp(dueBy, timestampFormat, undefined, undefined, messages) || dueBy;
}

export function DecisionCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: DecisionInboxItem;
  readonly index: number;
  readonly count: number;
  readonly onStep: (direction: 1 | -1) => void;
  readonly onNotice: (notice: DecisionNotice | null) => void;
  readonly onPullIntoChat: (text: string) => void;
}) {
  const { environmentId, item, index, count, onStep, onNotice, onPullIntoChat } = props;
  const gt = useGT();
  const messages = useMessages();
  const dueLabel = useDueLabel(item.dueBy);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const answer = useAtomCommand(decisionInboxCommands.answer, { reportFailure: false });
  const defer = useAtomCommand(decisionInboxCommands.defer, { reportFailure: false });
  const refresh = useRefreshDecisionInbox();
  const [pending, setPending] = useState<"answer" | "defer" | null>(null);

  const draftKey = decisionDraftKey(environmentId, item);
  const savedDraft = useDecisionInboxStore((state) => state.drafts[draftKey]);
  const draft = resolveDecisionDraft(item, savedDraft);
  const updateDraft = (patch: Partial<DecisionDraft>) =>
    saveDecisionDraft(draftKey, { ...draft, ...patch });
  const locked = pending !== null || !canOperate;

  const fail = (failure: DecisionInboxFailure) => {
    // Signing again needs a fresh choice against the terms that are on screen then.
    if (failure === "changed" || failure === "invalid") updateDraft({ terms: "" });
    onNotice({ kind: "failure", failure });
    setPending(null);
  };

  const confirm = async () => {
    if (locked) return;
    setPending("answer");
    onNotice(null);
    const result = await signDecision(item, draft, (input) => answer({ environmentId, input }));
    if (result === "unanswered" || result === "unhashable") {
      fail(result === "unhashable" ? result : "invalid");
      return;
    }
    if (result._tag === "Success") {
      onNotice({ kind: "answered" });
      saveDecisionDraft(draftKey, null);
      markDecisionSettled(environmentId, item, "answered");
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
    if (locked) return;
    setPending("defer");
    onNotice(null);
    const result = await defer({
      environmentId,
      input: { itemId: item.itemId, project: item.project },
    });
    if (result._tag === "Success") {
      onNotice({ kind: "deferred" });
      markDecisionSettled(environmentId, item, "deferred");
    } else {
      fail(
        isAtomCommandInterrupted(result)
          ? "unconfirmed"
          : classifyDecisionInboxFailure(squashAtomCommandFailure(result)),
      );
    }
    await refresh(environmentId);
  };

  const guardBadge = [
    ...(item.reversible?.value === false ? [gt`Irreversible`] : []),
    ...(item.guard ? [messages(DECISION_GUARD_LABELS[item.guard.class])] : []),
  ].join(" · ");

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <article className="flex flex-col gap-4 px-4 py-4">
          <header className="flex flex-col gap-1.5">
            <p className="text-xs text-muted-foreground">
              {[
                item.project,
                ...(item.signed ? [gt`Signed`] : []),
                ...(dueLabel ? [gt`Due ${{ time: dueLabel }}`] : []),
              ].join(" · ")}
            </p>
            <h3 className="text-base leading-snug font-semibold wrap-anywhere text-foreground">
              {item.title}
            </h3>
            {item.why ? (
              <p className="text-sm wrap-anywhere text-muted-foreground">{item.why}</p>
            ) : null}
          </header>

          {item.stakes || guardBadge ? (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-2.5 text-sm">
              {item.stakes ? (
                <p className="min-w-0 flex-1 basis-48 wrap-anywhere">
                  <span className="font-medium text-foreground">
                    <T>Stakes:</T>
                  </span>{" "}
                  <span className="text-muted-foreground">{item.stakes}</span>
                </p>
              ) : null}
              {guardBadge ? <Badge variant="error">{guardBadge}</Badge> : null}
              {item.reversible?.value === false && item.reversible.why ? (
                <p className="w-full text-xs wrap-anywhere text-muted-foreground">
                  {item.reversible.why}
                </p>
              ) : null}
            </div>
          ) : null}

          {item.guard ? (
            <pre
              data-decision-specifics
              aria-label={gt`Exact terms`}
              className="rounded-lg border border-border bg-code px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-foreground"
            >
              {item.guard.specifics}
            </pre>
          ) : null}

          {item.body.trim() ? (
            <ChatMarkdown text={item.body} cwd={undefined} className="text-sm" />
          ) : null}

          {item.choices.map((choice) => (
            <DecisionChoice
              key={choice.key}
              choice={choice}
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

          <Textarea
            size="sm"
            rows={1}
            aria-label={gt`Note`}
            placeholder={gt`Add note...`}
            value={draft.note}
            disabled={locked}
            onChange={(event) => updateDraft({ note: event.target.value })}
          />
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
          <Button
            variant="outline"
            size="sm"
            onClick={() => onPullIntoChat(formatAskHomeDecisionPrompt(item))}
          >
            <MessageSquareIcon />
            <T>Pull into Chat</T>
          </Button>
          <div className="ms-auto">
            <Button
              size="sm"
              disabled={locked || !canAnswerDecision(item, draft)}
              onClick={() => void confirm()}
            >
              {pending === "answer" ? <T>Signing...</T> : <T>Confirm & Sign Answer</T>}
            </Button>
          </div>
        </div>
        {!canOperate ? (
          <p className="text-xs text-muted-foreground">
            <T>This connection cannot answer decisions.</T>
          </p>
        ) : null}
        {count > 1 ? (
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

function DecisionChoice(props: {
  readonly choice: DecisionInboxChoice;
  readonly value: string | null;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const { choice, value, disabled, onChange } = props;
  const labelId = useId();
  return (
    <section className="flex flex-col gap-2">
      <h4 id={labelId} className="text-xs font-medium text-muted-foreground">
        {choice.label}
      </h4>
      <RadioGroup
        aria-labelledby={labelId}
        value={value}
        disabled={disabled}
        onValueChange={(next) => {
          if (typeof next === "string") onChange(next);
        }}
      >
        <div className="flex flex-col gap-2">
          {choice.options.map((option) => (
            <label
              key={option.id}
              data-decision-option={option.id}
              className={cn(
                "flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 transition-colors has-data-disabled:cursor-default",
                option.id === value
                  ? "border-ring bg-card ring-1 ring-ring"
                  : "border-border hover:bg-accent/40",
              )}
            >
              <span className="flex h-5 items-center">
                <Radio value={option.id} />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
                  <span className="min-w-0 flex-1 basis-32 text-sm leading-5 wrap-anywhere text-foreground">
                    {option.label}
                  </span>
                  {option.id === choice.suggest ? (
                    <Badge variant="secondary">
                      <T>Recommended</T>
                    </Badge>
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
              variant="contrast"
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
