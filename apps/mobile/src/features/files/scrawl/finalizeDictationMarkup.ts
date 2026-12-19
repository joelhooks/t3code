import type { VoiceTranscriptSegment } from "@t3tools/client-runtime/voice-input";
import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";

import {
  persistComposerAttachmentFile,
  removePersistedComposerAttachmentFile,
  type DraftComposerImageAttachment,
} from "../../../lib/composerImages";
import { uuidv4 } from "../../../lib/uuid";
import { appendComposerDraftAttachments } from "../../../state/use-composer-drafts";
import { releaseScrawlCapture } from "./ScrawlCanvas";
import {
  formatDictationMarkupText,
  groupMarkupStrokesIntoTiles,
  MARKUP_MOSAIC_FILENAME,
} from "./dictationMarkup";
import { dictationMarkupStore } from "./dictationMarkupStore";

export async function finalizeDictationMarkup(input: {
  readonly draftKey: string;
  readonly transcript: string;
  readonly segments: ReadonlyArray<VoiceTranscriptSegment>;
  readonly durationMs: number;
  readonly signal: AbortSignal;
}): Promise<string | null> {
  const session = dictationMarkupStore.snapshotForOwner(input.draftKey);
  if (!session) {
    dictationMarkupStore.clearSession(input.draftKey);
    return null;
  }
  const tiles = groupMarkupStrokesIntoTiles(session.strokes, session.screens);
  if (tiles.length === 0) {
    dictationMarkupStore.clearSession(input.draftKey);
    return null;
  }

  let capturedUri: string | null = null;
  let persistedUri: string | null = null;
  try {
    const captured = await dictationMarkupStore.renderMosaic(tiles, input.signal);
    capturedUri = captured.uri;
    if (input.signal.aborted) {
      throw new Error("Markup mosaic capture aborted");
    }

    persistedUri = await persistComposerAttachmentFile(
      captured.uri,
      MARKUP_MOSAIC_FILENAME,
      PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
    );
    if (input.signal.aborted) {
      await removePersistedComposerAttachmentFile(persistedUri);
      persistedUri = null;
      throw new Error("Markup mosaic capture aborted");
    }

    const { File } = await import("expo-file-system");
    const sizeBytes = new File(persistedUri).size ?? captured.sizeBytes;
    const attachment: DraftComposerImageAttachment = {
      id: uuidv4(),
      type: "image",
      name: MARKUP_MOSAIC_FILENAME,
      mimeType: "image/jpeg",
      sizeBytes: sizeBytes > 0 ? sizeBytes : captured.sizeBytes,
      fileUri: persistedUri,
      previewUri: persistedUri,
    };

    const rejected = appendComposerDraftAttachments(input.draftKey, [attachment]);
    if (rejected > 0) {
      await removePersistedComposerAttachmentFile(persistedUri);
      persistedUri = null;
    }

    return formatDictationMarkupText({
      tiles,
      transcript: input.transcript,
      segments: input.segments,
      durationMs: input.durationMs,
    });
  } catch (error) {
    if (persistedUri) {
      await removePersistedComposerAttachmentFile(persistedUri);
    }
    if (input.signal.aborted) throw error;
    console.warn("[dictation-markup] failed to capture mosaic", error);
    return null;
  } finally {
    if (capturedUri) releaseScrawlCapture(capturedUri);
    dictationMarkupStore.clearSession(input.draftKey);
  }
}
