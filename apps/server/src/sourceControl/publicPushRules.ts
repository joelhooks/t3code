// oxlint-disable effecttsgo/node-builtin-import -- Effect's Path cannot match a glob
import * as Schema from "effect/Schema";
import * as NodePath from "node:path";

export interface CommitAuthor {
  readonly name: string;
  readonly email: string;
}

export interface CommitPeople {
  readonly author: CommitAuthor;
  readonly committer: CommitAuthor;
}

const Filled = Schema.String.check(Schema.isPattern(/\S/));
const PushRulesFile = Schema.Struct({
  /** Who the app's own commits are by. */
  author: Schema.Struct({ name: Filled, email: Filled }),
  /**
   * Where a repository lists its paths that are public on purpose. That file is read from the
   * default branch on GitHub and never from what is being pushed, so a push cannot excuse itself.
   */
  allowPath: Schema.String.check(
    Schema.isPattern(/^(?!\.{1,2}(?:\/|$))[^/\s\\]+(?:\/(?!\.{1,2}(?:\/|$))[^/\s\\]+)*$/),
  ),
  /** The absolute path of a file of `PrivateNames`. */
  privateNames: Schema.optional(Schema.String),
});
/** A name it does not know is refused: a misspelled `privateNames` must not read as none. */
export const decodePushRulesFile = Schema.decodeEffect(Schema.fromJsonString(PushRulesFile), {
  onExcessProperty: "error",
});

/** The committer of what is committed on GitHub itself, such as by its merge button. */
const GITHUB: CommitAuthor = { name: "GitHub", email: "noreply@github.com" };

const isSame = (one: CommitAuthor, other: CommitAuthor): boolean =>
  one.name === other.name && one.email.trim() === other.email.trim();

/**
 * Who else a commit shows, or null when it is all the app's. `git commit --amend --author` leaves
 * the machine's own user as committer, whose name and email GitHub then publishes.
 */
export const otherPersonOf = (
  app: CommitAuthor,
  { author, committer }: CommitPeople,
): string | null => {
  if (!isSame(app, author)) return author.name;
  return isSame(app, committer) || isSame(GITHUB, committer)
    ? null
    : `committed by ${committer.name}`;
};

export interface PublicPushRule {
  readonly id: string;
  readonly kind: "path" | "content";
  readonly pattern: RegExp;
  readonly why: string;
  /** A secret is never waived, and never shown whole. */
  readonly secret: boolean;
}

export interface PublicPushFinding {
  readonly rule: string;
  readonly commit: string;
  /** Null for the commit's message, which no path waives. */
  readonly file: string | null;
  readonly line?: number;
  readonly excerpt: string;
  readonly why: string;
  readonly secret: boolean;
}

const path = (id: string, pattern: RegExp, why: string): PublicPushRule => ({
  id,
  kind: "path",
  pattern,
  why,
  secret: false,
});
const content = (id: string, pattern: RegExp, why: string): PublicPushRule => ({
  id,
  kind: "content",
  pattern,
  why,
  secret: false,
});
const secret = (id: string, pattern: RegExp, why: string): PublicPushRule => ({
  id,
  kind: "content",
  pattern,
  why,
  secret: true,
});

// They run on long lines of files nobody wrote by hand. One that can start at every word there has a
// bound on what it reads before it fails.
const BUILT_IN: ReadonlyArray<PublicPushRule> = [
  path("brain-path", /(^|\/)\.brain(\/|-private)/, "notes there belong in a private repository"),
  path("agent-state", /(^|\/)\.(pi|agent)\//, "agent state is private to its machine"),
  content(
    "home-path",
    /\/Users\/[A-Za-z0-9._-]+\//,
    "a home path shows a private machine's layout",
  ),
  content(
    "tailnet-domain",
    /\b[a-z0-9-]{1,63}\.ts\.net\b/i,
    "a MagicDNS name shows the private network",
  ),
  content(
    "tailnet-ip",
    /\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/,
    "an address Tailscale assigns shows the private network",
  ),
  secret("private-key", /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/, "a private key"),
  secret(
    "github-token",
    /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/,
    "a GitHub token",
  ),
  secret("sk-key", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/, "an OpenAI or Anthropic API key"),
  secret("slack-token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/, "a Slack token"),
  secret("aws-key", /\bAKIA[0-9A-Z]{16}\b/, "an AWS access key id"),
  secret("npm-token", /\bnpm_[A-Za-z0-9]{36}\b/, "an npm token"),
  secret(
    "jwt",
    /\beyJ[A-Za-z0-9_-]{8,8192}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
    "a JSON Web Token",
  ),
];

/** The names of private machines. */
const PrivateNames = Schema.Struct({
  privateHostnames: Schema.optional(Schema.Array(Schema.String)),
  /** Names that are also common words, matched only where they are used as a host. */
  hostContextOnly: Schema.optional(Schema.Array(Schema.String)),
});
export const decodePrivateNames = Schema.decodeUnknownEffect(Schema.fromJsonString(PrivateNames));

const escaped = (names: ReadonlyArray<string>) =>
  names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");

export function publicPushRules(
  config: typeof PrivateNames.Type = {},
): ReadonlyArray<PublicPushRule> {
  const clean = (names: ReadonlyArray<string> = []) =>
    names.map((name) => name.trim().toLowerCase()).filter((name) => name !== "");
  const names = clean(config.privateHostnames);
  if (names.length === 0) return BUILT_IN;
  const onlyAsHost = new Set(clean(config.hostContextOnly));
  const words = names.filter((name) => !onlyAsHost.has(name));
  const hosts = escaped(names.filter((name) => onlyAsHost.has(name)));
  const patterns = [
    ...(words.length === 0 ? [] : [`\\b(?:${escaped(words)})\\b`]),
    ...(hosts === ""
      ? []
      : [
          `(?:\\/\\/|@|\\b(?:ssh|scp|rsync|mosh)\\s+(?:-\\S+\\s+(?:[^-\\s]\\S*\\s+)?)*(?:[\\w.-]+@)?)(?:${hosts})\\b`,
          `\\b(?:${hosts})(?::\\d{2,5}\\b|\\.(?:local|lan|home|internal|ts\\.net|tail[a-z0-9]+)\\b)`,
        ]),
  ];
  return [
    ...BUILT_IN,
    content("tailnet-hostname", new RegExp(patterns.join("|"), "i"), "a private machine's name"),
  ];
}

const excerpt = (rule: PublicPushRule, text: string): string => {
  const match = rule.pattern.exec(text)?.[0] ?? "";
  if (rule.secret) return `${match.slice(0, 4)}… (${match.length} characters)`;
  return match.length > 120 ? `${match.slice(0, 117)}...` : match;
};

const found = (
  rules: ReadonlyArray<PublicPushRule>,
  text: string,
  at: Pick<PublicPushFinding, "commit" | "file" | "line">,
): ReadonlyArray<PublicPushFinding> => {
  // NUL bytes sit between the letters of UTF-16, and between the words of a binary file.
  const readings = text.includes("\0")
    ? [text.replaceAll("\0", ""), text.replaceAll("\0", " ")]
    : [text];
  return rules.flatMap((rule) => {
    const reading = readings.find((one) => rule.pattern.test(one));
    if (reading === undefined) return [];
    return [
      {
        ...at,
        rule: rule.id,
        excerpt: excerpt(rule, reading),
        why: rule.why,
        secret: rule.secret,
      },
    ];
  });
};

/** What the rules find in a commit's message, the paths it adds or changes, and the lines it adds. */
export const checkPublicPush = (rules: ReadonlyArray<PublicPushRule>) => {
  const inContent = rules.filter((rule) => rule.kind === "content");
  return {
    message: (commit: string, text: string) => found(inContent, text, { commit, file: null }),
    path: (commit: string, file: string) => found(rules, file, { commit, file }),
    addedLine: (commit: string, file: string, line: number, text: string) =>
      found(inContent, text, { commit, file, line }),
  };
};

export const decodeAllowedPaths = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ allowPublicPaths: Schema.optional(Schema.Array(Schema.String)) }),
  ),
);

export const isWaivable = (finding: PublicPushFinding): boolean =>
  !finding.secret && finding.file !== null;

export const isWaived = (finding: PublicPushFinding, allowed: ReadonlyArray<string>): boolean =>
  isWaivable(finding) &&
  allowed.some(
    (glob) => glob.trim() !== "" && NodePath.posix.matchesGlob(finding.file!, glob.trim()),
  );

const describe = (finding: PublicPushFinding): string =>
  `${finding.commit.slice(0, 12)} ${finding.file ?? "(commit message)"}${finding.line === undefined ? "" : `:${finding.line}`} [${finding.rule}] ${finding.why}: ${finding.excerpt}`;

export const authorNext = (app: CommitAuthor): string =>
  `Make the app both author and committer of your own commits that are not on GitHub yet: git -c user.name='${app.name}' -c user.email='${app.email}' commit --amend --reset-author --no-edit does it for the last one. Then call again. Leave anyone else's commits as they are, and say so if one of those is in the way.`;

export function describeFindings(
  findings: ReadonlyArray<PublicPushFinding>,
  allowPath: string,
): string {
  const shown = findings.slice(0, 10).map(describe);
  const more = findings.length - shown.length;
  return [
    shown.join("; "),
    more > 0 ? ` and ${more} more` : "",
    ". Take them out of your commits that are not on GitHub yet, then call again.",
    findings.some((finding) => finding.secret)
      ? " If a secret is real, say so: it must be replaced."
      : "",
    findings.some(isWaivable)
      ? ` A path that is public on purpose is listed in ${allowPath} on the default branch first.`
      : "",
  ].join("");
}
