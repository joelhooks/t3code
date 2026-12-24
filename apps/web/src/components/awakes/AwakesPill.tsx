import { formatAwakeCountdown, groupAwakes } from "@t3tools/client-runtime/cartridges";
import type { AwakesWatchRecord } from "@t3tools/contracts/awakes";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { part, plural, useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { useNowSecond } from "~/hooks/useNowSecond";
import { cn } from "~/lib/utils";
import { AwakesInspector } from "./AwakesInspector";
import { awakeDeadline, sortAwakesByDeadline } from "./awakes.logic";
import { useThreadAwakes } from "./useThreadAwakes";

/** Shown above the composer while a watch can still wake the thread, or a wake is held back. */
export function AwakesPill({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const { watches, act } = useThreadAwakes(threadRef);
  const [open, setOpen] = useState(false);
  const { waiting, active: running, ended } = groupAwakes(watches);
  const active = sortAwakesByDeadline(running);
  const needsAttention = waiting.length > 0;
  const next = waiting[0] ?? active[0];
  if (next === undefined) return null;
  return (
    <div className="pointer-events-auto mb-2 flex justify-center">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          data-awakes-pill={needsAttention ? "attention" : "watching"}
          render={<Button size="xs-pill" variant={needsAttention ? "warning-outline" : "glass"} />}
          className="max-w-full min-w-0"
        >
          <span
            aria-hidden
            className={cn(
              "size-2 shrink-0 rounded-full",
              needsAttention ? "bg-warning" : "bg-info",
            )}
          />
          <span className={cn("shrink-0 font-medium", !needsAttention && "text-foreground")}>
            {needsAttention
              ? gt({
                  context: "a watch's message to the agent is held back",
                })`${plural({ count: waiting.length }, { "=1": "Wake waiting", other: part`${{ count: waiting.length }} wakes waiting` })}`
              : active.length === 1
                ? gt`Waiting`
                : gt`${{ count: active.length }} waiting`}
          </span>
          <span aria-hidden>·</span>
          <span className="min-w-0 truncate">
            {needsAttention ? next.label : next.currentState || next.label}
          </span>
          {needsAttention ? null : <PillCountdown watch={next} />}
          <ChevronRightIcon aria-hidden className="size-3 shrink-0" />
        </PopoverTrigger>
        <PopoverPopup side="top" width="lg" padding="none">
          <AwakesInspector
            waiting={waiting}
            active={active}
            ended={ended}
            environmentId={threadRef.environmentId}
            onAct={act}
          />
        </PopoverPopup>
      </Popover>
    </div>
  );
}

function PillCountdown({ watch }: { readonly watch: AwakesWatchRecord }) {
  const countdown = formatAwakeCountdown(awakeDeadline(watch), useNowSecond());
  if (countdown === null) return null;
  return (
    <>
      <span aria-hidden>·</span>
      <span className="shrink-0 tabular-nums">{countdown}</span>
    </>
  );
}
