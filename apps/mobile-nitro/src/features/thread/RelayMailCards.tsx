import { relayIcons } from "@t3tools/client-runtime/relay-icons";
import {
  relayGlyph,
  relayLabels,
  relayMetaLine,
  relaySenderLabel,
  relaySummary,
  type RelayBatch,
  type RelayLetter,
} from "@t3tools/client-runtime/relay-mail";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useState } from "react";
import { Image, Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { svgImageLoaderFor } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Markdown } from "../markdown/Markdown.tsx";
import { MessageMarkdown } from "./MessageMarkdown.tsx";

const glyphs = {
  ack: relayIcons.Ack,
  ask: relayIcons.Ask,
  crown: relayIcons.Crown,
  digest: relayIcons.Digest,
  mail: relayIcons.Mail,
};

function Glyph({
  path,
  color,
  size = 18,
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

function Letter({
  item,
  threadRef,
}: {
  item: RelayLetter;
  threadRef?: ScopedThreadRef | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const theme = useTheme();
  const m = useMessages();
  const color = item.askState === "open" ? theme.warningForeground : theme.primary;
  const summary = relaySummary(item);
  const senderLabel = relaySenderLabel(item);
  const metaLine = relayMetaLine(item);
  const body = item.body || summary;
  return (
    <View
      layout={{ paddingLeft: 10, paddingRight: 10, paddingTop: 4, paddingBottom: 4, gap: 6 }}
      style={{ background: theme.card, cornerRadius: 10 }}
    >
      <Pressable
        layout={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 40 }}
        onPress={() => setExpanded(!expanded)}
      >
        <Glyph path={glyphs[relayGlyph(item)]} color={color} />
        <Text
          fontSize={12}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          layout={{ maxWidth: 220, flexShrink: 1 }}
        >
          {senderLabel}
        </Text>
        {item.askState && (
          <Text fontSize={11} color={color} layout={{ flexShrink: 0 }}>
            {m(relayLabels[item.askState])}
          </Text>
        )}
        <Text fontSize={12} color={theme.secondary} numberOfLines={1} layout={{ flex: 1 }}>
          {summary}
        </Text>
        <Text color={theme.secondary}>{expanded ? "−" : "+"}</Text>
      </Pressable>
      {expanded && (
        <View layout={{ paddingBottom: 6, gap: 6 }}>
          {metaLine.length > 0 && (
            <Text fontSize={12} color={theme.secondary}>
              {metaLine}
            </Text>
          )}
          {threadRef ? (
            <MessageMarkdown threadRef={threadRef} text={body} />
          ) : (
            <Markdown text={body} />
          )}
        </View>
      )}
    </View>
  );
}

export function RelayMailCards({
  batch,
  threadRef,
}: {
  batch: RelayBatch;
  threadRef?: ScopedThreadRef | undefined;
}) {
  const [showQuiet, setShowQuiet] = useState(false);
  const theme = useTheme();
  const m = useMessages();
  const letter = (item: RelayLetter) => (
    <Letter key={item.mailId} item={item} threadRef={threadRef} />
  );
  return (
    <View layout={{ gap: 6, marginBottom: 8 }}>
      {batch.direct.map(letter)}
      {batch.quiet.length > 0 && (
        <Pressable
          onPress={() => setShowQuiet(!showQuiet)}
          layout={{
            flexDirection: "row",
            gap: 8,
            minHeight: 40,
            alignItems: "center",
            paddingLeft: 10,
            paddingRight: 10,
          }}
          style={{ background: theme.groupedCard, cornerRadius: 10 }}
        >
          <Glyph path={relayIcons.Quiet} color={theme.secondary} />
          <Text fontSize={12} color={theme.secondary} layout={{ flex: 1 }}>
            {m(relayLabels.quiet(batch.quiet.length))}
          </Text>
          <Text color={theme.secondary}>{showQuiet ? "−" : "+"}</Text>
        </Pressable>
      )}
      {showQuiet && batch.quiet.map(letter)}
    </View>
  );
}
