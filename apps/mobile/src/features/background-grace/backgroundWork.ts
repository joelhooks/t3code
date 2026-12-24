import type { AttachmentUploadStatus } from "@t3tools/client-runtime/state/attachment-uploads";
import type { VoiceInputPhase } from "@t3tools/client-runtime/voice-input";

/**
 * A message sent on the way out waits for its connection this long. An older one waits for a host
 * that is away, and would keep the app running after every switch until that host is back.
 */
const FRESH_MESSAGE_MS = 60_000;

export type BackgroundWork = "dictation" | "message" | "upload" | "decision" | "direct-send";

/** What would be cut off if iOS suspended the app now. */
export function backgroundWork(input: {
  readonly dictationPhase: VoiceInputPhase;
  readonly isSendingMessage: boolean;
  /** When each waiting message was written, without those open in an editor. */
  readonly waitingSince: ReadonlyArray<string>;
  readonly uploads: ReadonlyArray<AttachmentUploadStatus>;
  readonly decisions: ReadonlyArray<{ readonly tag: string }>;
  /** Answers, approvals and marked-up pages, which skip the outbox. */
  readonly directSends: number;
  readonly now: number;
}): ReadonlyArray<BackgroundWork> {
  const work: BackgroundWork[] = [];
  if (input.dictationPhase !== "idle" && input.dictationPhase !== "error") work.push("dictation");
  if (
    input.isSendingMessage ||
    input.waitingSince.some((at) => input.now - Date.parse(at) < FRESH_MESSAGE_MS)
  ) {
    work.push("message");
  }
  if (input.uploads.some((upload) => upload.status === "uploading")) work.push("upload");
  if (input.decisions.some((decision) => decision.tag === "submitting")) work.push("decision");
  if (input.directSends > 0) work.push("direct-send");
  return work;
}
