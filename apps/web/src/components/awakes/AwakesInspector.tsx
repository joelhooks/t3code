import {
  canRunWake,
  formatAwakeCountdown,
  formatAwakeElapsed,
  hasWaitingWake,
  isPausedAwake,
  runLetsOthersThrough,
} from "@t3tools/client-runtime/cartridges";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { AwakesWatchRecord, AwakesWatchStatus } from "@t3tools/contracts/awakes";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { ArrowRightIcon, CheckIcon, PauseIcon } from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { useNowSecond } from "~/hooks/useNowSecond";
import { cn } from "~/lib/utils";
import { useEnvironmentScope } from "~/state/session";
import {
  awakeProgress,
  type AwakesAction,
  type AwakesActionFailure,
  type RunAwakesAction,
} from "./awakes.logic";

const ENDED_SHOWN = 5;

const STATUS_LABELS = {
  active: msg({ context: "watch status" })`Waiting`,
  satisfied: msg({ context: "watch status" })`Passed`,
  completed: msg({ context: "watch status" })`Completed`,
  expired: msg({ context: "watch status" })`Expired`,
  cancelled: msg({ context: "watch status" })`Cancelled`,
  failed: msg({ context: "watch status" })`Failed`,
} as const satisfies Record<AwakesWatchStatus, unknown>;

const STATUS_VARIANTS = {
  active: "info",
  satisfied: "success",
  completed: "success",
  expired: "warning",
  cancelled: "secondary",
  failed: "error",
} as const satisfies Record<AwakesWatchStatus, string>;

const KIND_LABELS = {
  until: msg({ context: "kind of watch" })`Until a check passes`,
  repeat: msg({ context: "kind of watch" })`Repeating follow-up`,
  machine: msg({ context: "kind of watch" })`XState 6 state machine`,
} as const;

export function AwakesInspector(props: {
  readonly waiting: ReadonlyArray<AwakesWatchRecord>;
  readonly active: ReadonlyArray<AwakesWatchRecord>;
  readonly ended: ReadonlyArray<AwakesWatchRecord>;
  readonly environmentId: EnvironmentId;
  readonly onAct: RunAwakesAction;
}) {
  const messages = useMessages();
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
  return (
    <div data-awakes-inspector className="flex flex-col divide-y divide-border">
      {props.waiting.map((watch) => (
        <WaitingWake key={watch.id} watch={watch} canOperate={canOperate} onAct={props.onAct} />
      ))}
      {props.active.map((watch) => (
        <WatchDetail key={watch.id} watch={watch} canOperate={canOperate} onAct={props.onAct} />
      ))}
      {props.ended.length > 0 ? (
        <section className="flex flex-col gap-1.5 px-4 py-3">
          <h4 className="text-xs font-medium text-muted-foreground">
            <T>Recently ended</T>
          </h4>
          <ul className="flex flex-col gap-1.5">
            {props.ended.slice(0, ENDED_SHOWN).map((watch) => (
              <li key={watch.id} className="flex min-w-0 items-center gap-2 text-xs">
                <Badge size="sm" variant={STATUS_VARIANTS[watch.status]}>
                  {messages(STATUS_LABELS[watch.status])}
                </Badge>
                <span className="min-w-0 flex-1 truncate text-foreground">{watch.label}</span>
                <span className="shrink-0 text-muted-foreground tabular-nums">
                  <RelativeTime timestamp={watch.updatedAt} />
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}

function useWatchAction(onAct: RunAwakesAction, watchId: string) {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<AwakesActionFailure | null>(null);
  const run = async (action: AwakesAction) => {
    if (pending) return;
    setPending(true);
    setFailure(null);
    setFailure(await onAct(action, watchId));
    setPending(false);
  };
  return { pending, failure, run };
}

/** A wake the agent has not had, with the reason and the two ways out. */
function WaitingWake(props: {
  readonly watch: AwakesWatchRecord;
  readonly canOperate: boolean;
  readonly onAct: RunAwakesAction;
}) {
  const { watch, canOperate } = props;
  const gt = useGT();
  const messages = useMessages();
  const { pending, failure, run } = useWatchAction(props.onAct, watch.id);
  const waited = formatAwakeElapsed(watch.waitingWake?.since, useNowSecond());
  return (
    <article data-awakes-waiting className="flex flex-col gap-3 bg-warning-surface px-4 py-3.5">
      <header className="flex flex-col gap-0.5">
        <p className="flex items-center gap-1.5 text-xs font-semibold text-warning-foreground">
          <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning" />
          {waited === null
            ? gt({ context: "a watch's message to the agent is held back" })`Wake waiting`
            : gt({
                context: "a watch's message to the agent is held back",
              })`Wake waiting for ${{ time: waited }}`}
        </p>
        <h3 className="text-sm font-semibold wrap-anywhere text-foreground">{watch.label}</h3>
      </header>
      {watch.failureMessage ? (
        <p className="text-xs wrap-anywhere text-foreground">{watch.failureMessage}</p>
      ) : null}
      {watch.wakeInstruction ? (
        <p className="line-clamp-3 text-xs wrap-anywhere text-muted-foreground">
          <T>
            Then: <Var>{watch.wakeInstruction}</Var>
          </T>
        </p>
      ) : null}
      {failure ? (
        <p role="alert" className="text-xs text-warning-foreground">
          {failure.kind === "ended"
            ? gt`This wake is no longer waiting.`
            : (errorDisplayMessage(failure.error, messages) ??
              gt`Couldn't update this wake. Try again.`)}
        </p>
      ) : null}
      {runLetsOthersThrough(watch) ? (
        <p className="text-xs text-muted-foreground">
          <T>Running it also lets this thread's other watches wake it.</T>
        </p>
      ) : null}
      <footer className="flex justify-end gap-2">
        <Button
          size="xs"
          variant="destructive-outline"
          disabled={pending || !canOperate}
          onClick={() => void run("drop")}
        >
          {gt({ context: "button, discards a waiting wake" })`Drop`}
        </Button>
        {canRunWake(watch) ? (
          <Button size="xs" disabled={pending || !canOperate} onClick={() => void run("run")}>
            <T>Run wake</T>
          </Button>
        ) : null}
      </footer>
    </article>
  );
}

function WatchDetail(props: {
  readonly watch: AwakesWatchRecord;
  readonly canOperate: boolean;
  readonly onAct: RunAwakesAction;
}) {
  const { watch, canOperate } = props;
  const gt = useGT();
  const messages = useMessages();
  const now = useNowSecond();
  const { pending, failure, run } = useWatchAction(props.onAct, watch.id);

  const nextCheck = formatAwakeCountdown(watch.nextDueAt, now);
  const expiry = formatAwakeCountdown(watch.expiresAt, now);
  const checkProgress = awakeProgress(watch.lastCheckedAt ?? watch.createdAt, watch.nextDueAt, now);
  const expiryProgress = awakeProgress(watch.createdAt, watch.expiresAt, now);

  return (
    <article className="flex flex-col gap-3 px-4 py-3.5">
      <header className="flex flex-col gap-0.5">
        <p className="text-xs text-muted-foreground">
          {messages(KIND_LABELS[watch.kind])}
          {" · "}
          <RelativeTime timestamp={watch.createdAt} />
        </p>
        <h3 className="text-sm font-semibold wrap-anywhere text-foreground">{watch.label}</h3>
      </header>

      {watch.failureMessage && !hasWaitingWake(watch) ? (
        <p className="text-xs wrap-anywhere text-warning-foreground">{watch.failureMessage}</p>
      ) : null}

      <WatchPipeline watch={watch} />

      {watch.sensorSummary ? (
        <section className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-xs font-medium tracking-wide text-foreground uppercase">
              <T>Sensor gate</T>
            </h4>
            {watch.lastCheckedAt ? (
              <Badge size="sm" variant={watch.lastExitCode === 0 ? "success" : "info"}>
                {watch.lastExitCode == null
                  ? gt`Last check didn't finish`
                  : gt`Last check: exit ${{ code: String(watch.lastExitCode) }}`}
              </Badge>
            ) : (
              <Badge size="sm" variant="secondary">
                <T>Not checked yet</T>
              </Badge>
            )}
          </div>
          <pre className="max-h-32 overflow-y-auto rounded-md border border-border bg-code px-2.5 py-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere text-foreground">
            {watch.sensorSummary}
          </pre>
        </section>
      ) : null}

      {nextCheck !== null && checkProgress !== null ? (
        <WatchProgress
          percent={checkProgress}
          label={
            watch.kind === "repeat"
              ? gt`Next follow-up in ${{ time: nextCheck }}`
              : gt`Next check in ${{ time: nextCheck }}`
          }
        />
      ) : null}
      {expiry !== null && expiryProgress !== null ? (
        <WatchProgress percent={expiryProgress} label={gt`Expires in ${{ time: expiry }}`} />
      ) : null}

      {watch.wakeInstruction ? (
        <p className="line-clamp-3 text-xs wrap-anywhere text-muted-foreground">
          <T>
            Then: <Var>{watch.wakeInstruction}</Var>
          </T>
        </p>
      ) : null}

      {failure ? (
        <p role="alert" className="text-xs text-warning-foreground">
          {failure.kind === "ended"
            ? gt`This watch had already ended.`
            : gt`Couldn't end this watch. Try again.`}
        </p>
      ) : null}

      <footer className="flex justify-end gap-2">
        <Button
          size="xs"
          variant="destructive-outline"
          disabled={pending || !canOperate}
          onClick={() => void run("cancel")}
        >
          <T>Cancel Watch</T>
        </Button>
        <Button
          size="xs"
          variant="outline"
          disabled={pending || !canOperate}
          onClick={() => void run("complete")}
        >
          <T context="button, ends a watch as done">Complete</T>
        </Button>
      </footer>
    </article>
  );
}

/** The record names only the current state, so later machine states cannot be listed here. */
function WatchPipeline({ watch }: { readonly watch: AwakesWatchRecord }) {
  const gt = useGT();
  const paused = isPausedAwake(watch);
  const state = watch.currentState ? (
    <span className="font-mono wrap-anywhere">{watch.currentState}</span>
  ) : null;
  const current = paused
    ? gt({ context: "watch status" })`Paused`
    : watch.kind === "repeat"
      ? gt`Waiting for the next follow-up`
      : gt`Waiting for exit 0`;
  const steps: ReadonlyArray<{ readonly key: string; readonly node: ReactNode }> = [
    {
      key: "armed",
      node: (
        <span className="flex items-center gap-1 text-muted-foreground">
          <CheckIcon aria-hidden className="size-3 shrink-0 text-success" />
          {gt`Armed`}
        </span>
      ),
    },
    {
      key: "current",
      node: (
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-foreground">
          {paused ? (
            <PauseIcon
              aria-hidden
              className="size-3 shrink-0 fill-current text-warning-foreground"
            />
          ) : null}
          {paused || state === null ? <span className="text-balance">{current}</span> : null}
          {state}
        </span>
      ),
    },
    {
      key: "wake",
      node: <span className="text-muted-foreground">{gt`Wakes this thread`}</span>,
    },
  ];
  return (
    <ol aria-label={gt`Watch progress`} className="flex min-w-0 items-stretch gap-1 text-xs">
      {steps.map((step, index) => (
        <Fragment key={step.key}>
          {index > 0 ? (
            <li aria-hidden className="flex shrink-0 items-center text-muted-foreground">
              <ArrowRightIcon className="size-3" />
            </li>
          ) : null}
          <li
            aria-current={step.key === "current" ? "step" : undefined}
            className={cn(
              "flex items-center rounded-md border px-2 py-1.5",
              // The steps around the current one give way first. None gets narrower than its longest word.
              step.key === "current"
                ? cn(
                    "min-w-min grow bg-card",
                    paused ? "border-warning" : "border-ring ring-1 ring-ring",
                  )
                : "shrink-[9999] border-border",
            )}
          >
            {step.node}
          </li>
        </Fragment>
      ))}
    </ol>
  );
}

function WatchProgress(props: { readonly percent: number; readonly label: string }) {
  return (
    <div className="flex flex-col gap-1">
      <div
        role="progressbar"
        aria-label={props.label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(props.percent)}
        className="h-1 overflow-hidden rounded-full bg-muted-foreground/20"
      >
        <div className="h-full rounded-full bg-warning" style={{ width: `${props.percent}%` }} />
      </div>
      <p className="text-xs text-muted-foreground tabular-nums">{props.label}</p>
    </div>
  );
}
