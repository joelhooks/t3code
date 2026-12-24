import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";

import {
  persistComposerAttachmentFile,
  removePersistedComposerAttachmentFile,
  type DraftComposerImageAttachment,
} from "../../../lib/composerImages";
import { uuidv4 } from "../../../lib/uuid";
import {
  appendComposerDraftAttachments,
  appendComposerDraftText,
  getComposerDraftSnapshot,
} from "../../../state/use-composer-drafts";
import type { VoiceTranscriptFinalizer } from "../../voice-input/voiceInputSession";
import { releaseScrawlCapture } from "./ScrawlCanvas";
import {
  formatDictationMarkupText,
  groupMarkupStrokesIntoTiles,
  MARKUP_MOSAIC_FILENAME,
} from "./dictationMarkup";
import { dictationMarkupStore, type DictationMarkupStore } from "./dictationMarkupStore";

type Transcript = Parameters<VoiceTranscriptFinalizer>[0];

export async function composeDictationMarkup(
  input: Transcript & {
    readonly store: DictationMarkupStore;
    readonly ownerKey: string;
    readonly htmlName?: string;
    readonly imageName?: string;
  },
): Promise<{ text: string; attachment: DraftComposerImageAttachment | null }> {
  const { store, ownerKey, signal } = input;
  await store.waitForPendingCaptures(ownerKey);
  if (signal.aborted) {
    store.clearSession(ownerKey);
    throw new Error("Markup mosaic capture aborted");
  }
  const session = store.snapshotForOwner(ownerKey);
  const tiles = session ? groupMarkupStrokesIntoTiles(session.strokes, session.screens) : [];
  const text = formatDictationMarkupText({ ...input, tiles });
  let capturedUri: string | null = null;
  let persistedUri: string | null = null;
  try {
    if (!tiles.length) return { text, attachment: null };
    const captured = await store.renderMosaic(tiles, signal);
    capturedUri = captured.uri;
    if (signal.aborted) throw new Error("Markup mosaic capture aborted");
    persistedUri = await persistComposerAttachmentFile(
      captured.uri,
      MARKUP_MOSAIC_FILENAME,
      PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
    );
    if (signal.aborted) throw new Error("Markup mosaic capture aborted");
    return {
      text,
      attachment: {
        id: uuidv4(),
        type: "image",
        name: MARKUP_MOSAIC_FILENAME,
        mimeType: "image/jpeg",
        sizeBytes: captured.sizeBytes,
        fileUri: persistedUri,
        previewUri: persistedUri,
      },
    };
  } catch (error) {
    if (persistedUri) await removePersistedComposerAttachmentFile(persistedUri);
    throw error;
  } finally {
    if (capturedUri) releaseScrawlCapture(capturedUri);
    store.clearSession(ownerKey);
  }
}

export async function attachMarkupToComposerDraft(input: {
  readonly draftKey: string;
  readonly text: string;
  /** What the person said, when they spoke. */
  readonly transcript?: string;
  readonly attachment: DraftComposerImageAttachment | null;
  readonly signal?: AbortSignal;
}): Promise<boolean> {
  const { draftKey, attachment, signal } = input;
  const trimmed = input.text.trim();
  if (!attachment && !trimmed) return false;
  if (signal?.aborted) {
    if (attachment?.fileUri) await removePersistedComposerAttachmentFile(attachment.fileUri);
    throw new Error("Markup mosaic capture aborted");
  }
  if (attachment) {
    let accepted = false;
    try {
      accepted = appendComposerDraftAttachments(draftKey, [attachment]) === 0;
    } finally {
      if (!accepted && attachment.fileUri) {
        await removePersistedComposerAttachmentFile(attachment.fileUri);
      }
    }
    if (!accepted) return false;
  }
  if (trimmed) {
    const existing = getComposerDraftSnapshot(draftKey).text;
    const separator = existing.trim().length > 0 ? "\n\n" : "";
    appendComposerDraftText(draftKey, `${separator}${trimmed}`, {
      // Marks add a title, tile notes and file names to the words, and an agent can name a file.
      typed: trimmed === input.transcript?.trim(),
    });
  }
  return true;
}

export async function finalizeDictationMarkup(
  input: Transcript & { readonly draftKey: string },
): Promise<string | null> {
  try {
    const { text, attachment } = await composeDictationMarkup({
      ...input,
      store: dictationMarkupStore,
      ownerKey: input.draftKey,
    });
    if (!attachment) return null;
    let accepted = false;
    try {
      if (input.signal.aborted) throw new Error("Markup mosaic capture aborted");
      accepted = appendComposerDraftAttachments(input.draftKey, [attachment]) === 0;
      return accepted ? text : null;
    } finally {
      if (!accepted && attachment.fileUri)
        await removePersistedComposerAttachmentFile(attachment.fileUri);
    }
  } catch (error) {
    if (input.signal.aborted) throw error;
    console.warn("[dictation-markup] failed to capture mosaic", error);
    return null;
  }
}
