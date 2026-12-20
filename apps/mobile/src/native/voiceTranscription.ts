import type { VoiceTranscriber } from "@t3tools/client-runtime/voice-input";

export async function getLocalVoiceTranscriber(
  _engine?: "apple" | "parakeet",
): Promise<VoiceTranscriber | null> {
  return null;
}
