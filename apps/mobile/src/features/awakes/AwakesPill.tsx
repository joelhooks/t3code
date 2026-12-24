import {
  awakeCountdownTick,
  awakeDeadline,
  awakesPillFocus,
  formatAwakeCountdown,
  groupAwakes,
  pausedAwakesLabel,
} from "@t3tools/client-runtime/cartridges";
import { toServerClock } from "@t3tools/client-runtime/clock";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useIsFocused } from "@react-navigation/native";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useAccentPalette } from "../settings/appearance/useAccentPalette";
import { useVisibleSecondClock } from "../threads/use-visible-second-clock";
import { useThreadAwakes } from "./awakesStore";

/** A wake to run or drop, else a paused watch, else what the thread is waiting on. */
export function AwakesPill(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const palette = useAccentPalette();
  const groups = groupAwakes(useThreadAwakes(props.threadRef, useIsFocused()));
  const { active } = groups;
  const focus = awakesPillFocus(groups);
  const deadline = focus?.kind === "watching" ? awakeDeadline(focus.watch) : null;
  const nowMs = useVisibleSecondClock(deadline !== null, (clientMs) =>
    awakeCountdownTick(deadline, toServerClock(props.threadRef.environmentId, clientMs)),
  );
  if (focus === null) return null;
  const { kind, watch, count } = focus;
  const needsAttention = kind === "wake";
  const countdown = deadline && formatAwakeCountdown(deadline.at, nowMs);
  const summary = [
    needsAttention
      ? gt({
          context: "a watch's message to the agent is held back",
        })`${plural({ count }, { "=1": "Wake waiting", other: part`${{ count }} wakes waiting` })}`
      : kind === "paused"
        ? messages(pausedAwakesLabel(count, active.length))
        : gt({ context: "thread is waiting on a watch" })`Waiting`,
    kind === "watching" ? watch.currentState || watch.label : watch.label,
    countdown,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <View pointerEvents="box-none" className="flex-row px-4 pb-2">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={summary}
        accessibilityHint={gt`Shows this thread's watches`}
        hitSlop={8}
        onPress={props.onOpen}
        className={cn(
          "min-h-8 shrink flex-row items-center gap-2 rounded-full border px-3 active:opacity-70",
          needsAttention ? "bg-warning" : "border-border bg-card",
        )}
        style={needsAttention ? { borderColor: palette.urgent } : undefined}
      >
        {kind === "paused" ? (
          <SymbolView name="pause.fill" size={10} tintColorClassName="accent-warning-foreground" />
        ) : (
          <View
            className="size-2 shrink-0 rounded-full"
            style={{
              backgroundColor:
                !needsAttention && watch.kind === "repeat" ? palette.info : palette.urgent,
            }}
          />
        )}
        <Text
          className={cn(
            "shrink text-xs font-t3-medium tabular-nums",
            needsAttention ? "text-warning-foreground" : "text-foreground-secondary",
          )}
          numberOfLines={1}
        >
          {summary}
        </Text>
        {kind === "watching" && active.length > 1 ? (
          <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">
            {`+${active.length - 1}`}
          </Text>
        ) : null}
        <SymbolView
          name="chevron.right"
          size={10}
          tintColorClassName={
            needsAttention ? "accent-warning-foreground" : "accent-foreground-muted"
          }
        />
      </Pressable>
    </View>
  );
}
