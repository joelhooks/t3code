#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- a small synchronous git script
// Flags every change to the native piece that signs root commands until somebody other than its
// writer has read it. A build never waits: `--use-read-version` puts the last read version in place.
// `--read-by "<name>" --written-by "<name>"` records HEAD's version as read.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const FOLDER = "apps/mobile/modules/t3-touch-sudo";
/** What the setup page shows the user to compare. A bad one could show somebody else's fingerprint. */
const SETUP_FILES = [
  "apps/mobile/src/features/settings/SettingsRootCommandsRouteScreen.tsx",
  "apps/mobile/src/native/touchSudo.ios.ts",
  // `groupedHex`, `rootSetupState` and `rootSetupLines`.
  "packages/client-runtime/src/rootRequest.ts",
];
const RECORD = "scripts/touch-sudo/read-version.json";

interface ReadVersion {
  /** Git's name for the folder's exact contents; `commit` holds it. */
  readonly tree: string;
  readonly commit: string;
  readonly readBy: string;
  readonly writtenBy: string;
}

export const review = (root: string, args: ReadonlyArray<string>) => {
  const git = (...command: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", command, { cwd: root, encoding: "utf8" }).trim();
  const { values } = NodeUtil.parseArgs({
    args: [...args],
    options: {
      "use-read-version": { type: "boolean" },
      "read-by": { type: "string" },
      "written-by": { type: "string" },
    },
  });
  const recordPath = NodePath.join(root, RECORD);
  const read: ReadVersion | null = NodeFS.existsSync(recordPath)
    ? JSON.parse(NodeFS.readFileSync(recordPath, "utf8"))
    : null;
  const uncommitted = git("status", "--porcelain", "--ignored", "--", FOLDER);
  const setupChanged = (
    read === null
      ? SETUP_FILES
      : git("diff", "--name-only", read.commit, "--", ...SETUP_FILES).split("\n")
  ).filter(Boolean);
  // These stay as they are in a build: other code depends on them.
  const setupWarning =
    setupChanged.length === 0
      ? []
      : [
          "UNREAD, and every build has it: what the setup page shows to compare.",
          ...setupChanged.map((file) => `  ${file}`),
        ];
  const last =
    read === null
      ? "No version has been read yet."
      : `The last version read is ${read.commit.slice(0, 12)}, by ${read.readBy}.`;

  if (values["read-by"] !== undefined || values["written-by"] !== undefined) {
    const readBy = values["read-by"]?.trim();
    const writtenBy = values["written-by"]?.trim();
    if (!readBy || !writtenBy) return { ok: false, say: "Name both: --read-by and --written-by." };
    if (readBy.toLowerCase() === writtenBy.toLowerCase())
      return { ok: false, say: "Somebody who didn't write it has to read it." };
    if (uncommitted || git("status", "--porcelain", "--", ...SETUP_FILES))
      return { ok: false, say: `Commit the changes in ${FOLDER} and the setup files first.` };
    const commit = git("rev-parse", "HEAD");
    const version: ReadVersion = {
      tree: git("rev-parse", `HEAD:${FOLDER}`),
      commit,
      readBy,
      writtenBy,
    };
    NodeFS.writeFileSync(recordPath, `${JSON.stringify(version, null, 2)}\n`);
    return { ok: true, say: `Recorded ${commit.slice(0, 12)} as read by ${readBy}.` };
  }

  if (values["use-read-version"] === true) {
    if (uncommitted)
      return { ok: false, say: `${FOLDER} has uncommitted changes. Commit or move them first.` };
    if (read === null) {
      NodeFS.rmSync(NodePath.join(root, FOLDER), { recursive: true, force: true });
      return {
        ok: true,
        say: [`${last} This build goes without the folder.`, ...setupWarning].join("\n"),
      };
    }
    // Files the read version doesn't have must go too.
    git("restore", `--source=${read.commit}`, "--worktree", "--no-overlay", "--", FOLDER);
    return { ok: true, say: [`${last} This build uses it.`, ...setupWarning].join("\n") };
  }

  if (read !== null && !uncommitted && git("rev-parse", `HEAD:${FOLDER}`) === read.tree)
    return setupChanged.length === 0
      ? { ok: true, say: `Nothing changed since it was read. ${last}` }
      : { ok: false, say: [last, ...setupWarning].join("\n") };
  const changed =
    read === null ? [] : git("diff", "--name-only", read.commit, "--", FOLDER).split("\n");
  return {
    ok: false,
    say: [
      `UNREAD: ${FOLDER} signs root commands, and this version has not been read. ${last}`,
      ...changed.filter(Boolean).map((file) => `  ${file}`),
      "Builds don't wait: they take the last read version (--use-read-version).",
      ...setupWarning,
    ].join("\n"),
  };
};

if (import.meta.main) {
  const root = NodeURL.fileURLToPath(new URL("../..", import.meta.url));
  const { ok, say } = review(root, process.argv.slice(2));
  process.stdout.write(`${say}\n`);
  process.exitCode = ok ? 0 : 1;
}
