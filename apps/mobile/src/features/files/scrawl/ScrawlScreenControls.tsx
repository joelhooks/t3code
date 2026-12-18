import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { ComposerSurface } from "../../../components/ComposerSurface";
import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText } from "../../../components/ui/AppText";
import { IconButton } from "../../../components/ui/IconButton";
import { CompactVoiceWaveform } from "../../voice-input/ComposerDictationControl";
import type { useScrawlDictation } from "../../voice-input/useScrawlDictation";
import { resolveVoiceComposerPresentation } from "../../voice-input/voiceInputPresentation";
import type { ScrawlTool } from "./ScrawlCanvas";
import { scrawlClock } from "./ScrawlControls";
import { useScrawlScreenInsets } from "./useScrawlScreenInsets";

export function ScrawlScreenControls(props: {
  readonly voice: ReturnType<typeof useScrawlDictation>;
  readonly tool: ScrawlTool;
  readonly busy: boolean;
  readonly hasInk: boolean;
  readonly hasNarration: boolean;
  readonly count: number;
  readonly notice: string | null;
  readonly threadTitle: string;
  readonly onCancel: () => void;
  readonly onReview: () => void;
  readonly onStart: () => void;
  readonly onTool: (tool: ScrawlTool) => void;
  readonly onUndo: () => void;
  readonly onClear: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const bounds = useScrawlScreenInsets(true);
  const [atTop, setAtTop] = useState(false);
  const { voice, tool, hasInk, count } = props;
  const recording = voice.state.phase === "recording";
  const disabled = props.busy || (voice.isBusy && !recording);
  const canRecord = voice.isAvailable && voice.state.errorAction !== "settings";
  const elapsed = recording ? scrawlClock(voice.elapsedSeconds * 1000) : null;
  const saved = gt`${{ count }} saved`;
  const showMicHint = !disabled && !recording && canRecord && !props.hasNarration && count === 0;
  const destination = gt`Send to ${{ thread: props.threadTitle.trim() || gt`Untitled thread` }}`;
  const note = props.notice ?? voice.state.error;
  const actions = [
    {
      tool: "scroll",
      icon: "hand.raised",
      label: hasInk ? gt`Save screenshot and resume browsing` : gt`Resume browsing`,
    },
    { tool: "pen", icon: "pencil", label: gt`Draw freehand` },
    { tool: "arrow", icon: "arrow.up.right", label: gt`Draw an arrow` },
  ] as const;

  return (
    <View
      pointerEvents="box-none"
      className="absolute items-center"
      style={{
        left: bounds.left + 5,
        right: bounds.right + 5,
        ...(atTop
          ? { top: bounds.top + (tool === "scroll" ? 58 : 8) }
          : { bottom: bounds.bottom + (tool === "scroll" ? 86 : 8) }),
      }}
    >
      <View
        pointerEvents="box-none"
        className="w-full gap-2"
        style={{ maxWidth: 360, flexDirection: atTop ? "column-reverse" : "column" }}
      >
        {note ? (
          <View className="rounded-2xl border border-border bg-card px-4 py-2">
            <AppText accessibilityRole="alert" className="text-sm">
              {note}
            </AppText>
          </View>
        ) : null}
        <ComposerSurface animateLayout={false} style={{ borderRadius: 28, padding: 5 }}>
          <View className="flex-row items-center">
            <IconButton
              minimumSize={44}
              icon="xmark"
              accessibilityLabel={gt`Cancel Markup`}
              onPress={props.onCancel}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={atTop ? gt`Move controls to bottom` : gt`Move controls to top`}
              accessibilityValue={{
                text: [destination, elapsed, saved].filter(Boolean).join(" · "),
              }}
              onPress={() => setAtTop(!atTop)}
              className="min-h-[44px] min-w-0 flex-1 justify-center gap-0.5 px-1 active:opacity-60"
            >
              <View className="flex-row items-center gap-1">
                <AppText numberOfLines={2} className="shrink text-sm font-t3-medium">
                  {destination}
                </AppText>
                <SymbolView
                  name={atTop ? "chevron.down" : "chevron.up"}
                  size={12}
                  tintColorClassName="accent-icon-muted"
                />
              </View>
              <View className="flex-row items-center gap-2">
                {elapsed ? (
                  <>
                    <CompactVoiceWaveform audioLevels={voice.audioLevels} />
                    <AppText className="text-sm font-t3-medium tabular-nums">{elapsed}</AppText>
                  </>
                ) : null}
                <AppText
                  numberOfLines={showMicHint ? 2 : 1}
                  className="shrink text-xs text-foreground-muted tabular-nums"
                >
                  {showMicHint ? gt`Tap the mic to record` : saved}
                </AppText>
              </View>
            </Pressable>
            {disabled ? (
              <View
                accessible
                accessibilityRole="progressbar"
                accessibilityLabel={
                  (props.busy
                    ? null
                    : resolveVoiceComposerPresentation(voice.state, m).statusLabel) ??
                  gt`Preparing preview…`
                }
                className="size-12 items-center justify-center"
              >
                <AppActivityIndicator size="small" />
              </View>
            ) : recording ? (
              <IconButton
                minimumSize={44}
                icon="stop.fill"
                variant="danger"
                accessibilityLabel={gt`Stop recording and review`}
                onPress={props.onReview}
              />
            ) : (
              <>
                {!props.hasNarration ? (
                  <IconButton
                    minimumSize={44}
                    icon="mic"
                    accessibilityLabel={
                      canRecord ? gt`Record narration` : gt`Voice input is unavailable.`
                    }
                    disabled={!canRecord}
                    onPress={props.onStart}
                  />
                ) : null}
                <IconButton
                  minimumSize={44}
                  icon="checkmark"
                  variant="primary"
                  accessibilityLabel={gt`Review markup`}
                  disabled={!hasInk && count === 0 && !(props.hasNarration && tool !== "scroll")}
                  onPress={props.onReview}
                />
              </>
            )}
          </View>
          <View className="flex-row flex-wrap items-center justify-evenly">
            <View className="flex-row items-center">
              {actions.map((action) => (
                <IconButton
                  minimumSize={44}
                  key={action.tool}
                  icon={action.icon}
                  accessibilityLabel={action.label}
                  selected={tool === action.tool}
                  variant={tool === action.tool ? "primary" : "standard"}
                  disabled={disabled}
                  onPress={() => props.onTool(action.tool)}
                />
              ))}
            </View>
            <View className="flex-row items-center">
              <IconButton
                minimumSize={44}
                icon="arrow.uturn.backward"
                accessibilityLabel={gt`Undo last mark`}
                disabled={disabled || !hasInk}
                onPress={props.onUndo}
              />
              <IconButton
                minimumSize={44}
                icon="trash"
                accessibilityLabel={gt`Clear all marks`}
                disabled={disabled || !hasInk}
                onPress={props.onClear}
              />
            </View>
          </View>
        </ComposerSurface>
      </View>
    </View>
  );
}
