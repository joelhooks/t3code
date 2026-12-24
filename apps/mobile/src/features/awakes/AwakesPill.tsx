import {
  awakeCountdownTick,
  awakeDeadline,
  formatAwakeCountdown,
  groupAwakes,
} from "@t3tools/client-runtime/cartridges";
import { toServerClock } from "@t3tools/client-runtime/clock";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useIsFocused } from "@react-navigation/native";
import { part, plural, useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useAccentPalette } from "../settings/appearance/useAccentPalette";
import { useVisibleSecondClock } from "../threads/use-visible-second-clock";
import { useThreadAwakes } from "./awakesStore";

/** A wake to run or drop, else what the thread is waiting on. Shows nothing without either. */
export function AwakesPill(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const palette = useAccentPalette();
  const { waiting, active } = groupAwakes(useThreadAwakes(props.threadRef, useIsFocused()));
  const needsAttention = waiting.length > 0;
  const [watch] = needsAttention ? waiting : active;
  const deadline = watch && !needsAttention ? awakeDeadline(watch) : null;
  const nowMs = useVisibleSecondClock(deadline !== null, (clientMs) =>
    awakeCountdownTick(deadline, toServerClock(props.threadRef.environmentId, clientMs)),
  );
  if (!watch) return null;
  const countdown = deadline && formatAwakeCountdown(deadline.at, nowMs);
  const summary = [
    needsAttention
      ? gt({
          context: "a watch's message to the agent is held back",
        })`${plural({ count: waiting.length }, { "=1": "Wake waiting", other: part`${{ count: waiting.length }} wakes waiting` })}`
      : gt({ context: "thread is waiting on a watch" })`Waiting`,
    needsAttention ? watch.label : watch.currentState || watch.label,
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
        <View
          className="size-2 shrink-0 rounded-full"
          style={{
            backgroundColor:
              !needsAttention && watch.kind === "repeat" ? palette.info : palette.urgent,
          }}
        />
        <Text
          className={cn(
            "shrink text-xs font-t3-medium tabular-nums",
            needsAttention ? "text-warning-foreground" : "text-foreground-secondary",
          )}
          numberOfLines={1}
        >
          {summary}
        </Text>
        {!needsAttention && active.length > 1 ? (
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
