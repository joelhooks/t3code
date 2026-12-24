import * as Schema from "effect/Schema";

/**
 * Where a draft's text came from. `typedText` is what the message box itself last wrote, by typing,
 * pasting or dictation. It vouches for the draft only while it equals the draft's text, so a card, a
 * suggestion, a link, a task or any writer added later ends that without knowing about it.
 */
export interface DraftOrigin {
  readonly typedText?: string;
  /** A card put text in the box since it was last empty. */
  readonly htmlCard?: true;
}

export interface DraftText {
  readonly text: string;
  readonly origin?: DraftOrigin | undefined;
}

const isBlank = (text: string) => text.trim() === "";

const makeOrigin = (typedText: string | undefined, htmlCard: boolean): DraftOrigin | undefined =>
  typedText === undefined && !htmlCard
    ? undefined
    : { ...(typedText === undefined ? {} : { typedText }), ...(htmlCard ? { htmlCard } : {}) };

/**
 * Whether the message box produced all of `text`; false for an empty draft. Space around it does not
 * count, since a send trims it.
 */
export const isTypedDraft = (text: string, origin: DraftOrigin | undefined): boolean =>
  !isBlank(text) && (origin?.typedText === text || origin?.typedText?.trim() === text.trim());
const isTyped = ({ text, origin }: DraftText) => isTypedDraft(text, origin);

/**
 * The origin once `text` replaces the draft's. `typed` only when the message box produced `text`
 * from what it held. Emptying the box forgets everything.
 */
export function nextDraftOrigin(
  draft: DraftText,
  text: string,
  typed: boolean,
): DraftOrigin | undefined {
  if (isBlank(text)) return undefined;
  if (!typed || text === draft.text) return draft.origin;
  const vouched = isBlank(draft.text) || isTyped(draft);
  return makeOrigin(vouched ? text : undefined, draft.origin?.htmlCard === true);
}

const MAX_UNDO_STATES = 500;
const undoStates = new Map<string, Set<string>>();

/**
 * Whether a phone editor's change is typing. It reports an undo like any other change, and an undo
 * can bring back a card's text the person had cleared. Undo lands on text the box held before, so a
 * jump of more than one character to a state nobody vouched for is not typing. Memory only, as undo
 * is. Pastes and dictation the app itself receives do not come through here.
 */
export function isTypedEdit(key: string, draft: DraftText, text: string): boolean {
  const states = undoStates.get(key);
  if (!isBlank(draft.text) && !isTyped(draft)) {
    if (states === undefined) undoStates.set(key, new Set([draft.text]));
    else if (states.size < MAX_UNDO_STATES) states.add(draft.text);
  }
  return !(text.length - draft.text.length > 1 && states?.has(text) === true);
}

/** For text whose `typed` meant less than all of it: a queued edit vouches only for its changes. */
export const withoutTyped = (origin: DraftOrigin | undefined): DraftOrigin | undefined =>
  makeOrigin(undefined, origin?.htmlCard === true);

export const withHtmlCard = (origin: DraftOrigin | undefined): DraftOrigin => ({
  ...origin,
  htmlCard: true,
});

/** The origin of `text`, which joins whole drafts and nothing else. */
export function joinedDraftOrigin(
  text: string,
  drafts: ReadonlyArray<DraftText>,
): DraftOrigin | undefined {
  const parts = drafts.filter((draft) => !isBlank(draft.text));
  return makeOrigin(
    parts.length > 0 && parts.every(isTyped) ? text : undefined,
    parts.some((draft) => draft.origin?.htmlCard === true),
  );
}

/**
 * True when a person typed or dictated all of `sent`. A send that adds to the draft's text, such as
 * a prompt prefix, is no longer only theirs. Undefined means not known, never "no".
 */
export function typedByPerson(draft: DraftText, sent: string): true | undefined {
  return isTyped(draft) && draft.text.trim() === sent.trim() ? true : undefined;
}

/** What a saved draft holds beside its text. An app that does not know the field drops it. */
export const SavedDraftOrigin = Schema.Struct({
  typed: Schema.optionalKey(Schema.Boolean),
  htmlCard: Schema.optionalKey(Schema.Boolean),
});
export type SavedDraftOrigin = typeof SavedDraftOrigin.Type;

/** Spread into a saved draft. */
export function saveDraftOrigin(draft: DraftText): { readonly origin?: SavedDraftOrigin } {
  const typed = isTyped(draft);
  const htmlCard = draft.origin?.htmlCard === true;
  return typed || htmlCard
    ? { origin: { ...(typed ? { typed } : {}), ...(htmlCard ? { htmlCard } : {}) } }
    : {};
}

/** Spread into a draft read back with `text`, exactly as it was saved. */
export function loadDraftOrigin(
  text: string,
  saved: { readonly [Key in keyof SavedDraftOrigin]?: unknown } | null | undefined,
): { readonly origin?: DraftOrigin } {
  const origin = makeOrigin(
    saved?.typed === true && !isBlank(text) ? text : undefined,
    saved?.htmlCard === true,
  );
  return origin === undefined ? {} : { origin };
}
