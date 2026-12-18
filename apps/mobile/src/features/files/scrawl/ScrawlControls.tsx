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
  readonly marking: boolean;
  readonly hasInk: boolean;
  readonly canUndo: boolean;
  readonly notice: string | null;
  readonly onStart: () => void;
  readonly onDraw: () => void;
  readonly onStop: () => void;
  readonly onCancel: () => void;
  readonly onDismiss: () => void;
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
  const active = busy || props.marking;
  const editing = recording || !busy;
  const settings = errorAction === "settings";
  const note = props.notice ?? error;
  const controlsAtTop = active && atTop;
  const micLabel = settings
    ? gt`Open microphone settings`
    : !voice.isAvailable
      ? gt`Voice settings`
      : gt`Record narration`;
  const micIcon = settings || !voice.isAvailable ? "gearshape" : "mic";
  const actions = [
    { tool: "scroll", icon: "hand.raised", label: gt`Scroll page` },
    { tool: "pen", icon: "pencil", label: gt`Draw freehand` },
    { tool: "arrow", icon: "arrow.up.right", label: gt`Draw an arrow` },
  ] as const;

  const start = () => {
    if (settings) {
      props.onDismiss();
      void Linking.openSettings();
    } else if (!voice.isAvailable) {
      navigation.navigate("SettingsVoice");
    } else {
      if (!props.marking) setAtTop(false);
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
            <IconButton
              minimumSize={44}
              icon="xmark"
              accessibilityLabel={gt`Dismiss`}
              onPress={props.onDismiss}
            />
          ) : null}
        </View>
      ) : null}
      <ComposerSurface animateLayout={false} style={{ borderRadius: 30, padding: 5 }}>
        {!active ? (
          <View className="max-w-full flex-row items-center">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Open Markup`}
              accessibilityHint={gt`Draw on the page without recording.`}
              onPress={() => {
                setAtTop(false);
                props.onDraw();
              }}
              className="min-h-[44px] shrink flex-row items-center gap-2 rounded-full px-3 active:opacity-60"
            >
              <SymbolView name="pencil" size={21} tintColorClassName="accent-foreground" />
              <AppText className="shrink font-t3-medium">
                {gt({ context: "drawing and narration tool" })`Markup`}
              </AppText>
            </Pressable>
            <View className="mx-1 h-5 w-px bg-border" />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={micLabel}
              accessibilityHint={
                !settings && voice.isAvailable
                  ? gt`Dictate while scrolling and drawing. Review screenshots before sending.`
                  : undefined
              }
              onPress={start}
              className="min-h-[44px] shrink flex-row items-center gap-2.5 rounded-full px-3 active:opacity-60"
            >
              <SymbolView name={micIcon} size={21} tintColorClassName="accent-foreground" />
              <AppText className="shrink font-t3-medium">
                {settings
                  ? gt`Open settings`
                  : !voice.isAvailable
                    ? gt`Voice settings`
                    : gt`Tap the mic to record`}
              </AppText>
            </Pressable>
          </View>
        ) : (
          <View className="max-w-full flex-row flex-wrap items-center justify-center gap-1">
            {editing ? (
              <View className="flex-row items-center">
                {actions.map((action) => (
                  <IconButton
                    minimumSize={44}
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
                  minimumSize={44}
                  icon="arrow.uturn.backward"
                  accessibilityLabel={gt`Undo last mark`}
                  disabled={!props.canUndo}
                  onPress={props.onUndo}
                />
                <IconButton
                  minimumSize={44}
                  icon="trash"
                  accessibilityLabel={gt`Clear all marks`}
                  disabled={!props.hasInk}
                  onPress={props.onClear}
                />
              </View>
            ) : null}
            <View className="flex-row items-center gap-1">
              <IconButton
                minimumSize={44}
                icon="xmark"
                accessibilityLabel={
                  voice.isBusy && !props.finishing ? gt`Cancel dictation` : gt`Cancel Markup`
                }
                onPress={props.onCancel}
              />
              {editing ? (
                <>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      controlsAtTop ? gt`Move controls to bottom` : gt`Move controls to top`
                    }
                    onPress={() => setAtTop(!atTop)}
                    className="min-h-[44px] min-w-[44px] flex-row items-center justify-center gap-2 px-2 active:opacity-60"
                  >
                    {recording ? (
                      <>
                        <CompactVoiceWaveform audioLevels={voice.audioLevels} />
                        <AppText className="text-sm font-t3-medium tabular-nums">
                          {scrawlClock(voice.elapsedSeconds * 1000)} /{" "}
                          {scrawlClock(SCRAWL_MAX_DURATION_MS)}
                        </AppText>
                      </>
                    ) : null}
                    <SymbolView
                      name={atTop ? "chevron.down" : "chevron.up"}
                      size={recording ? 12 : 20}
                      tintColorClassName="accent-icon-muted"
                    />
                  </Pressable>
                  {recording ? (
                    <IconButton
                      minimumSize={44}
                      icon="stop.fill"
                      variant="danger"
                      accessibilityLabel={gt`Stop recording and review`}
                      onPress={props.onStop}
                    />
                  ) : (
                    <>
                      <IconButton
                        minimumSize={44}
                        icon={micIcon}
                        accessibilityLabel={micLabel}
                        onPress={start}
                      />
                      <IconButton
                        minimumSize={44}
                        icon="checkmark"
                        variant="primary"
                        accessibilityLabel={gt`Review markup`}
                        disabled={!props.hasInk}
                        onPress={props.onStop}
                      />
                    </>
                  )}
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
