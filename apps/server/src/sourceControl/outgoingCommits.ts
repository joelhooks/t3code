import type { CommitPeople } from "./publicPushRules.ts";

export interface OutgoingVisitor {
  readonly commit: (sha: string, people: CommitPeople, parents: number) => void;
  readonly message: (sha: string, text: string) => void;
  /** Every path a commit changes. */
  readonly path: (sha: string, file: string, deleted: boolean) => void;
  /** A long line comes in pieces that overlap, so what is looked for in it is whole in one. */
  readonly addedLine: (sha: string, file: string, line: number, text: string) => void;
  /** Something of the commit that was not passed on. */
  readonly unread: (sha: string, what: string) => void;
}

/** Git holds a file whole to show its lines, so one larger than this is not asked for. */
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_LINE = 256 * 1024;
const OVERLAP = 32 * 1024;
const MAX_MESSAGE = 1024 * 1024;

/** What each commit changed itself: a merge is compared with what Git would have made of it. */
const LOG = ["log", "--stdin", "--no-renames", "--diff-merges=remerge"] as const;

/**
 * The `git log` that `readOutgoing` reads, with or without the lines of files Git takes for binary.
 * One NUL byte makes a file that. The checkout's attributes, which could too, do not reach the
 * repository it runs in. A merge of three or more branches shows nothing here.
 */
export const outgoingLogArgs = (readsContent: boolean): ReadonlyArray<string> => [
  "-c",
  "core.quotePath=false",
  "-c",
  `core.bigFileThreshold=${MAX_FILE_BYTES}`,
  ...LOG,
  "--format=%x00%H%x00%P%x00%an%x00%ae%x00%cn%x00%ce%n%B%x00",
  "--patch",
  ...(readsContent ? ["--text"] : []),
  "--unified=0",
  // What a deleted file held goes nowhere.
  "--irreversible-delete",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-show-signature",
  "--no-notes",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

export const CHANGED_OBJECTS_ARGS = [
  "-c",
  "core.quotePath=false",
  ...LOG,
  "--format=",
  "--raw",
  "--no-abbrev",
] as const;

const unquoted = (path: string): string => {
  if (!path.startsWith('"')) return path;
  try {
    return JSON.parse(path) as string;
  } catch {
    // Escapes only C has. The rest of the path still reads.
    return path.slice(1, -1);
  }
};

const SUBMODULE = "160000";
const NO_FILE = "000000";

/** The files a line of `CHANGED_OBJECTS_ARGS` has Git compare, by their contents' ids. */
export function objectsOf(line: string): ReadonlyArray<readonly [object: string, file: string]> {
  const change = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) (\w)\d*\t(.*)$/.exec(line);
  if (change === null || change[5] === "D") return [];
  const file = unquoted(change[6]!);
  return [
    [change[1]!, change[3]!],
    [change[2]!, change[4]!],
  ].flatMap(([mode, object]) =>
    mode === SUBMODULE || mode === NO_FILE ? [] : [[object!, file] as const],
  );
}

/** The path in `a/<path> b/<path>`. Without renames both are the same. */
const changedPath = (names: string): string => {
  const half = names.slice(0, (names.length - 1) / 2);
  const path = unquoted(half);
  return path.startsWith("a/") ? path.slice(2) : names;
};

/** Calls `read` for each line as it arrives. `onLong` takes a long one's start and keeps some. */
export function readLines(read: (line: string) => void, onLong?: (start: string) => string) {
  let partial = "";
  return {
    write: (chunk: string) => {
      const text = partial + chunk;
      let from = 0;
      for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", from)) {
        read(text.slice(from, end));
        from = end + 1;
      }
      partial = text.slice(from);
      if (onLong !== undefined && partial.length > MAX_LINE) partial = onLong(partial);
    },
    end: () => {
      if (partial !== "") read(partial);
      partial = "";
    },
  };
}

/**
 * Reads the log as it arrives, since a first push can be a whole history. Lines in a hunk are
 * counted off, so a line of a file that looks like a header is still read as that file's.
 */
export function readOutgoing(visit: OutgoingVisitor) {
  let sha = "";
  let message: { lines: Array<string>; size: number } | null = null;
  let file: { readonly path: string; deleted: boolean; told: boolean } | null = null;
  let removed = 0;
  let added = 0;
  let line = 0;
  /** What the line being read is, when its start was already passed on or dropped. */
  let begun: "added" | "removed" | "other" | null = null;

  const tellPath = () => {
    if (file === null || file.told) return;
    file.told = true;
    visit.path(sha, file.path, file.deleted);
  };
  const tellAdded = (text: string) => visit.addedLine(sha, file?.path ?? "", line, text);
  const kindOf = (text: string) =>
    text.startsWith("+") ? "added" : text.startsWith("-") ? "removed" : "other";
  const addToMessage = (into: { lines: Array<string>; size: number }, text: string) => {
    if (into.size > MAX_MESSAGE) return;
    into.size += text.length + 1;
    if (into.size > MAX_MESSAGE) {
      into.lines = [];
      visit.unread(sha, "the message");
    } else into.lines.push(text);
  };

  const read = (text: string) => {
    if (removed > 0 || added > 0) {
      const kind = begun ?? kindOf(text);
      if (kind === "added") {
        tellAdded(begun === null ? text.slice(1) : text);
        added -= 1;
        line += 1;
      } else if (kind === "removed") removed -= 1;
      begun = null;
      return;
    }
    if (message !== null) {
      const isLast = text.endsWith("\0");
      addToMessage(message, isLast ? text.slice(0, -1) : text);
      if (!isLast) return;
      visit.message(sha, message.lines.join("\n"));
      message = null;
      return;
    }
    if (text.startsWith("\0")) {
      tellPath();
      file = null;
      const [, commit = "", parents = "", ...people] = text.split("\0");
      const [name = "", email = "", committerName = "", committerEmail = ""] = people;
      sha = commit;
      message = { lines: [], size: 0 };
      visit.commit(
        sha,
        { author: { name, email }, committer: { name: committerName, email: committerEmail } },
        parents === "" ? 0 : parents.split(" ").length,
      );
      return;
    }
    if (text.startsWith("diff --git ")) {
      tellPath();
      file = { path: changedPath(text.slice("diff --git ".length)), deleted: false, told: false };
      return;
    }
    if (text.startsWith("deleted file mode ") && file !== null) {
      file.deleted = true;
      return;
    }
    if (text.startsWith("Binary files ")) {
      visit.unread(sha, file?.path ?? "a file");
      return;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
    if (hunk !== null) {
      removed = Number(hunk[1] ?? 1);
      added = Number(hunk[3] ?? 1);
      line = Number(hunk[2]);
    }
  };

  const lines = readLines(read, (start) => {
    if (removed > 0 || added > 0) {
      const isFirst = begun === null;
      begun ??= kindOf(start);
      if (begun !== "added") return "";
      tellAdded(isFirst ? start.slice(1) : start);
      return start.slice(-OVERLAP);
    }
    if (message === null) return "";
    if (start.length <= MAX_MESSAGE) return start;
    addToMessage(message, start);
    return "";
  });
  return {
    write: lines.write,
    end: () => {
      lines.end();
      tellPath();
    },
  };
}
