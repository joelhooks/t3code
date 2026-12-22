import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { TextInput, View } from "react-native";

import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import {
  ComposerDictationButton,
  ComposerDictationError,
  VoiceWaveform,
} from "../voice-input/ComposerDictationControl";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { resolveVoiceComposerPresentation } from "../voice-input/voiceInputPresentation";

export function DecisionNoteField(props: {
  readonly environmentId: EnvironmentId;
  /** Names this note to dictation, so a recording started here lands here. */
  readonly ownerKey: string;
  readonly label: string;
  readonly value: string;
  readonly readValue: () => string;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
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
  return (
    <View>
      <View className="flex-row items-center rounded-2xl border border-border bg-subtle pl-3.5">
        <TextInput
          accessibilityLabel={gt`Note`}
          value={props.value}
          onChangeText={props.onChange}
          selection={selection}
          onSelectionChange={({ nativeEvent }) => setSelection(nativeEvent.selection)}
          readOnly={props.disabled || voice.freezesEditor}
          multiline
          placeholder={gt`Add note or dictate...`}
          placeholderTextColorClassName="accent-placeholder"
          className="max-h-32 min-h-11 min-w-0 flex-1 py-3 font-sans text-base text-foreground"
        />
        {phase === "recording" || phase === "transcribing" || phase === "post-processing" ? (
          <View className="w-16">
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
      </View>
      <ComposerDictationError
        error={phase === "error" ? voice.state.error : null}
        code={voice.state.errorCode}
        onDismiss={voice.cancel}
      />
    </View>
  );
}
