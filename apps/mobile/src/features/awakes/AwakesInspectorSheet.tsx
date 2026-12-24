import {
  awakeCountdownTick,
  awakeDeadline,
  awakeProgress,
  formatAwakeCountdown,
  formatAwakeElapsed,
  groupAwakes,
  canRunWake,
  hasWaitingWake,
  isPausedAwake,
  runLetsOthersThrough,
} from "@t3tools/client-runtime/cartridges";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type {
  AwakesWatchKind,
  AwakesWatchRecord,
  AwakesWatchStatus,
} from "@t3tools/contracts/awakes";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useIsFocused } from "@react-navigation/native";
import { msg, T, useGT, useMessages, type Msg } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { cn } from "../../lib/cn";
import { useEnvironmentScopeDenied } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAccentPalette } from "../settings/appearance/useAccentPalette";
import { useVisibleSecondClock } from "../threads/use-visible-second-clock";
import {
  applyAwakeUpdate,
  awakesCommands,
  refreshThreadAwakes,
  useThreadAwakes,
} from "./awakesStore";

const KIND_LABELS: Record<AwakesWatchKind, string | Msg> = {
  machine: "XState 6",
  until: msg({ context: "watch that runs until a check passes" })`Until`,
  repeat: msg({ context: "watch that runs on an interval" })`Repeat`,
};

const STATUS_LABELS: Record<AwakesWatchStatus, string | Msg> = {
  active: msg({ context: "watch status" })`Active`,
  satisfied: msg({ context: "watch status" })`Satisfied`,
  completed: msg({ context: "watch status" })`Completed`,
  expired: msg({ context: "watch status" })`Expired`,
  cancelled: msg({ context: "watch status" })`Cancelled`,
  failed: msg({ context: "watch status" })`Failed`,
};

const PAUSED_LABEL = msg({ context: "watch status" })`Paused`;

const statusLabel = (watch: AwakesWatchRecord) =>
  isPausedAwake(watch) ? PAUSED_LABEL : STATUS_LABELS[watch.status];

export function AwakesInspectorSheet(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const watches = useThreadAwakes(props.threadRef, useIsFocused());
  const { waiting, active, ended } = groupAwakes(watches);
  const recent = [...ended].sort(
    (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt),
  );
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [showsRecent, setShowsRecent] = useState(false);
  const selected =
    watches.find((watch) => watch.id === pickedId) ?? active[0] ?? waiting[0] ?? recent[0];
  const hasCurrent = active.length > 0 || waiting.length > 0;
  const recentOpen = showsRecent || !hasCurrent;
  const rows = (list: ReadonlyArray<AwakesWatchRecord>) =>
    list.map((watch) => (
      <WatchRow
        key={watch.id}
        watch={watch}
        environmentId={props.threadRef.environmentId}
        selected={watch.id === selected?.id}
        onPress={() => setPickedId(watch.id)}
      />
    ));

  return (
    <Sheet title={gt`Awakes`} onClose={props.onClose}>
      <SheetScrollView contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 12, gap: 16 }}>
        {waiting.map((watch) => (
          <WaitingWake key={watch.id} watch={watch} threadRef={props.threadRef} />
        ))}
        {selected ? (
          <WatchInspector key={selected.id} watch={selected} threadRef={props.threadRef} />
        ) : (
          <EmptyState
            variant="plain"
            title={gt`No watches`}
            detail={gt`This thread is not waiting on anything.`}
          />
        )}
        {active.length > 1 ? (
          <View className="gap-1">
            <Text
              accessibilityRole="header"
              className="px-1 pb-1 font-mono text-xs uppercase tracking-wide text-foreground-muted"
            >
              {gt`Active · ${{ count: active.length }}`}
            </Text>
            {rows(active)}
          </View>
        ) : null}
        {recent.length > 0 && (hasCurrent || recent.length > 1) ? (
          <View className="gap-1">
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: recentOpen, disabled: !hasCurrent }}
              disabled={!hasCurrent}
              onPress={() => setShowsRecent((open) => !open)}
              className="min-h-11 flex-row items-center justify-between px-1 active:opacity-70"
            >
              <Text className="font-mono text-xs uppercase tracking-wide text-foreground-muted">
                {gt`Recent · ${{ count: recent.length }}`}
              </Text>
              {hasCurrent ? (
                <SymbolView
                  name={recentOpen ? "chevron.down" : "chevron.right"}
                  size={12}
                  tintColorClassName="accent-foreground-muted"
                />
              ) : null}
            </Pressable>
            {recentOpen ? rows(recent) : null}
          </View>
        ) : null}
      </SheetScrollView>
    </Sheet>
  );
}

function WatchRow(props: {
  readonly watch: AwakesWatchRecord;
  readonly environmentId: EnvironmentId;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  const palette = useAccentPalette();
  const { watch } = props;
  const deadline = watch.status === "active" && !isPausedAwake(watch) ? awakeDeadline(watch) : null;
  const nowMs = useVisibleSecondClock(deadline !== null, (clientMs) =>
    awakeCountdownTick(deadline, toServerClock(props.environmentId, clientMs)),
  );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.selected }}
      onPress={props.onPress}
      className={cn(
        "min-h-11 flex-row items-center gap-3 overflow-hidden rounded-xl px-3.5 py-2.5 active:opacity-70",
        props.selected && "bg-subtle-strong",
      )}
    >
      {props.selected ? (
        <View
          className="absolute inset-y-0 start-0 w-[3px]"
          style={{ backgroundColor: palette.hero }}
        />
      ) : null}
      <View className="min-w-0 flex-1">
        <Text className="text-sm font-t3-medium" numberOfLines={1}>
          {watch.label}
        </Text>
        <Text className="text-xs text-foreground-muted" numberOfLines={1}>
          {[m(KIND_LABELS[watch.kind]), watch.currentState].filter(Boolean).join(" · ")}
        </Text>
      </View>
      <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">
        {deadline ? formatAwakeCountdown(deadline.at, nowMs) : m(statusLabel(watch))}
      </Text>
    </Pressable>
  );
}

/** Runs one command at a time on a watch and shows its result, or says why it failed. */
function useWatchCommand(threadRef: ScopedThreadRef, watchId: string) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = threadRef;
  const cancel = useAtomCommand(awakesCommands.cancel, { reportFailure: false });
  const complete = useAtomCommand(awakesCommands.complete, { reportFailure: false });
  const run = useAtomCommand(awakesCommands.run, { reportFailure: false });
  const [pending, setPending] = useState<"cancel" | "complete" | "run" | "drop" | null>(null);
  const send = {
    cancel: () => cancel({ environmentId, input: { watchId } }),
    drop: () => cancel({ environmentId, input: { watchId, wakeOnly: true } }),
    complete: () => complete({ environmentId, input: { watchId } }),
    run: () => run({ environmentId, input: { watchId } }),
  };
  const act = async (action: keyof typeof send) => {
    if (pending !== null) return;
    setPending(action);
    const result = await send[action]();
    setPending(null);
    if (result._tag === "Success") {
      applyAwakeUpdate(threadRef, result.value.watch);
    } else if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not update the watch`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
      );
    }
    refreshThreadAwakes(threadRef);
  };
  return { pending, act };
}

/** A wake the agent has not had, with the reason and the two ways out. */
function WaitingWake(props: {
  readonly watch: AwakesWatchRecord;
  readonly threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const palette = useAccentPalette();
  const { watch, threadRef } = props;
  const canOperate = !useEnvironmentScopeDenied(
    threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const { pending, act } = useWatchCommand(threadRef, watch.id);
  const since = watch.waitingWake?.since;
  const nowMs = useVisibleSecondClock(since !== undefined, (clientMs) =>
    toServerClock(threadRef.environmentId, clientMs),
  );
  const waited = formatAwakeElapsed(since, nowMs);
  return (
    <View
      className="gap-3 rounded-2xl border bg-warning p-4"
      style={{ borderColor: palette.urgent }}
    >
      <View className="gap-1">
        <View className="flex-row items-center gap-2">
          <View className="size-2 rounded-full" style={{ backgroundColor: palette.urgent }} />
          <Text
            accessibilityRole="header"
            className="shrink text-sm font-t3-bold text-warning-foreground"
          >
            {waited === null
              ? gt({ context: "a watch's message to the agent is held back" })`Wake waiting`
              : gt({
                  context: "a watch's message to the agent is held back",
                })`Wake waiting for ${{ time: waited }}`}
          </Text>
        </View>
        <Text className="font-t3-bold">{watch.label}</Text>
        {watch.failureMessage ? (
          <Text selectable className="text-sm">
            {watch.failureMessage}
          </Text>
        ) : null}
      </View>
      {runLetsOthersThrough(watch) ? (
        <Text className="text-sm text-foreground-secondary">
          <T>Running it also lets this thread's other watches wake it.</T>
        </Text>
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        {canRunWake(watch) ? (
          <Button
            tone="primary"
            label={gt`Run wake`}
            loading={pending === "run"}
            disabled={!canOperate || pending !== null}
            onPress={() => void act("run")}
          />
        ) : null}
        <Button
          tone="danger"
          label={gt({ context: "button, discards a waiting wake" })`Drop`}
          loading={pending === "drop"}
          disabled={!canOperate || pending !== null}
          onPress={() => void act("drop")}
        />
      </View>
    </View>
  );
}

function WatchInspector(props: {
  readonly watch: AwakesWatchRecord;
  readonly threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const m = useMessages();
  const palette = useAccentPalette();
  const { watch, threadRef } = props;
  const { environmentId } = threadRef;
  const isActive = watch.status === "active";
  const failed = watch.status === "failed" || watch.status === "expired";
  const canOperate = !useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const { pending, act } = useWatchCommand(threadRef, watch.id);

  return (
    <View className="gap-4">
      <View className="gap-2">
        <View className="flex-row items-center gap-2">
          <View className="rounded-full bg-subtle-strong px-2.5 py-1">
            <Text className="text-xs font-t3-medium text-foreground-secondary">
              {m(KIND_LABELS[watch.kind])}
            </Text>
          </View>
          <View
            className={cn(
              "rounded-full px-2.5 py-1",
              failed ? "bg-danger" : isActive ? "bg-warning" : "bg-subtle-strong",
            )}
          >
            <Text
              className={cn(
                "text-xs font-t3-medium",
                failed
                  ? "text-danger-foreground"
                  : isActive
                    ? "text-warning-foreground"
                    : "text-foreground-muted",
              )}
            >
              {m(statusLabel(watch))}
            </Text>
          </View>
        </View>
        <Text accessibilityRole="header" textRole="title" className="font-t3-bold">
          {watch.label}
        </Text>
        {watch.failureMessage && !hasWaitingWake(watch) ? (
          <Text
            selectable
            className={cn(
              "text-sm",
              isActive ? "text-warning-foreground" : "text-danger-foreground",
            )}
          >
            {watch.failureMessage}
          </Text>
        ) : null}
      </View>

      {watch.kind === "machine" && watch.currentState ? (
        <View className="gap-2.5 rounded-2xl border border-border bg-card p-4">
          <Text className="text-sm font-t3-medium text-foreground-muted">
            {isActive ? gt`Current state` : gt`Last state`}
          </Text>
          <View
            className="flex-row items-center gap-2.5 self-start rounded-xl border-2 border-border bg-subtle px-4 py-3"
            style={isActive ? { borderColor: palette.hero } : undefined}
          >
            <View
              className="size-2.5 rounded-full bg-icon-muted"
              style={isActive ? { backgroundColor: palette.urgent } : undefined}
            />
            <Text selectable className="shrink font-mono text-base">
              {watch.currentState}
            </Text>
          </View>
        </View>
      ) : null}

      <View className="gap-3 rounded-2xl border border-border bg-card p-4">
        <View className="flex-row flex-wrap items-center justify-between gap-2">
          <Text className="text-xs font-t3-bold uppercase tracking-wide">
            <T>Sensor gate</T>
          </Text>
          <LastCheck watch={watch} environmentId={environmentId} />
        </View>
        <View
          className="rounded-xl border border-border px-3.5 py-3"
          style={{ backgroundColor: palette.inset }}
        >
          <Text selectable className="font-mono text-sm">
            {watch.sensorSummary}
          </Text>
        </View>
        {isActive ? <WatchDeadline watch={watch} environmentId={environmentId} /> : null}
      </View>

      {watch.wakeInstruction ? (
        <View className="gap-1">
          <Text className="text-sm font-t3-medium text-foreground-muted">
            <T>When it wakes</T>
          </Text>
          <Text selectable className="text-sm">
            {watch.wakeInstruction}
          </Text>
        </View>
      ) : null}

      {isActive ? (
        <View className="flex-row flex-wrap gap-2">
          <Button
            label={gt({ context: "verb, marks a watch as done" })`Complete`}
            loading={pending === "complete"}
            disabled={!canOperate || pending !== null}
            onPress={() => void act("complete")}
          />
          <Button
            tone="danger"
            label={gt`Cancel Watch`}
            loading={pending === "cancel"}
            disabled={!canOperate || pending !== null}
            onPress={() => void act("cancel")}
          />
        </View>
      ) : null}
    </View>
  );
}

function LastCheck(props: {
  readonly watch: AwakesWatchRecord;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const { lastCheckedAt, lastExitCode } = props.watch;
  const nowMs = useVisibleSecondClock(Boolean(lastCheckedAt), (clientMs) =>
    toServerClock(props.environmentId, clientMs),
  );
  const elapsed = formatAwakeElapsed(lastCheckedAt, nowMs);
  return (
    <View className="rounded-full bg-subtle-strong px-2.5 py-1">
      <Text className="text-xs tabular-nums text-foreground-secondary">
        {elapsed === null
          ? gt`Not checked yet`
          : lastExitCode == null
            ? gt`last check ${{ elapsed }} ago`
            : gt`last check ${{ elapsed }} ago · exit ${{ code: lastExitCode }}`}
      </Text>
    </View>
  );
}

function WatchDeadline(props: {
  readonly watch: AwakesWatchRecord;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const palette = useAccentPalette();
  const deadline = awakeDeadline(props.watch);
  const nowMs = useVisibleSecondClock(deadline !== null, (clientMs) =>
    awakeCountdownTick(deadline, toServerClock(props.environmentId, clientMs)),
  );
  if (deadline === null) return null;
  const time = formatAwakeCountdown(deadline.at, nowMs) ?? "";
  return (
    <View className="gap-1.5">
      <View className="h-1.5 overflow-hidden rounded-full bg-subtle-strong">
        <View
          className="h-full rounded-full"
          style={{
            width: `${awakeProgress(deadline, nowMs) * 100}%`,
            backgroundColor: deadline.kind === "next" ? palette.info : palette.urgent,
          }}
        />
      </View>
      <Text className="font-mono text-xs tabular-nums text-foreground-muted">
        {deadline.kind === "next" ? gt`Next check in ${{ time }}` : gt`Expires in ${{ time }}`}
      </Text>
    </View>
  );
}
