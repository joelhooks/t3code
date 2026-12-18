import { Image } from "expo-image";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { FilePreviewModal, type FilePreviewSource } from "../../../components/ui/FilePreviewModal";
import { IconButton } from "../../../components/ui/IconButton";
import { useBarOverlap, useSheetContentBottomInset } from "../../../components/ui/useBarInset";
import { deriveBottomControlInsets } from "../../../lib/reserved-regions";
import { useNativeColumnLayoutMetrics } from "../../../native/native-layout-metrics";
import { NativeScrollView } from "../../../native/NativeScrollViewMarker";
import { scrawlClock } from "./ScrawlControls";
import { useScrawlScreenInsets } from "./useScrawlScreenInsets";
import type { ScrawlPayload, ScrawlDeliveryResult } from "./useScrawlDelivery";

export function ScrawlReview(props: {
  readonly payload: ScrawlPayload;
  readonly partial: boolean;
  readonly canSend: boolean;
  readonly threadTitle: string | null;
  readonly shared: boolean;
  readonly status: ScrawlDeliveryResult | "sending" | null;
  readonly onRemove: (uri: string) => void;
  readonly onSend: () => void;
  readonly onDiscard: () => void;
}) {
  const gt = useGT();
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  const overlap = useBarOverlap();
  const insets = useScrawlScreenInsets();
  const bottom = useSheetContentBottomInset();
  const column = deriveBottomControlInsets(useNativeColumnLayoutMetrics());
  const fullScreen = props.payload.source === "screen";
  const bounds = fullScreen ? insets : column;
  const { frames, segments, text } = props.payload;
  const gallery = frames.map((frame) => ({
    kind: "image" as const,
    uri: frame.uri,
    name: scrawlClock(frame.atMs),
    mimeType: frame.mimeType,
  }));
  const sending = props.status === "sending";
  const thread =
    props.threadTitle === null ? gt`this thread` : props.threadTitle.trim() || gt`Untitled thread`;
  const warning =
    props.status === "unconfirmed"
      ? gt`Delivery is unconfirmed. Check this thread before retrying.`
      : props.status === "queue-held"
        ? gt`Resume the paused queue in this thread before sending.`
        : props.status === "audience-changed"
          ? gt`The thread changed. Check who can see your markup before sending again.`
          : props.status === "failed"
            ? gt`Could not send your markup. Try again.`
            : !props.canSend || props.status === "unavailable"
              ? gt`Reconnect to a writable thread to send your markup.`
              : null;

  return (
    <View
      className="absolute inset-0 bg-screen"
      style={{
        paddingTop: fullScreen ? insets.top : overlap,
        paddingLeft: fullScreen ? insets.left : 0,
        paddingRight: fullScreen ? insets.right : 0,
      }}
      accessibilityViewIsModal
    >
      <NativeScrollView
        contentInsetAdjustmentBehavior="never"
        contentContainerStyle={{
          padding: 16,
          gap: 16,
          maxWidth: 820,
          alignSelf: "center",
          width: "100%",
        }}
      >
        {fullScreen ? (
          <AppText accessibilityRole="header" className="font-t3-semibold text-xl">
            {gt`Review markup`}
          </AppText>
        ) : null}
        <AppText className="font-t3-medium text-base">{gt`Send to ${{ thread }}`}</AppText>
        {props.partial ? (
          <AppText className="text-sm text-foreground-muted" accessibilityRole="alert">
            {gt`Some views were skipped. Check the screenshots before sending.`}
          </AppText>
        ) : null}
        <View className="flex-row flex-wrap gap-3">
          {frames.map((frame, index) => {
            const time = scrawlClock(frame.atMs);
            return (
              <View
                key={frame.uri}
                className="overflow-hidden rounded-2xl border border-border bg-card"
                style={{ flexBasis: 134, flexGrow: 1, maxWidth: frames.length === 1 ? 400 : 240 }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Preview screenshot at ${{ time }}`}
                  onPress={() => setPreview({ ...gallery[index]!, gallery })}
                  className="active:opacity-70"
                >
                  <Image
                    source={{ uri: frame.uri }}
                    style={{
                      height: frames.length === 1 ? 320 : fullScreen ? 224 : 160,
                      width: "100%",
                    }}
                    contentFit="contain"
                    cachePolicy="none"
                  />
                </Pressable>
                <View className="min-h-[44px] flex-row items-center justify-between border-t border-border pl-3">
                  <AppText className="shrink text-sm font-t3-medium tabular-nums">{time}</AppText>
                  {frames.length > 1 ? (
                    <IconButton
                      minimumSize={44}
                      icon="xmark"
                      disabled={sending || props.status === "unconfirmed"}
                      onPress={() => props.onRemove(frame.uri)}
                      accessibilityLabel={gt`Remove screenshot at ${{ time }}`}
                    />
                  ) : null}
                </View>
              </View>
            );
          })}
        </View>
        {segments.length ? (
          segments.map((part) => (
            <View className="gap-1" key={`${part.startMs}-${part.endMs}`}>
              <AppText className="text-xs font-t3-medium text-foreground-muted tabular-nums">
                {scrawlClock(part.startMs)} – {scrawlClock(part.endMs)}
              </AppText>
              <AppText className="text-base leading-relaxed">{part.text}</AppText>
            </View>
          ))
        ) : text.trim() ? (
          <View className="gap-1">
            <AppText className="text-xs text-foreground-muted">{gt`Narration without timestamps`}</AppText>
            <AppText className="text-base leading-relaxed">{text}</AppText>
          </View>
        ) : null}
      </NativeScrollView>
      <View
        className="gap-2 border-t border-border bg-screen px-3 pt-3"
        style={{
          paddingBottom: Math.max(bottom, bounds.bottom),
          marginLeft: fullScreen ? 0 : bounds.left,
          marginRight: fullScreen ? 0 : bounds.right,
        }}
      >
        {props.shared ? (
          <AppText className="text-sm font-t3-medium" accessibilityRole="alert">
            {gt`Anyone with the guest link can see your markup.`}
          </AppText>
        ) : null}
        {warning ? (
          <AppText className="text-sm text-center" accessibilityRole="alert">
            {warning}
          </AppText>
        ) : null}
        <View className="flex-row flex-wrap items-center justify-between gap-2">
          <Button
            tone="text"
            label={gt`Discard`}
            accessibilityLabel={gt`Discard markup`}
            onPress={props.onDiscard}
            disabled={sending}
          />
          <Button
            tone="primary"
            icon="arrow.up"
            label={gt`Send markup`}
            accessibilityLabel={gt`Send markup to ${{ thread }}`}
            loading={sending}
            disabled={!props.canSend}
            onPress={props.onSend}
          />
        </View>
      </View>
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
    </View>
  );
}
