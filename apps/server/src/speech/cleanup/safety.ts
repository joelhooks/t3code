import { graphemePrefix, graphemeSegmenter } from "@t3tools/shared/graphemes";

import { DASHES, isCjk } from "./atoms.ts";
import { bareCase, norm, number } from "./itn.ts";
import {
  chars,
  containsAny,
  endsWithAny,
  isAlphabetic,
  isAlphanumeric,
  isAsciiDigit,
  isLowercase,
  isNumeric,
  isUppercase,
  lastChar,
  startsWithAny,
  trimEndChars,
  trimStartChars,
  utf8Length,
} from "./text.ts";

export type Action = "keep" | "filler" | "opener" | "restart" | "correction";

const isWordCharacter = (ch: string) => isAlphabetic(ch) || isNumeric(ch) || ch === "_";

/** A word as vocabulary protection compares it: lowercased, NFC, edge punctuation off. */
function bare(word: string): string {
  const lowered = word.toLowerCase().normalize("NFC");
  return trimEndChars(
    trimStartChars(lowered, (ch) => !(isWordCharacter(ch) || ch === "$" || ch === "#")),
    (ch) => !(isWordCharacter(ch) || ch === "%" || ch === "#" || ch === "+"),
  );
}

/** Dictionary terms, word by word. A term of several words protects each; one letter, none. */
export class ProtectedTerms {
  private readonly words: ReadonlySet<string>;
  constructor(terms: Iterable<string> = []) {
    const words = new Set<string>();
    for (const term of terms)
      for (const word of term.split(/\p{White_Space}+/u)) {
        const value = bare(word);
        if (chars(value).length >= 2) words.add(value);
      }
    this.words = words;
  }
  contains(word: string): boolean {
    return this.words.has(bare(word));
  }
}

const apostrophe = (word: string) => norm(word).replaceAll("’", "'");

/** Structured tokens are never repunctuated; plain integers may change clause punctuation. */
export function surfaceLocked(word: string): boolean {
  const list = chars(word);
  return (
    list.some(isCjk) ||
    containsAny(word, "。、，！？：；") ||
    containsAny(word, "@/\\_`-") ||
    word.startsWith("--") ||
    (list.some(isNumeric) && !chars(norm(word)).every(isAsciiDigit)) ||
    list.some((ch, i) => i + 1 < list.length && isLowercase(ch) && isUppercase(list[i + 1]!)) ||
    (word.includes(".") &&
      word.split(".").filter((part) => chars(part).some(isAlphanumeric)).length > 1)
  );
}

export const caseLocked = (word: string) => surfaceLocked(word) || chars(word).some(isNumeric);

const isVocalBackchannel = (word: string) => ["uh-huh", "mm-hmm", "mm-hm", "uh-uh"].includes(word);

const isNegation = (word: string) =>
  [
    "no",
    "not",
    "never",
    "none",
    "nothing",
    "nobody",
    "cannot",
    "neither",
    "nor",
    "without",
  ].includes(word) || word.endsWith("n't");

function isProtected(word: string, terms: ProtectedTerms): boolean {
  const bareWord = apostrophe(word);
  if (isVocalBackchannel(bareWord)) return terms.contains(word);
  return (
    terms.contains(word) ||
    caseLocked(word) ||
    chars(word).some(isCjk) ||
    word.includes("-") ||
    isNegation(bareWord)
  );
}

const CLOSERS = "\"'”’)]}»";
const endsTerminal = (word: string) => endsWithAny(trimEndChars(word, CLOSERS), ".?!。？！");

export const startsUppercaseLetter = (word: string) => {
  const first = chars(trimStartChars(word, "\"'([{“‘«"))[0];
  return first !== undefined && isUppercase(first);
};

const endsWord = (word: string) => {
  const last = lastChar(word);
  return last !== undefined && isAlphanumeric(last);
};
const endsWordOrApostrophe = (word: string) => {
  const last = lastChar(word);
  return last !== undefined && (isAlphanumeric(last) || last === "'" || last === "’");
};

/** Quotative "like" before reported speech, never "was like super flaky". */
function quotative(words: ReadonlyArray<string>, i: number): boolean {
  if (i === 0 || i + 1 === words.length || norm(words[i]!) !== "like") return false;
  const left = apostrophe(words[i - 1]!);
  const right = apostrophe(words[i + 1]!);
  return (
    [
      "am",
      "is",
      "are",
      "was",
      "were",
      "be",
      "been",
      "i'm",
      "he's",
      "she's",
      "it's",
      "we're",
      "they're",
      "you're",
      "say",
      "says",
      "said",
      "go",
      "goes",
      "went",
    ].includes(left) &&
    (startsWithAny(words[i + 1]!, '"“‘') ||
      [
        "i",
        "we",
        "you",
        "he",
        "she",
        "they",
        "it",
        "let's",
        "wait",
        "stop",
        "hey",
        "wow",
        "oh",
        "what",
        "why",
        "how",
      ].includes(right))
  );
}

/** "I mean" as subject and verb right after an unpunctuated subordinator ("what I mean is"). */
function subordinateIMean(words: ReadonlyArray<string>, actions: ReadonlyArray<Action>, i: number) {
  return (
    i > 0 &&
    i + 1 < words.length &&
    actions[i] === "filler" &&
    actions[i + 1] === "filler" &&
    norm(words[i]!) === "i" &&
    norm(words[i + 1]!) === "mean" &&
    endsWord(words[i - 1]!) &&
    ["when", "whenever", "what", "whatever", "if"].includes(norm(words[i - 1]!))
  );
}

/** Emphatic or transitive verb "like" ("I do like the layout"), never filler "like". */
function grammaticalVerbLike(words: ReadonlyArray<string>, i: number): boolean {
  if (i === 0 || i + 1 >= words.length || norm(words[i]!) !== "like") return false;
  if (!endsWordOrApostrophe(words[i - 1]!)) return false;
  const left = apostrophe(words[i - 1]!);
  const right = apostrophe(words[i + 1]!);
  const isGerund =
    utf8Length(right) >= 5 &&
    right.endsWith("ing") &&
    !["anything", "everything", "nothing", "something"].includes(right);
  const definite =
    isGerund ||
    [
      "the",
      "this",
      "that",
      "these",
      "those",
      "it",
      "them",
      "him",
      "her",
      "us",
      "me",
      "you",
      "my",
      "our",
      "your",
      "his",
      "its",
      "their",
    ].includes(right);
  const anyNoun = definite || right === "a" || right === "an";
  if (["i", "you", "we", "they", "who"].includes(left)) return anyNoun && endsWord(words[i]!);
  const prev2 =
    i >= 2 && endsWordOrApostrophe(words[i - 2]!) ? apostrophe(words[i - 2]!) : undefined;
  switch (left) {
    case "don't":
    case "doesn't":
    case "didn't":
      return anyNoun;
    case "do":
    case "does":
    case "did":
      return (
        definite &&
        prev2 !== undefined &&
        ![
          "to",
          "let's",
          "lets",
          "can",
          "could",
          "will",
          "would",
          "shall",
          "should",
          "may",
          "might",
          "must",
        ].includes(prev2)
      );
    case "actually":
    case "really":
      return anyNoun && prev2 !== undefined && ["i", "you", "we", "they", "who"].includes(prev2);
    default:
      return false;
  }
}

const idiomaticLaLa = (words: ReadonlyArray<string>, i: number) =>
  norm(words[i]!) === "la" &&
  ((i + 1 < words.length && norm(words[i + 1]!) === "la") ||
    (i > 0 && norm(words[i - 1]!) === "la"));

/** Comma-separated `[object, subject]` pronoun boundary ("drop it, it works"). */
function clauseBoundaryRepeat(words: ReadonlyArray<string>, start: number, end: number) {
  if (end - start !== 1 || start === 0 || end + 1 >= words.length) return false;
  const word = words[start]!;
  if (!word.endsWith(",")) return false;
  const bareWord = norm(word);
  if (!["it", "that", "this"].includes(bareWord) || norm(words[end]!) !== bareWord) return false;
  const prevRaw = words[start - 1]!;
  if (!endsWord(prevRaw)) return false;
  const prev = norm(prevRaw);
  if (
    [
      "and",
      "but",
      "or",
      "nor",
      "so",
      "yet",
      "if",
      "when",
      "whenever",
      "while",
      "because",
      "since",
      "although",
      "though",
      "unless",
      "until",
      "whereas",
      "whether",
      "where",
      "i",
      "you",
      "he",
      "she",
      "we",
      "they",
      "who",
      "the",
      "a",
      "an",
      "am",
      "is",
      "are",
      "was",
      "were",
    ].includes(prev)
  )
    return false;
  if (start === 1 && ["at", "by", "for", "from", "in", "of", "on", "to", "with"].includes(prev))
    return false;
  return ![
    "i",
    "you",
    "he",
    "she",
    "we",
    "they",
    "the",
    "a",
    "an",
    "my",
    "our",
    "your",
    "his",
    "her",
    "their",
  ].includes(apostrophe(words[end + 1]!));
}

function clauseFinalActually(
  words: ReadonlyArray<string>,
  actions: ReadonlyArray<Action>,
  start: number,
  end: number,
) {
  return (
    end - start >= 2 &&
    actions.slice(start, end).includes("correction") &&
    norm(words[end - 1]!) === "actually" &&
    (end === words.length ||
      endsTerminal(words[end - 1]!) ||
      endsWithAny(trimEndChars(words[end - 1]!, "\"'”’)]}"), ";:"))
  );
}

function pairedReplacementAllows(
  words: ReadonlyArray<string>,
  end: number,
  i: number,
  terms: ProtectedTerms,
  hasCue: boolean,
): boolean {
  if (end >= words.length) return false;
  const word = words[i]!;
  const bareWord = apostrophe(word);
  const right = words[end]!;
  const rightBare = apostrophe(right);
  if (isNegation(bareWord)) {
    const cueNo =
      bareWord === "no" &&
      hasCue &&
      !["what", "why", "how", "where", "who", "when"].includes(rightBare);
    if (!cueNo && !isNegation(rightBare)) return false;
  }
  if (chars(word).some(isNumeric) && !chars(right).some(isNumeric) && number([right]) === undefined)
    return false;
  if (chars(word).some(isCjk) && !chars(right).some(isCjk)) return false;
  const bothCapitalized = startsUppercaseLetter(word) && startsUppercaseLetter(right);
  if (
    (surfaceLocked(word) || word.includes("-")) &&
    !surfaceLocked(right) &&
    !right.includes("-") &&
    !bothCapitalized
  )
    return false;
  if (terms.contains(word) && !terms.contains(right) && !surfaceLocked(right) && !bothCapitalized)
    return false;
  return true;
}

/** Structured tokens repeat only with the same casing: "fooBar, foobar" is not a repeat. */
const sameWord = (a: string, b: string) =>
  norm(a) !== "" &&
  (caseLocked(a) || caseLocked(b) ? bareCase(a) === bareCase(b) : norm(a) === norm(b));

const sameWords = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.every((a, k) => sameWord(a, right[k]!));

const CORRECTION_START = 11;
const CORRECTION_CONTINUE = 12;
const CUE_START = 13;
const CUE_CONTINUE = 14;

const WEEKDAY = /^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/i;
const NUMERAL = /^\d+(?:\.\d+)*$/;
const CLOCK = /^(?:[01]?\d|2[0-3]):[0-5]\d$/;
const PREPOSITION = /^(?:at|on|to|from|by|for|in)$/i;
const NAME = /^[A-Z][a-zA-Z]+$/;

const sameValueKind = (left: string, right: string) =>
  [WEEKDAY, NUMERAL, CLOCK, /^(?:true|false)$/i].some(
    (kind) => kind.test(left) && kind.test(right),
  ) ||
  (number([left]) !== undefined && number([right]) !== undefined);

/**
 * The changed value on each side of a cue. When the phrase around it repeats ("on the staging
 * server, sorry, on the main server"), the shared prefix stays on the left, so safety compares
 * 3.10 with 3.11 and not 3.10 with "Python".
 */
function substitution(words: ReadonlyArray<string>, cue: number) {
  const right = cue + 1;
  for (let n = Math.min(4, cue, words.length - right); n >= 2; n -= 1) {
    const left = cue - n;
    let same = 0;
    while (same < n && sameWord(words[left + same]!, words[right + same]!)) same += 1;
    if (same === n) continue;
    const sameLast = sameWord(words[cue - 1]!, words[cue + n]!);
    // Only the number changes: "45 minutes, no, 25 minutes".
    if (same === 0) {
      if (n === 2 && sameLast && NUMERAL.test(words[left]!) && NUMERAL.test(words[right]!))
        return { from: left, to: right, matched: true };
      continue;
    }
    if (n - same > 2 || (n - same === 2 && !sameLast)) continue;
    // Only the unit changes: a number belongs to its unit, so both are replaced.
    const at = NUMERAL.test(words[left + same - 1]!) ? same - 1 : same;
    return { from: left + at, to: right + at, matched: true };
  }
  return { from: cue - 1, to: right, matched: false };
}

/** Another "yes" or negation in the sentence: "yes for Monday, no, for Tuesday". */
function hasOtherAnswer(words: ReadonlyArray<string>, cue: number): boolean {
  const answers = (word: string) => norm(word) === "yes" || isNegation(apostrophe(word));
  for (let i = cue - 1; i >= 0 && !endsTerminal(words[i]!); i -= 1)
    if (answers(words[i]!)) return true;
  for (let i = cue + 1; i < words.length; i += 1) {
    if (answers(words[i]!)) return true;
    if (endsTerminal(words[i]!)) return false;
  }
  return false;
}

/**
 * The tagger can delete the instruction with the corrected value, or leave a repeated label.
 * For a correction it marked in `start..end`, the words to delete instead: `from..to`.
 */
function correctedValue(
  words: ReadonlyArray<string>,
  states: ReadonlyArray<number>,
  start: number,
  end: number,
) {
  const cue = end - 1;
  if (
    cue < 2 ||
    end >= words.length ||
    states[start] !== CORRECTION_START ||
    states[cue] !== CUE_START ||
    !/^(?:sorry|no),?$/i.test(words[cue]!) ||
    states.slice(start + 1, cue).some((state) => state !== CORRECTION_CONTINUE) ||
    words.slice(start, cue).some(endsTerminal)
  )
    return undefined;
  const { from, to, matched } = substitution(words, cue);
  if (
    from < start ||
    states.slice(end, to + 1).some((state) => state !== 0) ||
    !/^[a-z0-9]+(?:[.:][0-9]+)*,?$/i.test(words[from]!) ||
    !/^[a-z0-9]+(?:[.:][0-9]+)*[.!?,]?$/i.test(words[to]!)
  )
    return undefined;
  const last = to + (cue - 1 - from);
  const next = words[last + 1];
  const finishes = next === undefined || endsTerminal(words[last]!);
  // A new clause replaces the whole instruction: "Use the old one, sorry, the new one is better".
  // A preposition can still lead to one, so an instruction comes back only at a sentence end.
  const restoresInstruction = from - start > to - end;
  if (
    !finishes &&
    (restoresInstruction ||
      !(
        words[last]!.endsWith(",") ||
        /^(?:at|for|in|on|to|with|by|before|after|then|and|morning|afternoon|evening|instead)$/.test(
          norm(next),
        )
      ))
  )
    return undefined;
  const isNo = norm(words[cue]!) === "no";
  if (!isNo) return matched ? { from, to, isNo } : undefined;
  // In doubt "no" is a negation, and dropping it inverts the text.
  const old = bareCase(words[from]!);
  const replacement = bareCase(words[to]!);
  const replaces =
    words[cue]!.endsWith(",") &&
    words[cue - 1]!.endsWith(",") &&
    !words[last]!.endsWith(",") &&
    !(from === 1 && PREPOSITION.test(words[0]!)) &&
    (to > end || sameValueKind(old, replacement) || (NAME.test(old) && NAME.test(replacement))) &&
    !hasOtherAnswer(words, cue);
  return replaces ? { from, to, isNo } : undefined;
}

/** For each word, whether a negation comes before it in its sentence. */
function negatedWords(words: ReadonlyArray<string>): boolean[] {
  let negated = false;
  return words.map((word) => {
    const before = negated;
    negated = !endsTerminal(word) && (negated || isNegation(apostrophe(word)));
    return before;
  });
}

const opensOrHoldsQuote = (word: string) => containsAny(word, '"“”`') || startsWithAny(word, "'‘");

// A correction near a negation can reverse an instruction even if the negation survives.
// Only hesitation and stutter may go in that sentence and the next.
const wordSet = (words: string) => new Set(words.split(/\s+/));
const noWords = wordSet(
  `no nope nah not never none nothing nobody nowhere neither nor cannot without
   unless except instead rather hardly barely rarely against quit quits quitting
   dont doesnt didnt cant wont isnt arent wasnt werent shouldnt couldnt wouldnt
   mustnt neednt hasnt havent hadnt`,
);
const noVerbs = "stop avoid refus skip forbid prevent refrain prohibit disallow".split(" ");
const noCues = wordSet("no nope nah");
const cueWords = wordSet("wait sorry actually scratch that i mean hold on no rather make");
const abbreviations = wordSet(
  `mr mrs ms dr st vs etc prof jr sr inc ltd approx dept capt gen sgt lt col
   jan feb mar apr jun jul aug sep sept oct nov dec mon tue tues wed thu thur thurs fri sat sun`,
);
const hesitations = wordSet("um umm uh uhh uhm er erm hm hmm mm mhm ah");
const openers = wordSet("so okay ok well alright yeah");
const unfinished = wordSet(
  `a an the my your our their his its and or but if because i we they he she
   to of is are was were`,
);

// "Add, address" starts with a whole word, unlike "ren, rename".
const shortWords = wordSet(
  `act add aim app art ask bad ban bar bed bet bid big bit box bug bus buy by bye can cap car
   cat cut dad day dig do doc dog dry eat end eye far fax fit fix fly for fry fun gap gas get go
   hit hot how hub in ice it job jog key kid kit lab law lay leg let lie log lot low man map may
   me men mix mod mom mop nap net new now off old on one or out own pad pal pan par pat pay pen
   per pet pin pop pot pro pub put ran raw red rip rob row rub run saw say sea see set sit six
   sky so sub sum sun tag tap tax tea ten tie tip toe ton too top toy try two up use van vet war
   wax way web wet who why win yes zip`,
);

// Swift classifies a Character by its first scalar. A combining mark stays with its letter.
const isLetterOrNumber = (ch: string) => /^[\p{Alphabetic}\p{N}]/u.test(ch);
const graphemes = (word: string) =>
  /^\p{ASCII}*$/u.test(word)
    ? chars(word)
    : Array.from(graphemeSegmenter().segment(word), ({ segment }) => segment);

function plainWord(word: string) {
  const lower = graphemes(word.toLowerCase()).map((ch) => ("’‘ʼ′´`".includes(ch) ? "'" : ch));
  const start = lower.findIndex(isLetterOrNumber);
  return start < 0 ? "" : lower.slice(start, lower.findLastIndex(isLetterOrNumber) + 1).join("");
}

function saysNo(plain: ReadonlyArray<string>, i: number) {
  // Words can hang together, as in "don't…merge" or "--no-verify".
  const parts = graphemes(plain[i]!)
    .map((ch) => (isLetterOrNumber(ch) || ch === "'" ? ch : " "))
    .join("")
    .split(/ +/);
  return (
    parts.some(
      (part) =>
        noWords.has(part) ||
        part.endsWith("n't") ||
        noVerbs.some((stem) => graphemePrefix(part, stem.length) === stem),
    ) ||
    (parts.at(-1) === "hold" && plain[i + 1] === "off")
  );
}

const endsInMark = (word: string) => endsWithAny(word, ",.;:!?…" + DASHES);

function endsSentence(word: string) {
  const bare = trimEndChars(word, "\"')]}”’");
  if (!bare.endsWith(".")) return endsWithAny(bare, "?!");
  const stem = bare.slice(0, -1).toLowerCase();
  return !stem.includes(".") && chars(stem).length >= 2 && !abbreviations.has(stem);
}

function nearNo(
  words: ReadonlyArray<string>,
  plain: ReadonlyArray<string>,
  actions: ReadonlyArray<Action>,
) {
  let first = 0;
  let sentence = 0;
  const sentences = words.map((word, i) => {
    const current = sentence;
    // A lone "Sorry." must not put the replacement out of reach.
    if (i > first && endsSentence(word)) {
      sentence += 1;
      first = i + 1;
    }
    return current;
  });

  const guarded = new Set<number>();
  // Scan backwards so every "no" can check the remaining cue words in constant time.
  let cueBeforeReplacement = false;
  for (let i = words.length - 1; i >= 0; i -= 1) {
    const deleted = actions[i] !== "keep";
    const word = plain[i]!;
    const cue =
      deleted &&
      cueBeforeReplacement &&
      noCues.has(word) &&
      i > 0 &&
      (endsInMark(words[i]!) || endsInMark(words[i - 1]!));
    if (!cue && saysNo(plain, i)) {
      guarded.add(sentences[i]!);
      guarded.add(sentences[i]! + 1);
    }
    cueBeforeReplacement =
      !deleted || (cueBeforeReplacement && (words[i] === "" || cueWords.has(word)));
  }
  return sentences.map((id) => guarded.has(id));
}

function isStutter(
  words: ReadonlyArray<string>,
  plain: ReadonlyArray<string>,
  cut: ReadonlyArray<number>,
  end: number,
) {
  if (end + cut.length > words.length || cut.some((i) => endsSentence(words[i]!))) return false;
  const said = cut.map((i) => plain[i]!);
  if (!said.slice(0, -1).every((word, i) => word === plain[end + i])) return false;
  const last = said.at(-1);
  if (!last) return false;
  const again = plain[end + cut.length - 1]!;
  if (last !== again)
    return chars(last).length <= 3 && again.startsWith(last) && !shortWords.has(last);
  return unfinished.has(last) || said.some((word) => word === "not" || word.endsWith("n't"));
}

function keepNearNo(words: ReadonlyArray<string>, actions: Action[]) {
  if (actions.every((action) => action === "keep")) return 0;
  const plain = words.map(plainWord);
  const guarded = nearNo(words, plain, actions);
  let restored = 0;
  let start = 0;
  while (start < actions.length) {
    if (actions[start] === "keep") {
      start += 1;
      continue;
    }
    const cut: number[] = [];
    let end = start;
    while (end < actions.length && actions[end] !== "keep") {
      const i = end;
      end += 1;
      const word = plain[i]!;
      if (hesitations.has(word) || (actions[i] === "opener" && openers.has(word))) continue;
      // "It's not, like, ready" versus "I don't like it".
      if (
        actions[i] === "filler" &&
        word === "like" &&
        i > 0 &&
        endsInMark(words[i - 1]!) &&
        endsInMark(words[i]!)
      )
        continue;
      cut.push(i);
    }
    if (cut.some((i) => guarded[i]) && !isStutter(words, plain, cut, end)) {
      for (const i of cut) actions[i] = "keep";
      restored += cut.length;
    }
    start = end;
  }
  return restored;
}

// Z-algorithm over the kept prefix, a nonmatching separator, then the cut. A long
// stutter would otherwise compare the same words again at every possible split.
function repeatLengths(
  words: ReadonlyArray<string>,
  actions: ReadonlyArray<Action>,
  start: number,
  end: number,
) {
  let kept = 0;
  while (kept < end - start && actions[end + kept] === "keep") kept += 1;
  const sequence = [...words.slice(end, end + kept), "", ...words.slice(start, end)];
  const lengths = Array<number>(sequence.length).fill(0);
  let left = 0;
  let right = 0;
  for (let i = 1; i < sequence.length; i += 1) {
    let n = i < right ? Math.min(right - i, lengths[i - left]!) : 0;
    while (i + n < sequence.length && sameWord(sequence[n]!, sequence[i + n]!)) n += 1;
    lengths[i] = n;
    if (i + n > right) {
      left = i;
      right = i + n;
    }
  }
  return lengths.slice(kept + 1);
}

/** Positions in `start..end` covered by a stacked or suffix exact repeat of `words[end..]`. */
function repeatedMask(
  words: ReadonlyArray<string>,
  actions: ReadonlyArray<Action>,
  start: number,
  end: number,
): boolean[] {
  const len = end - start;
  const lengths = repeatLengths(words, actions, start, end);
  // A valid suffix consists of fillers and repeats. The nearest valid suffix tells
  // us whether any split works. On replay, prefer a filler, then the longest repeat.
  const next = Array<number>(len + 2);
  next[len] = len;
  next[len + 1] = len + 1;
  for (let i = len - 1; i >= 0; i -= 1) {
    const filler = actions[start + i] === "filler" && next[i + 1] === i + 1;
    const min = ["no", "not", "never"].includes(norm(words[start + i]!)) ? 2 : 1;
    const repeat = next[i + min]! <= i + lengths[i]!;
    next[i] = filler || repeat ? i : next[i + 1]!;
  }
  const previous = Array<number>(len + 1);
  for (let i = next[0]!; i <= len; i += 1) {
    previous[i] = next[i] === i ? i : previous[i - 1]!;
  }
  const mask = Array<boolean>(len).fill(false);
  let i = next[0]!;
  while (i < len) {
    if (actions[start + i] === "filler" && next[i + 1] === i + 1) {
      i += 1;
      continue;
    }
    const split = previous[i + lengths[i]!]!;
    mask.fill(true, i, split);
    i = split;
  }
  return mask;
}

/**
 * Permanent vetoes. A proposed deletion run comes back whole when it would lose a protected
 * word without a matching replacement, cross a sentence end without an exact repeat, or is
 * grammatical context. `states` are the tagger's; a correction moved onto its value updates them.
 * An all-delete line is restored. Returns how many words were restored.
 */
export function enforce(
  words: ReadonlyArray<string>,
  actions: Action[],
  states: number[],
  terms: ProtectedTerms,
): number {
  let restored = keepNearNo(words, actions);
  let quoted: boolean | undefined;
  let negated: boolean[] | undefined;
  let prevKept = -1;
  let scanned = 0;
  let start = 0;
  while (start < actions.length) {
    if (actions[start] === "keep") {
      start += 1;
      continue;
    }
    let end = start;
    const kind = actions[start]!;
    if (kind === "filler" || kind === "opener")
      while (end < actions.length && actions[end] === kind) end += 1;
    else while (end < actions.length && actions[end] !== "keep") end += 1;
    let correctingNo: number | undefined;
    const value = kind === "correction" ? correctedValue(words, states, start, end) : undefined;
    const cueEnd = end;
    // Quoted text can be a literal to keep, so only the tagger edits a line with quotes.
    // "Don't use 3.10, sorry, use 3.11" must not become "Don't use 3.11".
    if (
      value &&
      !(quoted ??= words.some(opensOrHoldsQuote)) &&
      !(negated ??= negatedWords(words))[value.from]
    ) {
      if (value.isNo) correctingNo = end - 1;
      actions.fill("keep", start, value.from);
      states.fill(0, start, value.from);
      actions.fill("correction", end, value.to);
      states.fill(CUE_CONTINUE, end, value.to);
      restored += value.from - start;
      start = value.from;
      end = value.to;
    }
    for (; scanned < start; scanned += 1) {
      if (actions[scanned] === "keep") prevKept = scanned;
    }
    if (prevKept >= 0 && !endsTerminal(words[prevKept]!)) {
      let termIdx = start;
      while (termIdx < end && !endsTerminal(words[termIdx]!)) termIdx += 1;
      if (termIdx < end && !actions.slice(start, termIdx + 1).every((a) => a === "filler")) {
        const n = termIdx + 1 - start;
        const exactRepeat =
          end + n <= words.length &&
          actions.slice(end, end + n).every((a) => a === "keep") &&
          sameWords(words.slice(start, termIdx + 1), words.slice(end, end + n)) &&
          endsTerminal(words[end + n - 1]!) &&
          !(n === 1 && ["no", "not", "never"].includes(norm(words[start]!)));
        if (!exactRepeat) {
          actions.fill("keep", start, termIdx + 1);
          restored += n;
          start = termIdx + 1;
          continue;
        }
      }
    }
    const spanPaired =
      start === 0 || states[start - 1]! < CORRECTION_START || actions[start - 1] !== "keep";
    const cue = words
      .slice(start, end)
      .findIndex((word) =>
        ["wait", "sorry", "mean", "meant", "instead", "rather"].includes(norm(word)),
      );
    let repeated: boolean[] | undefined;
    let veto =
      clauseFinalActually(words, actions, start, end) || clauseBoundaryRepeat(words, start, end);
    for (let i = start; i < end && !veto; i += 1) {
      veto =
        ((quotative(words, i) || grammaticalVerbLike(words, i)) && actions[i] !== "keep") ||
        idiomaticLaLa(words, i) ||
        (isProtected(words[i]!, terms) &&
          !(repeated ??= repeatedMask(words, actions, start, end))[i - start] &&
          !(
            spanPaired &&
            states[i]! >= CORRECTION_START &&
            (i === correctingNo ||
              // The label repeated after the cue survives before the value.
              i >= cueEnd ||
              pairedReplacementAllows(words, end, i, terms, cue >= 0) ||
              (cueEnd < end &&
                pairedReplacementAllows(words, cueEnd, i, terms, cue >= 0 && start + cue < cueEnd)))
          ));
    }
    if (veto) {
      actions.fill("keep", start, end);
      restored += end - start;
    } else {
      for (let i = start; i < end; i += 1) {
        if (subordinateIMean(words, actions, i)) {
          actions.fill("keep", i, i + 2);
          restored += 2;
        }
      }
    }
    start = end;
  }
  if (!actions.includes("keep")) {
    restored += actions.length;
    actions.fill("keep");
  }
  return restored;
}
