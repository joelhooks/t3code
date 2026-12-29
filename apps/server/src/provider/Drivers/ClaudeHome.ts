import type { ProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import type { ClaudeSettings } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { parseGitfileTarget } from "../../project/worktreeContainer.ts";
import { removeEmptyDirectory } from "../../vcs/removeEmptyDirectory.ts";
import { readClaudeSettingsEnv } from "./ClaudeSkills.ts";

const quotePath = Schema.encodeSync(Schema.fromJsonString(Schema.String));

export const resolveClaudeHomePath = Effect.fn("resolveClaudeHomePath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment?: NodeJS.ProcessEnv,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const homePath = config.homePath.trim();
  if (homePath.length > 0) {
    return path.resolve(expandHomePath(homePath, home));
  }
  // Inherited env vars are not shell-expanded, so a literal `~` stays literal.
  const inherited = environment?.CLAUDE_CONFIG_DIR?.trim() ?? "";
  if (inherited.length > 0) {
    return path.resolve(inherited);
  }
  return path.resolve(path.join(home, ".claude"));
});

export const makeClaudeEnvironment = Effect.fn("makeClaudeEnvironment")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  baseEnv?: NodeJS.ProcessEnv,
): Effect.fn.Return<NodeJS.ProcessEnv, never, Path.Path> {
  const resolvedBaseEnv = baseEnv ?? process.env;
  const homePath = config.homePath.trim();
  if (homePath.length === 0) return resolvedBaseEnv;
  const resolvedHomePath = yield* resolveClaudeHomePath(config);
  return {
    ...resolvedBaseEnv,
    // Changing HOME hides macOS Keychain credentials; use CLAUDE_CONFIG_DIR to keep login access.
    CLAUDE_CONFIG_DIR: resolvedHomePath,
  };
});

// A Claude Code session that launched T3 exports these. A claude spawned with them acts as part of
// that session: its session id, messaging socket and token, and effort.
const CLAUDE_HOST_SESSION_VARIABLES = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
];

/**
 * Base env for the Claude processes T3 Code runs, before `makeClaudeEnvironment`.
 * Claude Code reads its entrypoint from the process env, not its settings `env`, so T3 Code applies that override itself.
 */
export const mergeClaudeProcessEnvironment = Effect.fn("mergeClaudeProcessEnvironment")(function* (
  config: Pick<ClaudeSettings, "homePath" | "enabled">,
  instanceEnvironment: ProviderInstanceEnvironment | undefined,
  hostEnvironment: NodeJS.ProcessEnv,
) {
  const baseEnvironment: NodeJS.ProcessEnv = {
    ...hostEnvironment,
    CLAUDE_CODE_ENTRYPOINT: "t3-code",
    // Undocumented. Without it Claude Code does not declare MCP Apps support to MCP servers, and
    // servers that check for it leave out their app-only tools.
    CLAUDE_CODE_MCP_APPS_HOST: "1",
  };
  for (const name of CLAUDE_HOST_SESSION_VARIABLES) delete baseEnvironment[name];
  // The desktop runs the server as Node through Electron. Commands Claude runs inherit its env, so
  // an Electron app they start (T3 Code itself, VS Code) would run as Node and exit.
  delete baseEnvironment.ELECTRON_RUN_AS_NODE;
  const environment = yield* withVendorCliInstallPath(
    yield* mergeProviderInstanceEnvironment(instanceEnvironment, baseEnvironment),
  );
  // A turned-off Claude never runs, so its settings stay unread.
  if (!config.enabled) return environment;
  const settingsEntrypoint = (yield* readClaudeSettingsEnv(config, undefined, environment))
    .CLAUDE_CODE_ENTRYPOINT;
  return settingsEntrypoint
    ? { ...environment, CLAUDE_CODE_ENTRYPOINT: settingsEntrypoint }
    : environment;
});

// The home Claude gets while it copies a session, in that session's project folder. It holds
// projects/c with a link to the original and the copy.
export const CLAUDE_COPY_HOME_PREFIX = "t3-copy-";
const UUID = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const COPY_HOME_NAME = new RegExp(`^${CLAUDE_COPY_HOME_PREFIX}${UUID}$`);
const TRANSCRIPT_NAME = new RegExp(`^${UUID}\\.jsonl$`);
// A copy takes seconds, but another server can share this Claude home, and a computer can sleep.
const LEFT_COPY_MIN_AGE_MS = Duration.toMillis("1 day");
const decodeForkedLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ forkedFrom: Schema.Struct({ sessionId: Schema.String }) })),
);

// Returns why the folder has to stay, if it does. Transcripts must never be lost, so a file goes
// only while the project folder has the same file, or the session it was copied from.
const removeLeftCopy = Effect.fnUntraced(function* (projectDir: string, name: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = path.join(projectDir, name);
  const sessions = path.join(home, "projects", "c");
  const folders: string[] = [];
  let entries: ReadonlyArray<FileSystem.DirectoryEntry> = [];
  for (const [folder, only] of [
    [home, "projects"],
    [path.dirname(sessions), "c"],
    [sessions, undefined],
  ] as const) {
    const { mtime } = yield* fileSystem.stat(folder);
    const age = (yield* Clock.currentTimeMillis) - (Option.getOrUndefined(mtime)?.getTime() ?? NaN);
    if (!(age >= LEFT_COPY_MIN_AGE_MS)) return undefined;
    folders.unshift(folder);
    entries = yield* fileSystem.readDirectoryEntries(folder);
    if (only === undefined || entries.length === 0) break;
    if (entries.length > 1 || entries[0]!.name !== only || entries[0]!.type !== "Directory")
      return "it holds something else";
  }

  const linked: string[] = [];
  const copies: string[] = [];
  for (const entry of entries) {
    if (!TRANSCRIPT_NAME.test(entry.name)) return "it holds something else";
    const inProject = yield* Effect.all([
      fileSystem.stat(path.join(sessions, entry.name)),
      fileSystem.stat(path.join(projectDir, entry.name)),
    ]).pipe(
      Effect.map(
        ([here, there]) =>
          here.type === "File" &&
          // A hard link must not be the last name of its file.
          (entry.type === "SymbolicLink" || Option.getOrElse(here.nlink, () => 1) > 1) &&
          here.dev === there.dev &&
          Option.getOrElse(here.ino, () => 0) !== 0 &&
          Option.getOrUndefined(here.ino) === Option.getOrUndefined(there.ino),
      ),
      Effect.orElseSucceed(() => false),
    );
    if (inProject) linked.push(entry.name);
    else if (entry.type === "File") copies.push(entry.name);
    else return "its link does not lead to a session in the project folder";
  }
  for (const copy of copies) {
    const file = path.join(sessions, copy);
    if ((yield* fileSystem.stat(file)).size === 0n) continue;
    // A first line can say that the history was cut; every message names the original.
    const origin = yield* fileSystem.stream(file).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.take(2),
      Stream.map((text) => decodeForkedLine(text)),
      Stream.filter(Option.isSome),
      Stream.runHead,
    );
    const source = Option.getOrUndefined(Option.flatten(origin))?.forkedFrom.sessionId;
    if (!linked.includes(`${source}.jsonl`)) return "it may hold the only copy of a session";
  }

  // The link goes last, so an interrupted removal can still be finished. Removing a link, of
  // either kind, leaves the original alone.
  for (const file of [...copies, ...linked]) yield* fileSystem.remove(path.join(sessions, file));
  for (const folder of folders) {
    if (!(yield* removeEmptyDirectory(folder))) return "something was added to it";
  }
  yield* Effect.logInfo("Removed a session copy that a stopped server left behind", { home });
  return undefined;
});

/** Removes the copy homes that a killed server could not remove itself. */
export const removeLeftClaudeCopies = Effect.fn("removeLeftClaudeCopies")(function* (
  claudeHome: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folderNames = (directory: string) =>
    fileSystem.readDirectoryEntries(directory).pipe(
      Effect.map((entries) =>
        entries.flatMap((entry) => (entry.type === "Directory" ? [entry.name] : [])),
      ),
      Effect.orElseSucceed((): string[] => []),
    );
  const projects = path.join(claudeHome, "projects");
  yield* Effect.forEach(
    yield* folderNames(projects),
    Effect.fnUntraced(function* (project) {
      const projectDir = path.join(projects, project);
      for (const name of yield* folderNames(projectDir)) {
        if (!COPY_HOME_NAME.test(name)) continue;
        const home = path.join(projectDir, name);
        yield* removeLeftCopy(projectDir, name).pipe(
          Effect.flatMap((reason) =>
            reason === undefined
              ? Effect.void
              : Effect.logWarning("Kept a session copy that a stopped server left behind", {
                  home,
                  reason,
                }),
          ),
          Effect.catch((cause) =>
            // Another server can be faster.
            fileSystem.exists(home).pipe(
              Effect.orElseSucceed(() => true),
              Effect.flatMap((exists) =>
                exists
                  ? Effect.logWarning("Could not remove a left session copy", { home, cause })
                  : Effect.void,
              ),
            ),
          ),
        );
      }
    }),
    { concurrency: 4, discard: true },
  );
});

/** managed-mcp.json excludes other MCP config and forbids --strict-mcp-config; omit the flag when present. */
export const hasClaudeManagedMcpConfig = Effect.fn("hasClaudeManagedMcpConfig")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const managedMcpConfigPath =
    platform === "darwin"
      ? "/Library/Application Support/ClaudeCode/managed-mcp.json"
      : platform === "win32"
        ? "C:\\Program Files\\ClaudeCode\\managed-mcp.json"
        : "/etc/claude-code/managed-mcp.json";
  return yield* fileSystem.exists(managedMcpConfigPath).pipe(Effect.orElseSucceed(() => false));
});

// A worktree's .git file points at <main>/.git/worktrees/<name>, whose commondir leads back to
// <main>/.git. A bare repository has no main checkout, so its worktree keeps its own file.
// Untraced because claudeLocalSettingsDirectory already owns the span.
const mainCheckoutRoot = Effect.fnUntraced(function* (checkout: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(checkout, ".git")).pipe(
    Effect.flatMap((pointer) => {
      const gitDir = parseGitfileTarget(pointer);
      if (gitDir === undefined) return Effect.succeed(checkout);
      const worktreeGitDir = path.resolve(checkout, gitDir);
      return fileSystem.readFileString(path.join(worktreeGitDir, "commondir")).pipe(
        Effect.map((commonDir) => {
          const common = path.resolve(worktreeGitDir, commonDir.trim());
          return path.basename(common) === ".git" ? path.dirname(common) : checkout;
        }),
      );
    }),
    Effect.orElseSucceed(() => checkout),
  );
});

// Claude Code keeps .claude/settings.local.json at the repository root, or in cwd outside a
// repository, on Windows, or when the root is home. Its owner check is skipped, so callers must
// stay safe when Claude Code ignores the root file.
export const claudeLocalSettingsDirectory = Effect.fn("claudeLocalSettingsDirectory")(function* (
  cwd: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if ((yield* HostProcess.Platform) === "win32") return cwd;
  for (let directory = cwd; ; directory = path.dirname(directory)) {
    const isCheckout = yield* fileSystem
      .exists(path.join(directory, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (isCheckout) {
      const root = yield* mainCheckoutRoot(directory);
      return root === (yield* HostProcess.HomeDirectory) ? cwd : root;
    }
    if (path.dirname(directory) === directory) return cwd;
  }
});

export const makeClaudeContinuationGroupKey = Effect.fn("makeClaudeContinuationGroupKey")(
  function* (
    config: Pick<ClaudeSettings, "homePath">,
    environment?: NodeJS.ProcessEnv,
  ): Effect.fn.Return<string, never, Path.Path | FileSystem.FileSystem> {
    const fileSystem = yield* FileSystem.FileSystem;
    const resolvedHomePath = yield* resolveClaudeHomePath(config, environment);
    // Two instances that reach one Claude home through a symlink share sessions, so they can resume.
    // Only the key uses the real path: the spawn keeps the literal path, which names the Keychain login.
    const canonicalHomePath = yield* fileSystem
      .realPath(resolvedHomePath)
      .pipe(Effect.orElseSucceed(() => resolvedHomePath));
    return `claude:home:${canonicalHomePath}`;
  },
);

export const makeClaudeCapabilitiesCacheKey = Effect.fn("makeClaudeCapabilitiesCacheKey")(
  function* (
    config: Pick<ClaudeSettings, "binaryPath" | "homePath">,
    cwd?: string,
    environment?: NodeJS.ProcessEnv,
  ): Effect.fn.Return<string, never, Path.Path> {
    const resolvedHomePath = yield* resolveClaudeHomePath(config, environment);
    return `${config.binaryPath}\0${resolvedHomePath}\0${cwd ?? ""}`;
  },
);

/** Separate spawn env from login commands to preserve literal paths, including relative inherited values. */
export const claudeSignedOutMessage = (input: {
  readonly configDir: string | undefined;
  readonly cwd: string;
}): string => {
  const configuration =
    input.configDir !== undefined
      ? ` from ${quotePath(input.cwd)}, with CLAUDE_CONFIG_DIR set to ${quotePath(input.configDir)}`
      : "";
  return `Claude could not authenticate. Sign in to Claude Code in this provider's settings, or run \`claude auth login\` on this environment's machine${configuration}, then start a new thread. For API-key authentication, check this instance's configured credentials.`;
};
