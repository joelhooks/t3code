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
const isTyped = ({ text, origin }: DraftText): boolean =>
  !isBlank(text) && (origin?.typedText === text || origin?.typedText?.trim() === text.trim());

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

const MAX_REPLACED_CHARS = 1_000_000;
/** Text nobody vouched for that has left a draft, oldest first. Memory only, as native undo is. */
const replacedTexts = new Set<string>();
let replacedChars = 0;
const cost = (text: string) => text.length + 100;
// A native editor may hand back another spelling of an accent or a line break than it was given.
const asCompared = (text: string) => text.replace(/\r\n?/g, "\n").normalize("NFC");

/**
 * Call for every write to a draft, whoever makes it, before it lands. Shared by all drafts, because
 * one editor view, and so one undo history, can show several in turn.
 */
export function noteReplacedDraft(before: DraftText, after: DraftText | undefined): void {
  if (before.text === after?.text || isBlank(before.text) || isTyped(before)) return;
  const text = asCompared(before.text);
  if (replacedTexts.delete(text)) replacedChars -= cost(text);
  replacedTexts.add(text);
  replacedChars += cost(text);
  for (const oldest of replacedTexts) {
    if (replacedChars <= MAX_REPLACED_CHARS || oldest === text) break;
    replacedTexts.delete(oldest);
    replacedChars -= cost(oldest);
  }
}

/** What `text` puts into `before`, taken as one change. */
function insertedText(before: string, text: string): string {
  const shorter = Math.min(before.length, text.length);
  let start = 0;
  while (start < shorter && before[start] === text[start]) start++;
  let end = 0;
  while (end < shorter - start && before.at(-1 - end) === text.at(-1 - end)) end++;
  return text.slice(start, text.length - end);
}

/**
 * Whether a change the native editor reports is typing. It reports an undo like any other change,
 * and an undo can bring back a card's text after it was sent or cleared. So text that left a draft
 * unvouched, and is back in one step, is not typing, whether it is the whole box or lands beside
 * words written since. Pastes and dictation the app itself receives do not come through here.
 */
export function isTypedEdit(draft: DraftText, text: string): boolean {
  const inserted = insertedText(draft.text, text);
  return !(
    inserted.length > 1 &&
    (replacedTexts.has(asCompared(text)) || replacedTexts.has(asCompared(inserted)))
  );
}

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
 * True when all of `sent` came from the message box. A send that adds to the draft's text, such as
 * a decision's reference, does not count. Undefined means not known, never "no".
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
  saved: { readonly [Key in keyof SavedDraftOrigin]?: boolean | undefined } | undefined,
): { readonly origin?: DraftOrigin } {
  const origin = makeOrigin(
    saved?.typed === true && !isBlank(text) ? text : undefined,
    saved?.htmlCard === true,
  );
  return origin === undefined ? {} : { origin };
}
