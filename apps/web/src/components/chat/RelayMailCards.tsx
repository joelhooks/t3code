import { useState } from "react";
import {
  relayGlyph,
  relayLabels,
  relaySummary,
  relayReply,
  type RelayBatch,
  type RelayLetter,
  type RelayMailView,
} from "@t3tools/client-runtime/relay-mail";
import {
  RelayAckIcon,
  RelayAskIcon,
  RelayCrownIcon,
  RelayDigestIcon,
  RelayMailIcon,
  RelayQuietIcon,
  RelayReplyAllIcon,
  RelayReplyIcon,
} from "./RelayIcons";

import { useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import { findRevealRef } from "./markdownFindContext";

const glyphs = {
  ack: RelayAckIcon,
  ask: RelayAskIcon,
  crown: RelayCrownIcon,
  digest: RelayDigestIcon,
  mail: RelayMailIcon,
};
const actions = { sender: RelayReplyIcon, all: RelayReplyAllIcon };
type Reply = RelayMailView["reply"];

function Letter({ item, reply }: { item: RelayLetter; reply: Reply }) {
  const [expanded, setExpanded] = useState(false);
  const m = useMessages();
  const Glyph = glyphs[relayGlyph(item)];
  const ask = item.askState === "open";
  const summary = relaySummary(item);
  return (
    <div
      ref={findRevealRef(() => setExpanded(true))}
      className="overflow-hidden rounded-xl border border-border bg-card text-foreground"
    >
      <button
        type="button"
        className="group/mail flex w-full items-center gap-2 px-3 py-2.5 text-start hover:bg-muted/40"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <Glyph
          className={
            ask ? "size-6 shrink-0 text-warning-foreground" : "size-6 shrink-0 text-primary"
          }
        />
        <span className="min-w-0 grow">
          <span className="flex items-center gap-2">
            <span
              dir="auto"
              className="truncate rounded-md bg-muted px-1.5 py-0.5 text-xs font-medium"
            >
              {item.sender}
            </span>
            {item.askState && (
              <span
                className={
                  ask
                    ? "shrink-0 rounded-full bg-warning-surface px-2 py-0.5 text-xs font-medium text-warning-foreground"
                    : "shrink-0 text-xs text-muted-foreground"
                }
              >
                {m(relayLabels[item.askState])}
              </span>
            )}
          </span>
          <span dir="auto" className="mt-1 block truncate text-sm">
            {summary}
          </span>
        </span>
        <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground group-aria-expanded/mail:rotate-180" />
      </button>
      {expanded && (
        <div dir="auto" className="px-3 pb-3 text-sm whitespace-pre-wrap wrap-anywhere">
          {item.body || summary}
        </div>
      )}
      {reply && (
        <div className="flex flex-wrap gap-x-3 border-t border-border/60 px-3">
          {(["sender", "all"] as const).map((scope) => {
            const Icon = actions[scope];
            return (
              <button
                type="button"
                aria-label={[m(relayLabels[scope]), item.sender, summary].join(", ")}
                key={scope}
                className="flex items-center gap-1 py-2 text-xs font-medium text-muted-foreground hover:text-primary pointer-coarse:min-h-11"
                onClick={() => reply(relayReply(item, scope))}
              >
                <Icon className="size-4" />
                {m(relayLabels[scope])}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function RelayMailCards({ batch, reply }: { batch: RelayBatch; reply: Reply }) {
  const [showQuiet, setShowQuiet] = useState(false);
  const m = useMessages();
  const letter = (item: RelayLetter) => <Letter key={item.mailId} item={item} reply={reply} />;
  return (
    <div className="ms-auto flex w-full max-w-lg flex-col gap-2">
      {batch.direct.map(letter)}
      {batch.quiet.length > 0 && (
        <div ref={findRevealRef(() => setShowQuiet(true))} className="flex flex-col gap-2">
          <button
            type="button"
            aria-expanded={showQuiet}
            onClick={() => setShowQuiet(!showQuiet)}
            className="group/mail flex w-full items-center gap-2 rounded-lg border border-border/60 bg-muted/65 px-3 py-2 text-xs text-muted-foreground hover:bg-muted"
          >
            <RelayQuietIcon className="size-5" />
            {m(relayLabels.quiet(batch.quiet.length))}
            <ChevronDownIcon className="ms-auto size-4 group-aria-expanded/mail:rotate-180" />
          </button>
          {showQuiet && batch.quiet.map(letter)}
        </div>
      )}
    </div>
  );
}
