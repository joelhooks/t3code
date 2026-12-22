import { use, useState } from "react";
import {
  relayGlyph,
  relayLabels,
  relayMetaLine,
  relaySenderLabel,
  relaySummary,
  type RelayBatch,
  type RelayLetter,
} from "@t3tools/client-runtime/relay-mail";
import {
  RelayAckIcon,
  RelayAskIcon,
  RelayCrownIcon,
  RelayDigestIcon,
  RelayMailIcon,
  RelayQuietIcon,
} from "./RelayIcons";

import { useMessages } from "gt-react";
import { ChevronDownIcon } from "lucide-react";
import ChatMarkdown from "../ChatMarkdown";
import { findRevealRef } from "./markdownFindContext";
import { TimelineRowCtx } from "./timelineRowContext";

const glyphs = {
  ack: RelayAckIcon,
  ask: RelayAskIcon,
  crown: RelayCrownIcon,
  digest: RelayDigestIcon,
  mail: RelayMailIcon,
};

function Letter({ item }: { item: RelayLetter }) {
  const [expanded, setExpanded] = useState(false);
  const m = useMessages();
  const ctx = use(TimelineRowCtx);
  const Glyph = glyphs[relayGlyph(item)];
  const ask = item.askState === "open";
  const summary = relaySummary(item);
  const senderLabel = relaySenderLabel(item);
  const metaLine = relayMetaLine(item);
  return (
    <div
      ref={findRevealRef(() => setExpanded(true))}
      className="w-full overflow-hidden rounded-lg border border-border bg-card text-foreground"
    >
      <button
        type="button"
        className="group/mail flex w-full items-center gap-2 px-3 py-1.5 text-start hover:bg-muted/40 pointer-coarse:min-h-11"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <Glyph
          className={
            ask ? "size-4 shrink-0 text-warning-foreground" : "size-4 shrink-0 text-primary"
          }
        />
        <span
          dir="auto"
          className="max-w-64 shrink truncate rounded bg-muted px-1.5 py-0.5 text-xs font-medium"
        >
          {senderLabel}
        </span>
        {item.askState && (
          <span
            className={
              ask
                ? "shrink-0 rounded-full bg-warning-surface px-1.5 py-0.5 text-2xs font-medium text-warning-foreground"
                : "shrink-0 text-xs text-muted-foreground"
            }
          >
            {m(relayLabels[item.askState])}
          </span>
        )}
        <span dir="auto" className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {summary}
        </span>
        <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground group-aria-expanded/mail:rotate-180" />
      </button>
      {expanded && (
        <div dir="auto" className="border-t border-border/60 px-3 py-2.5 text-sm wrap-anywhere">
          {metaLine.length > 0 && (
            <div dir="auto" className="mb-1.5 text-xs text-muted-foreground select-text">
              {metaLine}
            </div>
          )}
          <ChatMarkdown
            text={item.body || summary}
            cwd={ctx?.markdownCwd}
            threadRef={ctx?.threadRef ?? undefined}
            lineBreaks
            parseRawHtml={false}
          />
        </div>
      )}
    </div>
  );
}

export function RelayMailCards({ batch }: { batch: RelayBatch }) {
  const [showQuiet, setShowQuiet] = useState(false);
  const m = useMessages();
  const letter = (item: RelayLetter) => <Letter key={item.mailId} item={item} />;
  return (
    <div className="flex w-full flex-col gap-1.5">
      {batch.direct.map(letter)}
      {batch.quiet.length > 0 && (
        <div ref={findRevealRef(() => setShowQuiet(true))} className="flex w-full flex-col gap-1.5">
          <button
            type="button"
            aria-expanded={showQuiet}
            onClick={() => setShowQuiet(!showQuiet)}
            className="group/mail flex w-full items-center gap-2 rounded-lg border border-border/60 bg-muted/65 px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted pointer-coarse:min-h-11"
          >
            <RelayQuietIcon className="size-4 shrink-0" />
            {m(relayLabels.quiet(batch.quiet.length))}
            <ChevronDownIcon className="ms-auto size-3.5 group-aria-expanded/mail:rotate-180" />
          </button>
          {showQuiet && batch.quiet.map(letter)}
        </div>
      )}
    </div>
  );
}
