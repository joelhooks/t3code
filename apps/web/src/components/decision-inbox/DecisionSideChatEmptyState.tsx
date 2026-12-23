import type { DecisionSideChatLink } from "@t3tools/client-runtime/cartridges";
import { T, useGT } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";

export function DecisionSideChatEmptyState(props: {
  readonly link: DecisionSideChatLink;
  readonly homeLabel: string;
  readonly disabled?: boolean;
  readonly onSendStarter: (prompt: string) => void;
}) {
  const gt = useGT();
  const { item } = props.link;
  const originLabel = item.desk?.trim() || item.project;
  const isUrgent = item.urgency === "now" && item.status !== "deferred";
  const summary = item.statusSummary?.trim() || item.why.trim();
  const facts = item.facts?.slice(0, 3) ?? [];
  const disabled = props.disabled === true;

  const starters = [
    gt`Why is this needed?`,
    gt`What's the tradeoff?`,
    gt`Check the history on this`,
  ];

  return (
    <div
      data-decision-side-chat-empty-state
      className="mx-auto flex w-full max-w-md flex-col gap-3.5 py-2"
    >
      <div className="rounded-xl border border-border bg-card/70 px-4 py-3.5">
        <div className="flex items-center gap-1.5">
          <Badge variant={isUrgent ? "warning" : "secondary"} size="sm">
            {isUrgent ? <T>Urgent decision</T> : <T>Waiting decision</T>}
          </Badge>
          <span className="min-w-0 truncate text-xs text-muted-foreground">{originLabel}</span>
        </div>

        <p className="mt-2 text-sm leading-snug font-semibold wrap-anywhere text-foreground">
          {item.title}
        </p>

        {summary ? (
          <p className="mt-1 text-xs leading-relaxed wrap-anywhere text-muted-foreground">
            {summary}
          </p>
        ) : null}

        {facts.length > 0 ? (
          <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t border-border/70 pt-2.5 text-2xs">
            {facts.map((fact) => (
              <div key={`${fact.k}:${fact.v}`} className="contents">
                <dt className="text-muted-foreground">{fact.k}</dt>
                <dd className="text-right font-medium wrap-anywhere text-foreground">{fact.v}</dd>
              </div>
            ))}
          </dl>
        ) : null}
      </div>

      <div className="flex flex-col gap-2">
        <p className="px-0.5 text-xs text-muted-foreground">
          {gt`Ask ${{ home: props.homeLabel }} anything about this decision, or pick a starter:`}
        </p>
        <div className="flex flex-wrap gap-1.5">
          {starters.map((starter) => (
            <Button
              key={starter}
              variant="outline"
              size="sm-pill"
              disabled={disabled}
              onClick={() => props.onSendStarter(starter)}
            >
              <ArrowUpRightIcon />
              {starter}
            </Button>
          ))}
        </div>
      </div>
    </div>
  );
}
