import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { useAccentPalette } from "../settings/appearance/useAccentPalette";

export function HomeThreadTabs(props: {
  readonly selected: "chat" | "inbox";
  readonly waitingCount: number;
  readonly onSelect: (tab: "chat" | "inbox") => void;
}) {
  const gt = useGT();
  const palette = useAccentPalette();
  const inbox = gt({ context: "decisions waiting for the user" })`Inbox`;
  const tabs = [
    { value: "chat", label: gt({ context: "conversation tab" })`Chat` },
    {
      value: "inbox",
      label: props.waitingCount > 0 ? `${inbox} · ${props.waitingCount}` : inbox,
    },
  ] as const;
  return (
    <View
      accessibilityRole="tablist"
      className="h-11 flex-row rounded-full bg-subtle-strong p-[3px]"
    >
      {tabs.map((tab) => {
        const selected = tab.value === props.selected;
        return (
          <Pressable
            key={tab.value}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            onPress={() => props.onSelect(tab.value)}
            className="flex-1 items-center justify-center rounded-full px-3 active:opacity-70"
            style={selected ? { backgroundColor: palette.hero } : undefined}
          >
            <Text
              numberOfLines={1}
              className={cn(
                "text-sm tabular-nums",
                selected ? "font-t3-semibold" : "font-t3-medium text-foreground-secondary",
              )}
              style={selected ? { color: palette.onHero } : undefined}
            >
              {tab.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
