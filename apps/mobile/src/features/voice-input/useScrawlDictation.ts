import { useFocusEffect } from "@react-navigation/native";
import {
  voiceInputBlocksSubmission,
  type VoiceInputState,
  type VoiceTranscriptSegment,
} from "@t3tools/client-runtime/voice-input";
import { useCallback, useId, useSyncExternalStore } from "react";

import { useStableCallback } from "../../lib/useStableCallback";
import { useGlobalVoiceInput } from "./VoiceInputProvider";
import { createVoiceInputTarget } from "./voiceInputSession";

export const SCRAWL_MAX_DURATION_MS = 5 * 60_000;

export type ScrawlTranscript = {
  readonly text: string;
  readonly durationMs: number;
  readonly segments: ReadonlyArray<VoiceTranscriptSegment>;
};

const IDLE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

export function useScrawlDictation(input: {
  readonly ownerKey: string;
  readonly label: string;
  readonly onTranscript: (result: ScrawlTranscript) => void;
}) {
  const voice = useGlobalVoiceInput();
  const { session } = voice;
  const ownerKey = `scrawl:${useId()}:${input.ownerKey}`;
  const owns = voice.ownerKey === ownerKey;
  const isBusy = owns && voice.isBusy;
  const isAvailable = isBusy || (voice.isAvailable && !voice.isBusy);
  const onTranscript = useStableCallback((owner: string, result: ScrawlTranscript) => {
    if (owner === ownerKey) input.onTranscript(result);
  });

  useFocusEffect(
    useCallback(() => {
      session.setOwnerFocused(ownerKey, true);
      return () => {
        session.cancel(ownerKey);
        session.setOwnerFocused(ownerKey, false);
      };
    }, [ownerKey, session]),
  );

  function start() {
    if (
      !voice.isAvailable ||
      voiceInputBlocksSubmission(session.controller.currentState) ||
      !session.getSnapshot().focusedOwners.has(ownerKey)
    )
      return false;
    let segments: ReadonlyArray<VoiceTranscriptSegment> = [];
    // A private, empty target keeps the composer's text, attachments and queued sends out of this turn.
    void session.start({
      ...createVoiceInputTarget(
        ownerKey,
        () => "",
        (text) => {
          const durationMs = Math.max(session.elapsedMs, segments.at(-1)?.endMs ?? 0);
          onTranscript(ownerKey, { text, durationMs, segments });
        },
        { start: 0, end: 0 },
      ),
      label: input.label,
      timeline: {
        maxDurationMs: SCRAWL_MAX_DURATION_MS,
        onSegments: (timed) => {
          segments = timed;
        },
      },
    });
    return (
      session.ownerKey === ownerKey && voiceInputBlocksSubmission(session.controller.currentState)
    );
  }

  return {
    state: owns ? voice.state : IDLE,
    isAvailable,
    isBusy,
    audioLevels: voice.audioLevels,
    elapsedSeconds: useSyncExternalStore(voice.audioLevels.subscribeClock, () =>
      owns ? voice.audioLevels.getSeconds() : 0,
    ),
    elapsedMs: () => (session.ownerKey === ownerKey ? session.elapsedMs : 0),
    start,
    stop: () => {
      if (session.ownerKey === ownerKey) void session.controller.stop();
    },
    cancel: () => session.cancel(ownerKey),
  };
}
