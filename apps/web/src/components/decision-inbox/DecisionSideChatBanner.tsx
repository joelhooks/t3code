import type { DecisionSideChatLink } from "@t3tools/client-runtime/cartridges";
import { T, useGT } from "gt-react";
import { ArrowLeftIcon, ChevronDownIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { cn } from "~/lib/utils";

export function DecisionSideChatBanner(props: {
  readonly link: DecisionSideChatLink;
  readonly onBackToInbox: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const { item } = props.link;
  const originLabel = item.desk?.trim() || item.project;
  const isUrgent = item.urgency === "now" && item.status !== "deferred";
  const statusSummary = item.statusSummary?.trim() || "";
  const why = item.why.trim();
  const hasDetails =
    Boolean(why) ||
    Boolean(item.facts && item.facts.length > 0) ||
    item.choices.length > 0 ||
    Boolean(item.stakes?.trim());

  return (
    <div
      data-decision-side-chat-banner
      className="shrink-0 border-b border-border bg-card/60 px-3 py-2"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Button
            variant="ghost"
            size="xs"
            onClick={props.onBackToInbox}
            aria-label={gt`Back to decision`}
          >
            <ArrowLeftIcon />
            <T context="back button label to decision inbox">Inbox</T>
          </Button>
          <Badge variant={isUrgent ? "warning" : "secondary"} size="sm">
            {isUrgent ? <T>Urgent</T> : <T>Waiting</T>}
          </Badge>
          <span className="truncate text-xs text-muted-foreground">{originLabel}</span>
        </div>
        <Button
          variant="ghost-muted"
          size="xs"
          onClick={props.onClose}
          aria-label={gt`Close side chat`}
        >
          <XIcon />
          <T>Close</T>
        </Button>
      </div>

      {hasDetails ? (
        <Collapsible open={expanded} onOpenChange={setExpanded}>
          <CollapsibleTrigger className="mt-1 flex w-full items-start justify-between gap-2 rounded-md px-1 py-0.5 text-left transition-colors hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span
                className={cn(
                  "text-xs leading-snug font-semibold wrap-anywhere text-foreground",
                  !expanded && "truncate",
                )}
              >
                {item.title}
              </span>
              {statusSummary ? (
                <span
                  className={cn(
                    "text-2xs leading-snug wrap-anywhere text-muted-foreground",
                    !expanded && "truncate",
                  )}
                >
                  {statusSummary}
                </span>
              ) : null}
            </span>
            <ChevronDownIcon
              aria-hidden
              className={cn(
                "mt-0.5 size-3.5 shrink-0 text-muted-foreground transition-transform",
                !expanded && "-rotate-90",
              )}
            />
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <div className="mt-1.5 flex flex-col gap-2 border-t border-border/70 px-1 pt-2 text-xs">
              {why ? <p className="leading-relaxed wrap-anywhere text-foreground">{why}</p> : null}
              {item.facts && item.facts.length > 0 ? (
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-2xs">
                  {item.facts.slice(0, 5).map((fact) => (
                    <div key={`${fact.k}:${fact.v}`} className="contents">
                      <dt className="text-muted-foreground">{fact.k}</dt>
                      <dd className="text-right font-medium wrap-anywhere text-foreground">
                        {fact.v}
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : null}
              {item.choices.length > 0 ? (
                <p className="text-2xs text-muted-foreground">
                  {item.choices
                    .flatMap((choice) =>
                      choice.options.map((option) =>
                        option.id === choice.suggest ? `${option.label} ★` : option.label,
                      ),
                    )
                    .join(" · ")}
                </p>
              ) : null}
            </div>
          </CollapsiblePanel>
        </Collapsible>
      ) : (
        <div className="mt-1 flex flex-col gap-0.5 px-1">
          <p className="truncate text-xs leading-snug font-semibold text-foreground">
            {item.title}
          </p>
          {statusSummary ? (
            <p className="truncate text-2xs text-muted-foreground">{statusSummary}</p>
          ) : null}
        </div>
      )}
    </div>
  );
}
