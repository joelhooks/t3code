import { relayIcons } from "@t3tools/client-runtime/relay-icons";
import {
  relayGlyph,
  relayLabels,
  relaySummary,
  relayReply,
  type RelayBatch,
  type RelayLetter,
  type RelayMailView,
} from "@t3tools/client-runtime/relay-mail";
import { useState } from "react";
import { Image, Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { svgImageLoaderFor } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";

const glyphs = {
  ack: relayIcons.Ack,
  ask: relayIcons.Ask,
  crown: relayIcons.Crown,
  digest: relayIcons.Digest,
  mail: relayIcons.Mail,
};
type Reply = RelayMailView["reply"];

function Glyph({
  path,
  color,
  size = 20,
}: {
  path: (typeof relayIcons)[keyof typeof relayIcons];
  color: string;
  size?: number;
}) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="${color}" fill-rule="${path.fillRule}" d="${path.d}"/></svg>`;
  return (
    <Image
      image={svgImageLoaderFor("data:image/svg+xml," + encodeURIComponent(svg), size * 3)}
      layout={{ width: size, height: size }}
    />
  );
}

function Letter({ item, reply }: { item: RelayLetter; reply: Reply }) {
  const [expanded, setExpanded] = useState(false);
  const theme = useTheme();
  const m = useMessages();
  const color = item.askState === "open" ? theme.warningForeground : theme.primary;
  const summary = relaySummary(item);
  return (
    <View layout={{ padding: 10, gap: 6 }} style={{ background: theme.card, cornerRadius: 12 }}>
      <Pressable
        layout={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }}
        onPress={() => setExpanded(!expanded)}
      >
        <Glyph path={glyphs[relayGlyph(item)]} color={color} />
        <View layout={{ flex: 1, gap: 4 }}>
          <View layout={{ flexDirection: "row", gap: 8 }}>
            <Text
              fontSize={13}
              fontWeight="medium"
              color={theme.foreground}
              numberOfLines={1}
              layout={{ flexShrink: 1 }}
            >
              {item.sender}
            </Text>
            {item.askState && (
              <Text fontSize={12} color={color}>
                {m(relayLabels[item.askState])}
              </Text>
            )}
          </View>
          <Text fontSize={14} color={theme.foreground} numberOfLines={1}>
            {summary}
          </Text>
        </View>
        <Text color={theme.secondary}>{expanded ? "−" : "+"}</Text>
      </Pressable>
      {expanded && (
        <Text fontSize={14} color={theme.foreground}>
          {item.body || summary}
        </Text>
      )}
      {reply && (
        <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
          {(["sender", "all"] as const).map((scope) => (
            <Pressable
              key={scope}
              layout={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 44 }}
              onPress={() => reply(relayReply(item, scope))}
            >
              <Glyph
                path={scope === "sender" ? relayIcons.Reply : relayIcons.ReplyAll}
                color={theme.primary}
                size={16}
              />
              <Text fontSize={13} color={theme.primary}>
                {m(relayLabels[scope])}
              </Text>
            </Pressable>
          ))}
        </View>
      )}
    </View>
  );
}

export function RelayMailCards({ batch, reply }: { batch: RelayBatch; reply: Reply }) {
  const [showQuiet, setShowQuiet] = useState(false);
  const theme = useTheme();
  const m = useMessages();
  const letter = (item: RelayLetter) => <Letter key={item.mailId} item={item} reply={reply} />;
  return (
    <View layout={{ gap: 8, marginBottom: 8 }}>
      {batch.direct.map(letter)}
      {batch.quiet.length > 0 && (
        <Pressable
          onPress={() => setShowQuiet(!showQuiet)}
          layout={{
            flexDirection: "row",
            gap: 8,
            minHeight: 44,
            alignItems: "center",
            paddingLeft: 10,
            paddingRight: 10,
          }}
          style={{ background: theme.groupedCard, cornerRadius: 10 }}
        >
          <Glyph path={relayIcons.Quiet} color={theme.secondary} />
          <Text fontSize={13} color={theme.secondary} layout={{ flex: 1 }}>
            {m(relayLabels.quiet(batch.quiet.length))}
          </Text>
          <Text color={theme.secondary}>{showQuiet ? "−" : "+"}</Text>
        </Pressable>
      )}
      {showQuiet && batch.quiet.map(letter)}
    </View>
  );
}
