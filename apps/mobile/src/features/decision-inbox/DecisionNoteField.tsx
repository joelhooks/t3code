import { type ComposerTap, composerTap } from "@t3tools/client-runtime/draft-origin";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { use, useCallback, useEffect, useEffectEvent, useId, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  StyleSheet,
  TextInput,
  View,
  type TextInputInstance,
} from "react-native";
import { KeyboardEvents, KeyboardStickyView } from "react-native-keyboard-controller";
import Animated, { FadeInDown, FadeOutDown, ReduceMotion } from "react-native-reanimated";

import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import {
  COMPOSER_BOTTOM_GUTTER,
  ComposerSurface,
  useComposerChrome,
} from "../../components/ComposerSurface";
import { ComposerActionButton } from "../../components/ComposerToolbar";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { MOBILE_MOTION } from "../../lib/designTokens";
import { dismissKeyboard } from "../../lib/dismissKeyboard";
import { useAccentPalette } from "../settings/appearance/useAccentPalette";
import { RevealFeedInputContext, SetFocusedInlineNoteContext } from "../threads/feedInputReveal";
import {
  ComposerDictationButton,
  ComposerDictationError,
  ComposerDictationLevelPill,
} from "../voice-input/ComposerDictationControl";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { resolveVoiceComposerPresentation } from "../voice-input/voiceInputPresentation";

/** The note of a decision shown in a chat, which stays in view while the keyboard is up. */
export function InlineDecisionNote(props: {
  readonly value: string;
  readonly editable: boolean;
  readonly onChangeText: (note: string) => void;
}) {
  const gt = useGT();
  const inputRef = useRef<TextInputInstance>(null);
  const revealFeedInput = use(RevealFeedInputContext);
  const noteId = useId();
  const setFocusedNote = use(SetFocusedInlineNoteContext);
  const clearFocus = useCallback(() => {
    setFocusedNote((current) => (current === noteId ? null : current));
  }, [noteId, setFocusedNote]);
  const revealWhileFocused = () => {
    if (inputRef.current?.isFocused()) revealFeedInput(inputRef.current);
  };
  const onKeyboardShown = useEffectEvent(revealWhileFocused);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the keyboard finishes opening after the focus event
  useEffect(() => {
    const subscription = KeyboardEvents.addListener("keyboardDidShow", () => onKeyboardShown());
    return () => {
      subscription.remove();
      clearFocus();
    };
  }, [clearFocus]);

  return (
    <TextInput
      ref={inputRef}
      multiline
      editable={props.editable}
      accessibilityLabel={gt`Note`}
      placeholder={gt`Add note...`}
      className="min-h-[44px] rounded-2xl bg-card px-4 py-3 text-foreground"
      value={props.value}
      onChangeText={props.onChangeText}
      onFocus={() => {
        setFocusedNote(noteId);
        revealWhileFocused();
      }}
      onBlur={clearFocus}
      onLayout={revealWhileFocused}
    />
  );
}

export function DecisionNoteRow(props: {
  readonly value: string;
  readonly disabled: boolean;
  readonly sendingNote?: boolean;
  readonly onPress: () => void;
  readonly onSendNote: (tap?: ComposerTap) => void;
}) {
  const gt = useGT();
  const palette = useAccentPalette();
  const trimmed = props.value.trim();
  const hasNote = trimmed.length > 0;
  const sendingNote = props.sendingNote === true;

  if (!hasNote) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Add note or rule (optional)`}
        accessibilityState={{ disabled: props.disabled }}
        disabled={props.disabled}
        onPress={props.onPress}
        className={cn(
          "min-h-[44px] flex-row items-center gap-2.5 rounded-[20px] bg-card px-4 py-3 active:opacity-75",
          props.disabled && "opacity-60",
        )}
      >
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
        <SymbolView name="chevron.right" size={12} tintColorClassName="accent-chevron" />
      </Pressable>
    );
  }

  return (
    <View
      className={cn(
        "min-h-[48px] flex-row items-center gap-2 rounded-[20px] bg-card pl-4 pr-2 py-1.5",
        props.disabled && "opacity-60",
      )}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Edit note: ${{ note: trimmed }}`}
        accessibilityState={{ disabled: props.disabled || sendingNote }}
        disabled={props.disabled || sendingNote}
        onPress={props.onPress}
        className="min-h-[40px] min-w-0 flex-1 justify-center py-1 active:opacity-75"
      >
        <Text textRole="footnote" numberOfLines={2} className="text-foreground">
          {gt`Note: ${{ note: trimmed }}`}
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Send note`}
        accessibilityHint={gt`Sends this note to the decision side chat and moves the card to Waiting`}
        accessibilityState={{ busy: sendingNote, disabled: props.disabled || sendingNote }}
        disabled={props.disabled || sendingNote}
        onPress={() => {
          dismissKeyboard();
          props.onSendNote();
        }}
        hitSlop={4}
        className="min-h-[38px] shrink-0 flex-row items-center gap-1.5 rounded-full px-3 active:opacity-80"
        style={{ backgroundColor: palette.hero }}
      >
        {sendingNote ? (
          <AppActivityIndicator size={13} color={palette.onHero} />
        ) : (
          <SymbolView name="arrow.up" size={12} tintColor={palette.onHero} weight="bold" />
        )}
        <Text
          textRole="caption"
          maxFontSizeMultiplier={1.15}
          numberOfLines={1}
          className="font-t3-semibold"
          style={{ color: palette.onHero }}
        >
          {gt`Send note`}
        </Text>
      </Pressable>
    </View>
  );
}

const NOTE_BAR_ENTERING = FadeInDown.duration(MOBILE_MOTION.enter).reduceMotion(
  ReduceMotion.System,
);
const NOTE_BAR_EXITING = FadeOutDown.duration(MOBILE_MOTION.exit).reduceMotion(ReduceMotion.System);

interface DecisionNoteBarContentProps {
  readonly environmentId: EnvironmentId;
  /** Names this note to dictation, so a recording started here lands here. */
  readonly ownerKey: string;
  readonly label: string;
  readonly value: string;
  readonly readValue: () => string;
  readonly disabled: boolean;
  readonly sendingNote?: boolean;
  readonly bottomInset: number;
  readonly sideInsets: { readonly left: number; readonly right: number };
  readonly onChange: (value: string, source: "editor" | "dictation" | "unverified") => void;
  readonly onDone: () => void;
  readonly onSendNote: (tap?: ComposerTap) => void;
  readonly onDictationBusyChange: (busy: boolean) => void;
  readonly onHeightChange?: (height: number) => void;
}

export function DecisionNoteBar(props: DecisionNoteBarContentProps & { readonly open: boolean }) {
  const { open, ...contentProps } = props;
  // Keep KeyboardStickyView mounted so the inner Animated.View runs FadeOutDown when closing.
  return (
    <KeyboardStickyView
      pointerEvents="box-none"
      style={StyleSheet.absoluteFill}
      offset={{ closed: 0, opened: props.bottomInset }}
    >
      {open ? <DecisionNoteBarContent {...contentProps} /> : null}
    </KeyboardStickyView>
  );
}

function DecisionNoteBarContent(props: DecisionNoteBarContentProps) {
  const gt = useGT();
  const m = useMessages();
  const palette = useAccentPalette();
  const chrome = useComposerChrome();
  const sendingNote = props.sendingNote === true;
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
    disabled: props.disabled || sendingNote,
    onChangeDraftMessage: (value, _selection, sendsUnseen) =>
      props.onChange(value, sendsUnseen ? "unverified" : "dictation"),
    onChangeSelection: setSelection,
  });
  const { phase } = voice.state;
  const dictating = voice.isBusy;
  const voicePresentation = resolveVoiceComposerPresentation(voice.state, m);
  const hasNote = props.value.trim().length > 0;
  const canQueueDictationSend = phase === "recording" && !voice.sendPending;
  const sendDisabled =
    props.disabled || sendingNote || (dictating ? !canQueueDictationSend : !hasNote);
  const { onDictationBusyChange } = props;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- informs the parent so dragging or tapping Done keeps the note bar mounted while dictation finishes
  useEffect(() => {
    onDictationBusyChange(dictating);
    return () => onDictationBusyChange(false);
  }, [dictating, onDictationBusyChange]);

  const handleSendPress = () => {
    if (sendDisabled) return;
    if (phase === "recording") {
      const tap = composerTap(true);
      voice.queueSend(() => props.onSendNote(tap));
      return;
    }
    dismissKeyboard();
    props.onSendNote();
  };

  return (
    <Animated.View
      entering={NOTE_BAR_ENTERING}
      exiting={NOTE_BAR_EXITING}
      pointerEvents="box-none"
      onLayout={(event) => props.onHeightChange?.(event.nativeEvent.layout.height)}
      style={{
        position: "absolute",
        bottom: 0,
        left: props.sideInsets.left,
        right: props.sideInsets.right,
        paddingHorizontal: 12,
        paddingTop: 6,
        paddingBottom: props.bottomInset + COMPOSER_BOTTOM_GUTTER,
      }}
    >
      <View
        className={
          Platform.OS === "android"
            ? "hidden"
            : "absolute inset-0 bg-linear-to-b from-screen/0 via-screen/60 to-screen/90"
        }
        pointerEvents="none"
      />
      <View pointerEvents="box-none" className="relative w-full">
        {dictating ? (
          <View pointerEvents="box-none" className="absolute inset-x-0 bottom-full z-10 pb-2">
            <ComposerDictationLevelPill
              audioLevels={voice.audioLevels}
              phase={phase}
              captureConfirmed={voice.captureConfirmed}
              statusLabel={voicePresentation.statusLabel}
              onCancel={voice.cancel}
            />
          </View>
        ) : phase === "error" ? (
          <View
            pointerEvents={voice.state.errorCode === "no-speech" ? "none" : "box-none"}
            className="absolute inset-x-0 bottom-full z-10 pb-2"
          >
            <ComposerDictationError
              floating
              error={voice.state.error}
              code={voice.state.errorCode}
              onDismiss={voice.cancel}
            />
          </View>
        ) : null}

        <ComposerSurface
          animateLayout={false}
          style={{
            borderRadius: chrome.borderRadius,
            borderCurve: "circular",
            overflow: "hidden",
            paddingVertical: chrome.paddingVertical,
          }}
        >
          <View className="flex-row items-end px-1">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Done`}
              accessibilityHint={gt`Keeps your note on this decision and closes the editor`}
              accessibilityState={{ disabled: dictating || sendingNote }}
              disabled={dictating || sendingNote}
              onPress={() => {
                dismissKeyboard();
                props.onDone();
              }}
              className={cn(
                "size-[44px] shrink-0 items-center justify-center rounded-full active:opacity-70",
                (dictating || sendingNote) && "opacity-40",
              )}
            >
              <SymbolView
                name="chevron.down"
                size={15}
                tintColorClassName="accent-icon-muted"
                weight="semibold"
              />
            </Pressable>

            <TextInput
              autoFocus
              accessibilityLabel={gt`Note`}
              value={props.value}
              onChangeText={(value) => props.onChange(value, "editor")}
              selection={selection}
              onSelectionChange={({ nativeEvent }) => setSelection(nativeEvent.selection)}
              readOnly={props.disabled || sendingNote || voice.freezesEditor}
              multiline
              placeholder={gt`Add note or follow-up…`}
              placeholderTextColorClassName="accent-placeholder"
              className="max-h-24 min-h-[44px] min-w-0 flex-1 px-1.5 py-2.5 font-sans text-base text-foreground"
            />

            <ComposerDictationButton
              size={chrome.controlSize}
              state={voice.state}
              statusLabel={voicePresentation.statusLabel}
              isAvailable={voice.isAvailable}
              disabled={props.disabled || sendingNote}
              onStart={voice.start}
              onStop={voice.stop}
              onCancel={voice.cancel}
            />

            {sendingNote ? (
              <View
                accessibilityLabel={gt`Sending note`}
                className="size-[44px] shrink-0 items-center justify-center"
              >
                <View
                  className="size-[30px] items-center justify-center rounded-full"
                  style={{ backgroundColor: palette.hero }}
                >
                  <AppActivityIndicator size={14} color={palette.onHero} />
                </View>
              </View>
            ) : (
              <ComposerActionButton
                size={chrome.controlSize}
                accessibilityLabel={gt`Send note`}
                icon="arrow.up"
                variant="primary"
                disabled={sendDisabled}
                onPress={handleSendPress}
              />
            )}
          </View>
        </ComposerSurface>
      </View>
    </Animated.View>
  );
}
