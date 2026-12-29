import * as DateTime from "effect/DateTime";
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

export interface ComposerTap {
  readonly tappedAt: string;
  readonly spokenUnseen?: true;
}

/** Capture before waiting for transcription, attachments or routing. */
export const composerTap = (spokenUnseen = false): ComposerTap => ({
  tappedAt: DateTime.formatIso(DateTime.nowUnsafe()),
  ...(spokenUnseen ? { spokenUnseen: true } : {}),
});

export function composerTextClaims(draft: DraftText, sent: string, tap?: ComposerTap) {
  if (draft.origin?.htmlCard) return {};
  if (tap?.spokenUnseen) return { spokenUnseen: true as const };
  return typedByPerson(draft, sent) ? { typedByPerson: true as const } : {};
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
 * Call for every write to a draft, whoever makes it, before it lands. Shared by all drafts, as one
 * editor view shows several in turn. iOS and Android drop their undo history when the app replaces
 * the text, so there this is the second line of defence. When the person empties the box, their undo
 * still works and this is the only one.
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

/**
 * The longest length up to `limit` at which two texts are alike. `alike` compares one stretch, and
 * halving leaves that to the engine's own comparison: a loop over a long draft is slow on phones.
 */
function longestAlike(limit: number, alike: (from: number, to: number) => boolean): number {
  let known = 0;
  let most = limit;
  while (known < most) {
    const next = Math.ceil((known + most) / 2);
    if (alike(known, next)) known = next;
    else most = next - 1;
  }
  return known;
}

/** How far `text` starts and ends like `before`, and the least it can have added. */
function compareEnds(before: string, text: string) {
  const [a, b] = [before.length, text.length];
  const shorter = Math.min(a, b);
  const start = longestAlike(
    shorter,
    (from, to) => before.slice(from, to) === text.slice(from, to),
  );
  const end = longestAlike(
    shorter,
    (from, to) => before.slice(a - to, a - from) === text.slice(b - to, b - from),
  );
  return { start, end, added: b - start - Math.min(end, shorter - start) };
}

/** What can join the character before it, or is not a whole character by itself. */
const JOINS = /[\p{M}\u1160-\u11ff\ud800-\udfff\u{10000}-\u{10ffff}]/u;

/**
 * Whether at most one character is new, however the texts are spelled. Looks only at the characters
 * around the change, so a long draft is not normalized for each key.
 */
function addsOneCharacter(before: string, text: string): boolean {
  const { start, added } = compareEnds(before, text);
  if (added > 1 || text.charAt(start - 1) === "\r") return false;
  const around = `${before.charAt(start)} ${text.slice(start, start + 2)}`;
  return !JOINS.test(around) && asCompared(around) === around;
}

/**
 * Whether going from `before` to `text` may have put a replaced text back: it stands between a start
 * and an end that `before` had too. One change can fit several places, so every place is tried.
 */
function bringsBack(before: string, text: string): boolean {
  const { start, end, added } = compareEnds(before, text);
  // One character at a time is typing.
  if (added < 2) return false;
  for (const replaced of replacedTexts) {
    const size = replaced.length;
    if (size > text.length || text.length - size > before.length) continue;
    const first = Math.max(0, text.length - end - size);
    if (first <= start && text.slice(first, start + size).includes(replaced)) return true;
  }
  return false;
}

/**
 * Whether a change the native editor reports is typing. It reports an undo like any other change,
 * and an undo can bring back a card's text after it was sent or cleared. So text that left a draft
 * unvouched, and is back in one step, is not typing, whether it is the whole box or lands beside
 * words written since. Pastes and dictation the app itself receives do not come through here.
 */
export const isTypedEdit = (draft: DraftText, text: string): boolean =>
  replacedTexts.size === 0 ||
  addsOneCharacter(draft.text, text) ||
  !bringsBack(asCompared(draft.text), asCompared(text));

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
