import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { NAMED_SECRETS } from "@t3tools/provider-core/server/failure";
import { SECRET_SHAPES } from "@t3tools/shared/telemetryScrub";

import { publicPushRules, SPELLED_OUT } from "../sourceControl/publicPushRules.ts";

const SECRET_REMOVED = "[secret removed; ask for it again if you need it]";

const everywhere = (pattern: RegExp) =>
  new RegExp(pattern.source, Array.from(new Set(`${pattern.flags}gm`)).join(""));

// A block without its last line was cut, so what is left of it goes too.
const PRIVATE_KEY =
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----[^]*?(?:-----END (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/gu;
const PRIVATE_KEY_END = /-----END (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/gu;
const KEY_TEXT = /[A-Za-z0-9+/=\s]/u;

/** Takes out a key that lost its first line, reading back from its last one. */
function removeKeyTails(text: string): string {
  let clean = "";
  let at = 0;
  for (const end of text.matchAll(PRIVATE_KEY_END)) {
    let start = end.index;
    while (start > at && KEY_TEXT.test(text[start - 1]!)) start--;
    clean += `${text.slice(at, start)}${SECRET_REMOVED}`;
    at = end.index + end[0].length;
  }
  return clean + text.slice(at);
}

const SHAPES = [
  ...publicPushRules()
    .filter(({ secret, id }) => secret && id !== "private-key")
    .map(({ pattern }) => everywhere(pattern)),
  ...SECRET_SHAPES,
  // A digit tells a value from prose such as "a bearer token".
  /\b(?:Bearer|Authorization:\s*Basic)\s+(?=\S*\d)[^\s,;"'`]{8,}/giu,
  // The scheme's length is bounded, or a long run of letters and dots would be read once per word.
  /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@]*:[^\s/@]+@[^\s"'`<>)]+/giu,
];

/** Cuts out every match of any shape, also of keys that start right behind an escape such as `\n`. */
function removeShapes(text: string): string {
  // As long as the text, so a match in it is at the same place in the text.
  const apart = text.replaceAll(SPELLED_OUT, (spelled) => " ".repeat(spelled.length));
  const spans = (apart === text ? [text] : [text, apart])
    .flatMap((reading) =>
      SHAPES.flatMap((shape) =>
        Array.from(reading.matchAll(shape), (match) => ({
          start: match.index,
          end: match.index + match[0].length,
        })),
      ),
    )
    .toSorted((a, b) => a.start - b.start);
  let clean = "";
  let at = 0;
  for (const { start, end } of spans) {
    if (start >= at) clean += `${text.slice(at, start)}${SECRET_REMOVED}`;
    at = Math.max(at, end);
  }
  return clean + text.slice(at);
}

/** `password: string` in quoted code names a type, not a value. */
const NOT_A_VALUE = /^["']?(?:string|number|boolean|unknown|any|null|undefined|true|false)["']?$/iu;

/**
 * Takes known kinds of secrets out of text on its way to another provider; the stored chat keeps
 * them. It goes by shapes and names, so a bare password in a sentence passes.
 */
export function removeSecrets(text: string): string {
  return (
    removeShapes(removeKeyTails(text.replaceAll(PRIVATE_KEY, SECRET_REMOVED)))
      // What was already removed must not read as the value of a name before it.
      .split(SECRET_REMOVED)
      .map((part) =>
        NAMED_SECRETS.reduce(
          (rest, pattern) =>
            rest.replaceAll(pattern, (match: string, name: string, quote: unknown) =>
              NOT_A_VALUE.test(match.slice(name.length))
                ? match
                : `${name}${SECRET_REMOVED}${typeof quote === "string" ? quote : ""}`,
            ),
          part,
        ),
      )
      .join(SECRET_REMOVED)
  );
}

/** A long command was cut before it got here, and half a key at the cut has no shape to go by. */
export function removeCommandSecrets(
  item: Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
): typeof item {
  return {
    ...item,
    input: removeSecrets(item.input.replace(/\S+\s*\n\[truncated\]$/u, "\n[truncated]")),
    ...(item.output === undefined
      ? {}
      : { output: removeSecrets(item.output.replace(/^\[truncated\]\n\s*\S+/u, "[truncated]\n")) }),
  };
}
