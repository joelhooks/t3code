import {
  CASUAL_SPEECH_POST_PROCESSING_PROMPT,
  type SpeechCleanupStyle,
  type SpeechPostProcessingPromptSettings,
} from "@t3tools/contracts/speech";

export function speechCleanupStyle(settings: {
  readonly speechCleanupStyle?: SpeechCleanupStyle;
  readonly speechRemoveFillerWords?: boolean;
}): SpeechCleanupStyle {
  return (
    settings.speechCleanupStyle ?? (settings.speechRemoveFillerWords === false ? "off" : "clean")
  );
}

export function speechCleanupPrompt(
  style: SpeechCleanupStyle,
  prompt: SpeechPostProcessingPromptSettings = { mode: "default", customInstructions: "" },
): SpeechPostProcessingPromptSettings {
  if (prompt.mode === "custom" && prompt.customInstructions.trim()) return prompt;
  return style === "casual"
    ? { mode: "custom", customInstructions: CASUAL_SPEECH_POST_PROCESSING_PROMPT }
    : prompt;
}

const languageFillers: Readonly<Record<string, string>> = {
  en: "um|ah|eh|erm",
  de: "äh|ähm",
  fr: "euh",
};

// Match whole speech tokens only. In particular, leave paths, URLs, hyphenated
// words, quoted examples and inline code alone.
const universal = "uh|uhm|umm|uhh|uhhh|ehh|ehm|ahm|hmm|hm|mmm|хм|ммм";
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const patterns = new Map<string, RegExp>();
function fillerPattern(language: string, cue: string) {
  const key = language + "\0" + cue;
  const cached = patterns.get(key);
  if (cached) return cached;
  const extra = languageFillers[language];
  const words = extra ? universal + "|" + extra : universal;
  const keep = cue ? cue.split(/\s+/).map(escapeRegex).join("\\s+") : "(?!)";
  const pattern = new RegExp(
    "(?<!\\S)(?:(" + keep + ")(?=[\\s,.!?]|$)|(?:" + words + ")[,.]?(?=\\s|$|[!?]))",
    "giu",
  );
  if (patterns.size >= 64) patterns.clear();
  patterns.set(key, pattern);
  return pattern;
}

// Restrict case changes to common English openings. An unknown first word
// could be a name, a command, or a case-sensitive identifier.
const opening =
  /^(?:a|an|the|it|this|that|there|we|you|he|she|they|can|could|would|should|will|do|does|did|is|are|let|please|hey|hello|hi|just|okay|ok|so|now|what|when|where|why|how|add|change|build|check|create|delete|fix|give|help|keep|make|move|open|remove|run|set|show|tell|test|try|update|use|write)(?=[ ’'!?,]|\.(?:\s|$)|$)/i;
const stutter =
  /(?<!\S)(i|we|you|he|she|they|it|the|a|an|to|can|could|would|let)(?:(?:,?[ \t]+|-[ \t]*)\1)+(?=\s|[,.!?](?:\s|$)|$)/gi;

export function cleanSpeechTranscript(
  text: string,
  style: SpeechCleanupStyle | undefined,
  locale?: string,
  correctionCue = "",
): string {
  if (style === "off" || !text) return text;
  const language = locale?.split(/[-_]/, 1)[0]?.toLowerCase();
  const english = !language || language === "auto" || language === "en";
  const cue = correctionCue.trim();
  const pattern = fillerPattern(english ? "en" : language, cue);
  function cleanPhrase(phrase: string) {
    const filtered = phrase.replace(pattern, (match, preserved: string | undefined) =>
      preserved || /^[A-Z]{2,}[,.]?$/.test(match) ? match : "",
    );
    let result = filtered;
    if (filtered !== phrase) {
      result = result
        .replace(/[ \t]{2,}/g, " ")
        .replace(/[ \t]*([\r\n])[ \t]*/g, "$1")
        .replace(/,[ \t]*([,.!?])/g, "$1")
        .replace(/[ \t]+([,!?])/g, "$1");
      if (english) result = result.replace(/\b(I|we|you|they|the|a|an|to), (?=\w)/gi, "$1 ");
    }
    // Older clients requested filler removal only and expect the recognizer's casing.
    if (!style || !english) return result;
    if (!cue) result = result.replace(stutter, "$1");
    if (style === "casual") return result;
    return result.replace(/(?<!\S)i(?=\s|[’']|[,.!?](?:\s|$)|$)/g, "I");
  }
  const filtered = text.includes("`")
    ? text
        .split(/(`[^`]*`)/)
        .map((part, index) => (index % 2 === 0 ? cleanPhrase(part) : part))
        .join("")
    : cleanPhrase(text);
  let result = filtered.trim();
  if (filtered !== text) result = result.replace(/^[, ]+|[, ]+$/g, "");
  if (!style || !english || !result) return result;
  const first = opening.exec(result)?.[0];
  if (style === "casual") {
    return formatCasualMessage(result);
  }
  if (first && /^[a-z]+$/.test(first)) result = result[0]!.toUpperCase() + result.slice(1);
  if ((first || result.startsWith("I ")) && / [a-z]+$/.test(result) && !result.includes("\n"))
    result += /^(?:who|what|when|where|why|how|(?:can|could|would|will|do|did) you)\b/i.test(result)
      ? "?"
      : ".";
  return result;
}

const casualInterjections = new Set([
  "yeah",
  "ya",
  "yes",
  "ok",
  "okay",
  "well",
  "so",
  "hey",
  "hi",
  "yo",
  "oh",
  "nah",
  "nope",
  "yep",
  "yup",
  "alright",
  "sure",
  "right",
  "honestly",
  "actually",
  "basically",
  "wait",
]);

function keepsCasualCapital(word: string): boolean {
  if (word === "OK") return false;
  const letters = word.replace(/[^A-Za-z]/g, "");
  if (letters.length >= 2 && letters === letters.toUpperCase()) return true;
  return /[A-Z]/.test(letters.slice(1));
}

function formatCasualSegment(text: string): string {
  // Drop comma after sentence-start interjections ("Yeah, sounds good" -> "Yeah sounds good").
  let result = text.replace(
    /(^|(?:[.!?]\s+|\n))((?:All right|[A-Za-z]+)),(?=\s+\S)/gi,
    (match, prefix: string, word: string) =>
      word.toLowerCase() === "all right" || casualInterjections.has(word.toLowerCase())
        ? `${prefix}${word}`
        : match,
  );

  // Lowercase sentence starts unless the word is an acronym, mixed-case, email, or list item.
  result = result.replace(
    /(^|(?:[.!?]\s+|\n))([A-Za-z][A-Za-z'’@.]*)/g,
    (match, prefix: string, token: string, offset: number, source: string) => {
      // Preserve list items ("- Item", "1. Item")
      const lineStart = source.lastIndexOf("\n", offset) + 1;
      const before = source.slice(lineStart, offset + prefix.length);
      if (/^(?:[-•]|\d{1,2}\.)\s+$/.test(before)) return match;
      if (token.includes("@") || token.includes(".")) return match;
      if (keepsCasualCapital(token)) return match;
      const lowered = token === "OK" ? "ok" : token[0]!.toLowerCase() + token.slice(1);
      return `${prefix}${lowered}`;
    },
  );

  // Lowercase standalone "I" / "I'm" / "I've" / "I'll" / "I'd" and "OK".
  result = result
    .replace(/(?<!\S)I(?=\s|[’'](?:m|ve|ll|d)\b|[,.!?](?:\s|$)|$)/g, "i")
    .replace(/\bOK\b/g, "ok");

  return result;
}

function formatCasualMessage(text: string): string {
  let result = text.includes("`")
    ? text
        .split(/(`[^`]*`)/)
        .map((part, index) => (index % 2 === 0 ? formatCasualSegment(part) : part))
        .join("")
    : formatCasualSegment(text);

  if (
    !result.includes("\n") &&
    !/(?:\b[A-Za-z]\.){2,}$/.test(result) &&
    (result.match(/[.!?](?:\s|$)/g)?.length ?? 0) <= 3
  ) {
    result = result.replace(/(?<=[^\s.])\.$/, "");
  }
  return result.trim();
}
