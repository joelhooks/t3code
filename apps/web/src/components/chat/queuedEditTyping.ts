import {
  composerTargetKey,
  useComposerDraftStore,
  type ComposerThreadTarget,
} from "../../composerDraftStore";

/**
 * Each queued edit's text for as long as only the message box itself changed it, or null once
 * anything else did. Suggestions, decisions, recalled prompts, the stash and pull request tasks all
 * write to the open draft, and some of that text is an agent's. None of them reports here: text the
 * box did not produce breaks the chain by itself, so a new one cannot be forgotten.
 */
const typedByKey = new Map<string, string | null>();

const readPrompt = (target: ComposerThreadTarget) =>
  useComposerDraftStore.getState().getComposerDraft(target)?.prompt ?? "";

/** `text` is the queued message as the edit opens. A page reload forgets it, and so the source. */
export function startQueuedEditTyping(target: ComposerThreadTarget, text: string): void {
  typedByKey.set(composerTargetKey(target), text);
}

/** Call with what the message box now holds, before the draft takes it. */
export function noteQueuedEditTyping(target: ComposerThreadTarget, nextPrompt: string): void {
  const key = composerTargetKey(target);
  const typed = typedByKey.get(key);
  if (typed === undefined) return;
  // Emptying the box removes whatever else was in it.
  typedByKey.set(key, nextPrompt === "" || typed === readPrompt(target) ? nextPrompt : null);
}

/** "web" when the draft holds the message box's own text; undefined when that is not known. */
export function queuedEditSource(target: ComposerThreadTarget): "web" | undefined {
  return typedByKey.get(composerTargetKey(target)) === readPrompt(target) ? "web" : undefined;
}
