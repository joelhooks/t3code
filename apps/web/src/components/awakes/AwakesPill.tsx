import {
  awakeDeadline,
  awakesPillFocus,
  formatAwakeCountdown,
  groupAwakes,
  pausedAwakesLabel,
} from "@t3tools/client-runtime/cartridges";
import type { AwakesWatchRecord } from "@t3tools/contracts/awakes";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { part, plural, useGT, useMessages } from "gt-react";
import { ChevronRightIcon, PauseIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { useNowSecond } from "~/hooks/useNowSecond";
import { cn } from "~/lib/utils";
import { AwakesInspector } from "./AwakesInspector";
import { useThreadAwakes } from "./useThreadAwakes";

const PILLS = { wake: "attention", paused: "paused", watching: "watching" } as const;

/** Shown above the composer while a watch can still wake the thread, or a wake is held back. */
export function AwakesPill({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const messages = useMessages();
  const { watches, act } = useThreadAwakes(threadRef);
  const [open, setOpen] = useState(false);
  const groups = groupAwakes(watches);
  const { waiting, active, ended } = groups;
  const focus = awakesPillFocus(groups);
  if (focus === null) return null;
  const { kind, watch, count } = focus;
  const needsAttention = kind === "wake";
  return (
    <div className="pointer-events-auto mb-2 flex justify-center">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          data-awakes-pill={PILLS[kind]}
          render={<Button size="xs-pill" variant={needsAttention ? "warning-outline" : "glass"} />}
          className="max-w-full min-w-0"
        >
          {kind === "paused" ? (
            <PauseIcon
              aria-hidden
              className="size-3 shrink-0 fill-current text-warning-foreground"
            />
          ) : (
            <span
              aria-hidden
              className={cn(
                "size-2 shrink-0 rounded-full",
                needsAttention ? "bg-warning" : "bg-info",
              )}
            />
          )}
          <span className={cn("shrink-0 font-medium", !needsAttention && "text-foreground")}>
            {needsAttention
              ? gt({
                  context: "a watch's message to the agent is held back",
                })`${plural({ count }, { "=1": "Wake waiting", other: part`${{ count }} wakes waiting` })}`
              : kind === "paused"
                ? messages(pausedAwakesLabel(count, active.length))
                : count === 1
                  ? gt`Waiting`
                  : gt`${{ count }} waiting`}
          </span>
          <span aria-hidden>·</span>
          <span className="min-w-0 truncate">
            {kind === "watching" ? watch.currentState || watch.label : watch.label}
          </span>
          {kind === "watching" ? <PillCountdown watch={watch} /> : null}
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
  const countdown = formatAwakeCountdown(awakeDeadline(watch)?.at, useNowSecond());
  if (countdown === null) return null;
  return (
    <>
      <span aria-hidden>·</span>
      <span className="shrink-0 tabular-nums">{countdown}</span>
    </>
  );
}
