import { useState } from "react";
import {
  relayGlyph,
  relayLabels,
  relayMetaLine,
  relaySenderLabel,
  relaySummary,
  type RelayBatch,
  type RelayLetter,
} from "@t3tools/client-runtime/relay-mail";
import {
  RelayAckIcon,
  RelayAskIcon,
  RelayCrownIcon,
  RelayDigestIcon,
  RelayMailIcon,
  RelayQuietIcon,
} from "./RelayIcons";

import { useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import {
  SelectableMarkdownText,
  type NativeMarkdownTextStyle,
} from "../../native/SelectableMarkdownText";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";

const glyphs = {
  ack: RelayAckIcon,
  ask: RelayAskIcon,
  crown: RelayCrownIcon,
  digest: RelayDigestIcon,
  mail: RelayMailIcon,
};

function RelayMarkdownBody(props: {
  readonly markdown: string;
  readonly textStyle?: NativeMarkdownTextStyle | undefined;
  readonly onLinkPress?: ((href: string) => void) | undefined;
}) {
  const previewStyles = useMarkdownPreviewStyles();
  const openLink = useOpenPullRequest();
  return (
    <SelectableMarkdownText
      markdown={props.markdown}
      textStyle={props.textStyle ?? previewStyles.nativeTextStyle}
      onLinkPress={props.onLinkPress ?? ((href) => void openLink(href))}
      preserveSoftBreaks
    />
  );
}

function Letter({
  item,
  markdownTextStyle,
  onLinkPress,
}: {
  item: RelayLetter;
  markdownTextStyle?: NativeMarkdownTextStyle | undefined;
  onLinkPress?: ((href: string) => void) | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const m = useMessages();
  const Glyph = glyphs[relayGlyph(item)];
  const ask = item.askState === "open";
  const summary = relaySummary(item);
  const senderLabel = relaySenderLabel(item);
  const metaLine = relayMetaLine(item);
  return (
    <View className="w-full rounded-lg border border-border bg-card">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        className="min-h-[44px] android:min-h-[48px] flex-row items-center gap-2 px-3 py-1.5"
        onPress={() => setExpanded(!expanded)}
      >
        <Glyph size={18} colorClassName={ask ? "accent-warning-foreground" : "accent-primary"} />
        <Text
          className="max-w-[220px] shrink rounded bg-grouped-card px-1.5 py-0.5 font-t3-medium text-xs"
          numberOfLines={1}
        >
          {senderLabel}
        </Text>
        {item.askState && (
          <Text
            className={
              ask
                ? "shrink-0 rounded-full bg-warning px-1.5 py-0.5 font-t3-medium text-2xs text-warning-foreground"
                : "shrink-0 text-2xs text-foreground-muted"
            }
          >
            {m(relayLabels[item.askState])}
          </Text>
        )}
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
          {summary}
        </Text>
        <Text className="text-foreground-muted">{expanded ? "−" : "+"}</Text>
      </Pressable>
      {expanded && (
        <View className="gap-1.5 border-t border-border-subtle px-3 py-2.5">
          {metaLine.length > 0 && (
            <Text selectable className="text-xs text-foreground-muted">
              {metaLine}
            </Text>
          )}
          <RelayMarkdownBody
            markdown={item.body || summary}
            textStyle={markdownTextStyle}
            onLinkPress={onLinkPress}
          />
        </View>
      )}
    </View>
  );
}

export function RelayMailCards({
  batch,
  markdownTextStyle,
  onLinkPress,
}: {
  batch: RelayBatch;
  markdownTextStyle?: NativeMarkdownTextStyle | undefined;
  onLinkPress?: ((href: string) => void) | undefined;
}) {
  const [showQuiet, setShowQuiet] = useState(false);
  const m = useMessages();
  const letter = (item: RelayLetter) => (
    <Letter
      key={item.mailId}
      item={item}
      markdownTextStyle={markdownTextStyle}
      onLinkPress={onLinkPress}
    />
  );
  return (
    <View className="mb-2 w-full gap-1.5">
      {batch.direct.map(letter)}
      {batch.quiet.length > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={m(relayLabels.quiet(batch.quiet.length))}
          accessibilityState={{ expanded: showQuiet }}
          onPress={() => setShowQuiet(!showQuiet)}
          className="min-h-[44px] android:min-h-[48px] active:opacity-70 w-full flex-row items-center gap-2 rounded-lg bg-grouped-card px-3"
        >
          <RelayQuietIcon size={18} colorClassName="accent-foreground-muted" />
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
