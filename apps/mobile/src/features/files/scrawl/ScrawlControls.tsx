import { useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Linking, Pressable, View } from "react-native";

import { ComposerSurface, useComposerBottomInset } from "../../../components/ComposerSurface";
import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText } from "../../../components/ui/AppText";
import { IconButton } from "../../../components/ui/IconButton";
import { useBarOverlap } from "../../../components/ui/useBarInset";
import { deriveBottomControlInsets } from "../../../lib/reserved-regions";
import { useNativeColumnLayoutMetrics } from "../../../native/native-layout-metrics";
import { CompactVoiceWaveform } from "../../voice-input/ComposerDictationControl";
import {
  SCRAWL_MAX_DURATION_MS,
  type useScrawlDictation,
} from "../../voice-input/useScrawlDictation";
import { resolveVoiceComposerPresentation } from "../../voice-input/voiceInputPresentation";
import type { ScrawlTool } from "./ScrawlCanvas";

export function scrawlClock(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

type Dictation = ReturnType<typeof useScrawlDictation>;

export function ScrawlControls(props: {
  readonly voice: Dictation;
  readonly finishing: boolean;
  readonly tool: ScrawlTool;
  readonly hasInk: boolean;
  readonly notice: string | null;
  readonly onStart: () => void;
  readonly onStop: () => void;
  readonly onCancel: () => void;
  readonly onTool: (tool: ScrawlTool) => void;
  readonly onUndo: () => void;
  readonly onClear: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { voice, tool } = props;
  const { phase, error, errorAction } = voice.state;
  const [atTop, setAtTop] = useState(false);
  const top = useBarOverlap();
  const bottom = useComposerBottomInset();
  const bounds = deriveBottomControlInsets(useNativeColumnLayoutMetrics());
  const recording = phase === "recording" && !props.finishing;
  const busy = voice.isBusy || props.finishing;
  const settings = errorAction === "settings";
  const note = error ?? props.notice;
  const controlsAtTop = busy && atTop;
  const actions = [
    { tool: "scroll", icon: "hand.raised", label: gt`Scroll page` },
    { tool: "pen", icon: "pencil", label: gt`Draw freehand` },
    { tool: "arrow", icon: "arrow.up.right", label: gt`Draw an arrow` },
  ] as const;

  const start = () => {
    if (settings) {
      props.onCancel();
      void Linking.openSettings();
    } else if (!voice.isAvailable) {
      navigation.navigate("SettingsVoice");
    } else {
      setAtTop(false);
      props.onStart();
    }
  };

  return (
    <View
      pointerEvents="box-none"
      className="absolute items-center gap-2"
      style={{
        left: bounds.left + 10,
        right: bounds.right + 10,
        ...(controlsAtTop ? { top: top + 10 } : { bottom: Math.max(bounds.bottom, bottom) + 8 }),
      }}
    >
      {note ? (
        <View className="max-w-full flex-row items-center gap-2 rounded-2xl border border-border bg-card px-4 py-2">
          <AppText accessibilityRole="alert" className="shrink text-sm">
            {note}
          </AppText>
          {!busy ? (
            <IconButton icon="xmark" accessibilityLabel={gt`Dismiss`} onPress={props.onCancel} />
          ) : null}
        </View>
      ) : null}
      <ComposerSurface animateLayout={false} style={{ borderRadius: 30, padding: 5 }}>
        {!busy ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              settings
                ? gt`Open microphone settings`
                : !voice.isAvailable
                  ? gt`Voice settings`
                  : gt`Record walkthrough`
            }
            accessibilityHint={gt`Dictate while scrolling and drawing. Review screenshots before sending.`}
            onPress={start}
            className="min-h-12 flex-row items-center gap-2.5 rounded-full px-3 active:opacity-60"
          >
            <SymbolView
              name={settings || !voice.isAvailable ? "gearshape" : "mic"}
              size={21}
              tintColorClassName="accent-foreground"
            />
            <AppText className="shrink font-t3-medium">
              {settings
                ? gt`Open settings`
                : !voice.isAvailable
                  ? gt`Voice settings`
                  : gt`Record walkthrough`}
            </AppText>
          </Pressable>
        ) : (
          <View className="max-w-full flex-row flex-wrap items-center justify-center gap-1">
            {recording ? (
              <View className="flex-row items-center">
                {actions.map((action) => (
                  <IconButton
                    key={action.tool}
                    icon={action.icon}
                    accessibilityLabel={action.label}
                    selected={action.tool === tool}
                    variant={action.tool === tool ? "primary" : "standard"}
                    onPress={() => props.onTool(action.tool)}
                  />
                ))}
                <View className="mx-1 h-5 w-px bg-border" />
                <IconButton
                  icon="arrow.uturn.backward"
                  accessibilityLabel={gt`Undo last mark`}
                  disabled={!props.hasInk}
                  onPress={props.onUndo}
                />
                <IconButton
                  icon="trash"
                  accessibilityLabel={gt`Clear all marks`}
                  disabled={!props.hasInk}
                  onPress={props.onClear}
                />
              </View>
            ) : null}
            <View className="flex-row items-center gap-1">
              <IconButton
                icon="xmark"
                accessibilityLabel={gt`Cancel dictation`}
                onPress={props.onCancel}
              />
              {recording ? (
                <>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      controlsAtTop ? gt`Move controls to bottom` : gt`Move controls to top`
                    }
                    onPress={() => setAtTop(!atTop)}
                    className="min-h-12 flex-row items-center gap-2 px-2 active:opacity-60"
                  >
                    <CompactVoiceWaveform audioLevels={voice.audioLevels} />
                    <AppText className="text-sm font-t3-medium tabular-nums">
                      {scrawlClock(voice.elapsedSeconds * 1000)} /{" "}
                      {scrawlClock(SCRAWL_MAX_DURATION_MS)}
                    </AppText>
                    <SymbolView
                      name={atTop ? "chevron.down" : "chevron.up"}
                      size={12}
                      tintColorClassName="accent-icon-muted"
                    />
                  </Pressable>
                  <IconButton
                    icon="stop.fill"
                    variant="danger"
                    accessibilityLabel={gt`Stop and review`}
                    onPress={props.onStop}
                  />
                </>
              ) : (
                <View className="shrink flex-row items-center gap-2 pr-4">
                  <AppActivityIndicator size="small" />
                  <AppText className="shrink text-sm">
                    {resolveVoiceComposerPresentation(voice.state, m).statusLabel ??
                      gt`Preparing preview…`}
                  </AppText>
                </View>
              )}
            </View>
          </View>
        )}
      </ComposerSurface>
    </View>
  );
}
