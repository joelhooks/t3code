import {
  awakeCountdownTick,
  awakeDeadline,
  formatAwakeCountdown,
  orderActiveAwakes,
} from "@t3tools/client-runtime/cartridges";
import { toServerClock } from "@t3tools/client-runtime/clock";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useIsFocused } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useAccentPalette } from "../settings/appearance/useAccentPalette";
import { useVisibleSecondClock } from "../threads/use-visible-second-clock";
import { useThreadAwakes } from "./awakesStore";

/** What the thread is waiting on, above its composer. Shows nothing without an active watch. */
export function AwakesPill(props: {
  readonly threadRef: ScopedThreadRef;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const palette = useAccentPalette();
  const active = orderActiveAwakes(useThreadAwakes(props.threadRef, useIsFocused()));
  const [watch] = active;
  const deadline = watch ? awakeDeadline(watch) : null;
  const nowMs = useVisibleSecondClock(deadline !== null, (clientMs) =>
    awakeCountdownTick(deadline, toServerClock(props.threadRef.environmentId, clientMs)),
  );
  if (!watch) return null;
  const countdown = deadline && formatAwakeCountdown(deadline.at, nowMs);
  const summary = [
    gt({ context: "thread is waiting on a watch" })`Waiting`,
    watch.currentState || watch.label,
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
        className="min-h-8 shrink flex-row items-center gap-2 rounded-full border border-border bg-card px-3 active:opacity-70"
      >
        <View
          className="size-2 shrink-0 rounded-full"
          style={{ backgroundColor: watch.kind === "repeat" ? palette.info : palette.urgent }}
        />
        <Text
          className="shrink text-xs font-t3-medium tabular-nums text-foreground-secondary"
          numberOfLines={1}
        >
          {summary}
        </Text>
        {active.length > 1 ? (
          <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">
            {`+${active.length - 1}`}
          </Text>
        ) : null}
        <SymbolView name="chevron.right" size={10} tintColorClassName="accent-foreground-muted" />
      </Pressable>
    </View>
  );
}
