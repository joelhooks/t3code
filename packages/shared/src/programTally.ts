import * as Predicate from "effect/Predicate";

/** Where a `tool_execute` result carries its tally. Harnesses hand `_meta` to T3, never to the model. */
export const PROGRAM_TALLY_META_KEY = "t3/programTally";

/** What a program can change, in the order a timeline row names it: the first is named, the rest counted. */
export const PROGRAM_CHANGES = [
  "unarchive",
  "unsettle",
  "rename",
  "group",
  "ungroup",
  "linkIssue",
  "unlinkIssue",
  "linkPullRequest",
  "pin",
  "unpin",
  "snooze",
  "unsnooze",
  "markUnread",
] as const;
export type ProgramChange = (typeof PROGRAM_CHANGES)[number];

/** How many things a program's successful calls changed, and how many threads they read. */
export type ProgramTally = { readonly [Key in ProgramChange | "read"]?: number };

/** Reads a tally from a stored result, or from the compact form of one that clients receive. */
export function readProgramTally(output: unknown): ProgramTally | undefined {
  if (!Predicate.isObject(output) || Array.isArray(output)) return undefined;
  const tally = Predicate.isObject(output._meta)
    ? output._meta[PROGRAM_TALLY_META_KEY]
    : output.programTally;
  if (!Predicate.isObject(tally)) return undefined;
  const entries = [...PROGRAM_CHANGES, "read" as const].flatMap((key) => {
    const count = tally[key];
    return typeof count === "number" && Number.isSafeInteger(count) && count > 0
      ? [[key, count] as const]
      : [];
  });
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

/** A stored result as an agent may read it: the tally is for the timeline row. */
export function withoutProgramTally(output: unknown): unknown {
  if (!Predicate.isObject(output) || !Predicate.isObject(output._meta)) return output;
  const { [PROGRAM_TALLY_META_KEY]: tally, ...meta } = output._meta;
  if (tally === undefined) return output;
  const { _meta, ...rest } = output;
  return Object.keys(meta).length === 0 ? rest : { ...rest, _meta: meta };
}
