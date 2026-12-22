import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, TextInput, View } from "react-native";
import { KeyboardStickyView } from "react-native-keyboard-controller";

import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { cn } from "../../lib/cn";
import { dismissKeyboard } from "../../lib/dismissKeyboard";
import { useAccentPalette } from "../settings/appearance/useAccentPalette";
import {
  ComposerDictationButton,
  ComposerDictationError,
  VoiceWaveform,
} from "../voice-input/ComposerDictationControl";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { resolveVoiceComposerPresentation } from "../voice-input/voiceInputPresentation";

export function DecisionNoteRow(props: {
  readonly value: string;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const trimmed = props.value.trim();
  const hasNote = trimmed.length > 0;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        hasNote ? gt`Edit note: ${{ note: trimmed }}` : gt`Add note or rule (optional)`
      }
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={cn(
        "min-h-[44px] flex-row items-center gap-2.5 rounded-[20px] bg-card px-4 py-3 active:opacity-75",
        props.disabled && "opacity-60",
      )}
    >
      {hasNote ? (
        <Text textRole="footnote" numberOfLines={1} className="min-w-0 flex-1 text-foreground">
          {gt`Note: ${{ note: trimmed }}`}
        </Text>
      ) : (
        <>
          <SymbolView
            name="plus"
            size={15}
            tintColorClassName="accent-foreground-muted"
            weight="medium"
          />
          <Text
            textRole="footnote"
            numberOfLines={1}
            className="min-w-0 flex-1 text-foreground-secondary"
          >
            {gt`Add note or rule (optional)`}
          </Text>
        </>
      )}
      <SymbolView name="chevron.right" size={12} tintColorClassName="accent-chevron" />
    </Pressable>
  );
}

export function DecisionNoteBar(props: {
  readonly environmentId: EnvironmentId;
  /** Names this note to dictation, so a recording started here lands here. */
  readonly ownerKey: string;
  readonly label: string;
  readonly value: string;
  readonly readValue: () => string;
  readonly disabled: boolean;
  readonly bottomInset: number;
  readonly sideInsets: { readonly left: number; readonly right: number };
  readonly onChange: (value: string) => void;
  readonly onDone: () => void;
  readonly onDictationBusyChange: (busy: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const palette = useAccentPalette();
  const { colors } = useControlTheme();
  const [selection, setSelection] = useState<ComposerEditorSelection>({
    start: props.value.length,
    end: props.value.length,
  });
  const voice = useVoiceInputController({
    ownerKey: props.ownerKey,
    environmentId: props.environmentId,
    label: props.label,
    readDraftMessage: props.readValue,
    selection,
    disabled: props.disabled,
    onChangeDraftMessage: props.onChange,
    onChangeSelection: setSelection,
  });
  const { phase } = voice.state;
  const dictating =
    phase === "recording" || phase === "transcribing" || phase === "post-processing";
  const { onDictationBusyChange } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- informs the parent so dragging or tapping Done keeps the note bar mounted while dictation finishes
  useEffect(() => {
    onDictationBusyChange(dictating);
    return () => onDictationBusyChange(false);
  }, [dictating, onDictationBusyChange]);

  return (
    <KeyboardStickyView offset={{ closed: 0, opened: 8 }}>
      <View
        style={{
          paddingLeft: props.sideInsets.left + 16,
          paddingRight: props.sideInsets.right + 16,
          paddingBottom: Math.max(props.bottomInset, 10),
          paddingTop: 8,
        }}
      >
        <ComposerDictationError
          error={phase === "error" ? voice.state.error : null}
          code={voice.state.errorCode}
          onDismiss={voice.cancel}
        />
        <GlassSurface
          className="flex-row items-center gap-1.5 rounded-[24px] px-3 py-1.5"
          fallbackColor={colors["--color-card"]}
          style={{ borderRadius: 24 }}
        >
          <TextInput
            autoFocus
            accessibilityLabel={gt`Note`}
            value={props.value}
            onChangeText={props.onChange}
            selection={selection}
            onSelectionChange={({ nativeEvent }) => setSelection(nativeEvent.selection)}
            readOnly={props.disabled || voice.freezesEditor}
            multiline
            placeholder={gt`Add note or rule…`}
            placeholderTextColorClassName="accent-placeholder"
            className="max-h-24 min-h-[44px] min-w-0 flex-1 py-2.5 font-sans text-base text-foreground"
          />
          {dictating ? (
            <View className="w-14">
              <VoiceWaveform audioLevels={voice.audioLevels} phase={phase} />
            </View>
          ) : null}
          <ComposerDictationButton
            state={voice.state}
            statusLabel={resolveVoiceComposerPresentation(voice.state, m).statusLabel}
            isAvailable={voice.isAvailable}
            disabled={props.disabled}
            onStart={voice.start}
            onStop={voice.stop}
            onCancel={voice.cancel}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Done`}
            disabled={dictating}
            onPress={() => {
              dismissKeyboard();
              props.onDone();
            }}
            className={cn(
              "min-h-[44px] items-center justify-center rounded-full px-3.5 active:opacity-75",
              dictating && "opacity-50",
            )}
            style={{ backgroundColor: palette.hero }}
          >
            <Text
              textRole="footnote"
              maxFontSizeMultiplier={1.15}
              className="font-t3-semibold"
              style={{ color: palette.onHero }}
            >
              {gt`Done`}
            </Text>
          </Pressable>
        </GlassSurface>
      </View>
    </KeyboardStickyView>
  );
}
