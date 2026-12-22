import { filterActiveAwakes, formatAwakeCountdown } from "@t3tools/client-runtime/cartridges";
import type { AwakesWatchRecord, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { useNowSecond } from "~/hooks/useNowSecond";
import { AwakesInspector } from "./AwakesInspector";
import { awakeDeadline, sortAwakesByDeadline } from "./awakes.logic";
import { useThreadAwakes } from "./useThreadAwakes";

/** Shown above the composer only while the thread has a watch that can still wake it. */
export function AwakesPill({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const { watches, end } = useThreadAwakes(threadRef);
  const [open, setOpen] = useState(false);
  const active = sortAwakesByDeadline(filterActiveAwakes(watches));
  const next = active[0];
  if (next === undefined) return null;
  return (
    <div className="pointer-events-auto mb-2 flex justify-center">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          data-awakes-pill
          render={<Button size="xs-pill" variant="glass" />}
          className="max-w-full min-w-0"
        >
          <span aria-hidden className="size-2 shrink-0 rounded-full bg-info" />
          <span className="shrink-0 font-medium text-foreground">
            {active.length === 1 ? gt`Waiting` : gt`${{ count: active.length }} waiting`}
          </span>
          <span aria-hidden>·</span>
          <span className="min-w-0 truncate">{next.currentState || next.label}</span>
          <PillCountdown watch={next} />
          <ChevronRightIcon aria-hidden className="size-3 shrink-0" />
        </PopoverTrigger>
        <PopoverPopup side="top" width="lg" padding="none">
          <AwakesInspector
            active={active}
            ended={watches.filter((watch) => watch.status !== "active")}
            environmentId={threadRef.environmentId}
            onEnd={end}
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
