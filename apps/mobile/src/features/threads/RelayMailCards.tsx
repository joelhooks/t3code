import { useState } from "react";
import {
  relayGlyph,
  relayLabels,
  relaySummary,
  relayReply,
  type RelayBatch,
  type RelayLetter,
  type RelayMailView,
} from "@t3tools/client-runtime/relay-mail";
import {
  RelayAckIcon,
  RelayAskIcon,
  RelayCrownIcon,
  RelayDigestIcon,
  RelayMailIcon,
  RelayQuietIcon,
  RelayReplyAllIcon,
  RelayReplyIcon,
} from "./RelayIcons";

import { useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";

const glyphs = {
  ack: RelayAckIcon,
  ask: RelayAskIcon,
  crown: RelayCrownIcon,
  digest: RelayDigestIcon,
  mail: RelayMailIcon,
};
const actions = { sender: RelayReplyIcon, all: RelayReplyAllIcon };
type Reply = RelayMailView["reply"];

function Letter({ item, reply }: { item: RelayLetter; reply: Reply }) {
  const [expanded, setExpanded] = useState(false);
  const m = useMessages();
  const Glyph = glyphs[relayGlyph(item)];
  const ask = item.askState === "open";
  const summary = relaySummary(item);
  return (
    <View className="rounded-xl border border-border bg-card">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        className="flex-row items-center gap-2 px-3 py-2.5"
        onPress={() => setExpanded(!expanded)}
      >
        <Glyph size={24} colorClassName={ask ? "accent-warning-foreground" : "accent-primary"} />
        <View className="min-w-0 flex-1 gap-1">
          <View className="flex-row flex-wrap items-center gap-2">
            <Text
              className="shrink rounded-md bg-grouped-card px-1.5 py-0.5 font-t3-medium text-xs"
              numberOfLines={1}
            >
              {item.sender}
            </Text>
            {item.askState && (
              <Text
                className={
                  ask
                    ? "rounded-full bg-warning px-2 py-0.5 font-t3-medium text-2xs text-warning-foreground"
                    : "text-2xs text-foreground-muted"
                }
              >
                {m(relayLabels[item.askState])}
              </Text>
            )}
          </View>
          <Text className="text-sm" numberOfLines={1}>
            {summary}
          </Text>
        </View>
        <Text className="text-foreground-muted">{expanded ? "−" : "+"}</Text>
      </Pressable>
      {expanded && (
        <Text selectable className="px-3 pb-3 text-sm">
          {item.body || summary}
        </Text>
      )}
      {reply && (
        <View className="flex-row flex-wrap gap-x-4 border-t border-border-subtle px-3">
          {(["sender", "all"] as const).map((scope) => {
            const Icon = actions[scope];
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={[m(relayLabels[scope]), item.sender, summary].join(", ")}
                key={scope}
                className="min-h-[44px] android:min-h-[48px] active:opacity-70 flex-row items-center gap-1"
                onPress={() => reply(relayReply(item, scope))}
              >
                <Icon size={18} colorClassName="accent-primary" />
                <Text className="font-t3-medium text-xs text-primary-text">
                  {m(relayLabels[scope])}
                </Text>
              </Pressable>
            );
          })}
        </View>
      )}
    </View>
  );
}

export function RelayMailCards({ batch, reply }: { batch: RelayBatch; reply: Reply }) {
  const [showQuiet, setShowQuiet] = useState(false);
  const m = useMessages();
  const letter = (item: RelayLetter) => <Letter key={item.mailId} item={item} reply={reply} />;
  return (
    <View className="mb-2 w-full max-w-lg gap-2 self-end">
      {batch.direct.map(letter)}
      {batch.quiet.length > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={m(relayLabels.quiet(batch.quiet.length))}
          accessibilityState={{ expanded: showQuiet }}
          onPress={() => setShowQuiet(!showQuiet)}
          className="min-h-[44px] android:min-h-[48px] active:opacity-70 flex-row items-center gap-2 rounded-lg bg-grouped-card px-3"
        >
          <RelayQuietIcon colorClassName="accent-foreground-muted" />
          <Text className="flex-1 text-xs text-foreground-muted">
            {m(relayLabels.quiet(batch.quiet.length))}
          </Text>
          <Text className="text-foreground-muted">{showQuiet ? "−" : "+"}</Text>
        </Pressable>
      )}
      {showQuiet && batch.quiet.map(letter)}
    </View>
  );
}
