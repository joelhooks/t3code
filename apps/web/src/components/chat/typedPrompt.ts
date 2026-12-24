import { isTypedDraft } from "@t3tools/client-runtime/draft-origin";

import {
  composerTargetKey,
  useComposerDraftStore,
  type ComposerThreadTarget,
} from "../../composerDraftStore";

/**
 * Drafts the message box changed while they held text it did not produce. Undo can bring that text
 * back into an emptied box, and the editor reports it like any other change.
 */
const undoHoldsOtherText = new Set<string>();

/** Saves what the message box now holds after its own change; `fromHistory` for an undo or redo. */
export function writeTypedPrompt(
  target: ComposerThreadTarget,
  prompt: string,
  fromHistory: boolean,
): void {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(target);
  const key = composerTargetKey(target);
  if (draft && draft.prompt.trim() !== "" && !isTypedDraft(draft.prompt, draft.origin)) {
    undoHoldsOtherText.add(key);
  }
  store.setPrompt(target, prompt, { typed: !(fromHistory && undoHoldsOtherText.has(key)) });
}
