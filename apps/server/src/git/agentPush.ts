import {
  type GitCommandError,
  GitManagerError,
  type GitManagerFailureReason,
  type GitManagerServiceError,
} from "@t3tools/contracts/git";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import { repositoryPathFromRemoteUrl } from "@t3tools/source-control-core/server/SourceControlProvider";
import {
  AGENT_REFUSAL_NEXT,
  GitHubAgentCall,
} from "@t3tools/source-control-github/server/GitHubAgentCall";
import { gitHubApiHostForRemote } from "@t3tools/source-control-github/server/gitHubRepositoryResolution";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";

import type * as AgentGitHubPush from "../sourceControl/AgentGitHubPush.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import type * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { GitPushHooksUnapprovedError } from "./GitManager.ts";

/** A branch ready to go to GitHub as its app: its hooks ran, and nothing was sent. */
export interface PreparedAgentPush extends AgentGitHubPush.AgentPush {
  readonly cwd: string;
  readonly localBranch: string;
  readonly hasUpstream: boolean;
  readonly remote: GitVcsDriver.GitPushTarget;
  /**
   * Where the checkout last saw GitHub's branch, when that already holds the commit: then nothing
   * was checked or run, and there is nothing to push if GitHub still says so. Null otherwise.
   */
  readonly published: string | null;
}

interface CheckedOutBranch {
  readonly branch: string;
  readonly upstreamRef: string | null;
  readonly hasUpstream: boolean;
  readonly aheadCount: number;
}

const GITHUB = SourceControlProviderKind.make("github");
const UNKNOWN = SourceControlProviderKind.make("unknown");

/**
 * What the server does in a checkout around an agent's push to GitHub, none of it with the app's
 * token. The push itself is `AgentGitHubPush`, which runs nothing of the checkout's.
 */
export const makeAgentPush = (server: {
  readonly git: GitVcsDriver.GitVcsDriver["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly providers: SourceControlProviderRegistry.SourceControlProviderRegistry["Service"];
  readonly provider: (
    cwd: string,
  ) => Effect.Effect<
    SourceControlProvider.SourceControlProvider["Service"],
    GitManagerServiceError
  >;
  readonly needsPush: (
    cwd: string,
    status: CheckedOutBranch,
  ) => Effect.Effect<boolean, GitCommandError>;
}) => {
  const { git, fileSystem, path } = server;
  const refuse = (cwd: string, detail: string, reason: GitManagerFailureReason = "push-failed") =>
    new GitManagerError({
      operation: "createPullRequest",
      cwd,
      reason,
      detail: `Nothing was pushed and no pull request was opened. ${detail}`,
    });

  /** The addresses a push to `remoteName` would reach, as Git itself would rewrite them. */
  const addressesOf = Effect.fn("AgentPush.addressesOf")(function* (
    cwd: string,
    remoteName: string | undefined,
  ) {
    if (remoteName === undefined) return [];
    const listed = yield* git.execute({
      operation: "AgentPush.addressesOf",
      cwd,
      args: ["remote", "get-url", "--push", "--all", "--", remoteName],
      allowNonZeroExit: true,
    });
    if (listed.exitCode !== 0) return [];
    return yield* Effect.forEach(
      listed.stdout.split("\n").filter((url) => url !== ""),
      Effect.fnUntraced(function* (url) {
        const provider = sourceControlDefinitions.recognizeRemote(url);
        if (provider === null || provider.kind !== "unknown") {
          return { url, kind: provider?.kind ?? UNKNOWN };
        }
        const handle = yield* server.providers
          .resolveHandle({ cwd, context: { provider, remoteName, remoteUrl: url } })
          .pipe(Effect.orElseSucceed(() => null));
        return { url, kind: handle?.context?.provider.kind ?? UNKNOWN };
      }),
    );
  });

  /**
   * Whether the checkout's forge or an address its push reaches is GitHub. Fails when that cannot
   * be told: an SSH alias or a host nobody named can still be GitHub, on the user's own login.
   */
  const reachesGitHub = Effect.fn("AgentPush.reachesGitHub")(function* (
    cwd: string,
    branch: string,
    remoteName: string | undefined,
  ) {
    const addresses = yield* addressesOf(cwd, remoteName);
    const kinds = [(yield* server.provider(cwd)).kind, ...addresses.map(({ kind }) => kind)];
    if (kinds.includes(GITHUB)) return true;
    if (addresses.length > 0 && !kinds.includes(UNKNOWN)) return false;
    return yield* refuse(
      cwd,
      `T3 Code cannot tell which host a push of ${branch} would reach, and pushes for an agent only where it knows. ${AGENT_REFUSAL_NEXT}`,
    );
  });

  /** Refuses, for an agent acting as the GitHub app, a push with the user's own login to GitHub. */
  const requireOtherForge = Effect.fn("AgentPush.requireOtherForge")(function* (
    cwd: string,
    branch: string,
    remoteName: string | undefined,
  ) {
    if ((yield* GitHubAgentCall) === null) return;
    if (!(yield* reachesGitHub(cwd, branch, remoteName))) return;
    return yield* refuse(
      cwd,
      `This push of ${branch} would reach GitHub, where an agent's changes may go out only as T3 Code's GitHub app. ${AGENT_REFUSAL_NEXT}`,
    );
  });

  /** Refuses a checkout whose commits cannot be sent whole without the user's own login. */
  const requireWholeCheckout = Effect.fn("AgentPush.requireWholeCheckout")(function* (
    cwd: string,
    commit: string,
  ) {
    const ask = (args: ReadonlyArray<string>) =>
      git.execute({
        operation: "AgentPush.requireWholeCheckout",
        cwd,
        args,
        // `git replace` would show another commit here than the one that is pushed.
        env: { GIT_NO_REPLACE_OBJECTS: "1" },
        allowNonZeroExit: true,
      });
    const [shallow, partial, largeFiles] = yield* Effect.all(
      [
        ask(["rev-parse", "--is-shallow-repository"]),
        ask([
          "config",
          "--get-regexp",
          "^(extensions\\.partialclone|remote\\..*\\.(promisor|partialclonefilter))$",
        ]),
        ask(["grep", "-l", "-F", "-e", "filter=lfs", commit, "--", ":(glob)**/.gitattributes"]),
      ],
      { concurrency: 3 },
    );
    if (shallow.stdout.trim() !== "false") {
      return yield* refuse(
        cwd,
        "This checkout is a shallow clone, which T3 Code cannot push from as its GitHub app. Run git fetch --unshallow, then call again.",
      );
    }
    // Both answer 1 for nothing found, and anything else is not an answer.
    if (partial.exitCode !== 1) {
      return yield* refuse(
        cwd,
        `This checkout is a partial clone, which T3 Code cannot push from as its GitHub app. Work from a full clone, or say that Joel must push this branch himself.`,
      );
    }
    if (largeFiles.exitCode !== 1) {
      return yield* refuse(
        cwd,
        `This repository keeps files in Git LFS, which T3 Code cannot send as its GitHub app. Say that Joel must push this branch himself.`,
      );
    }
  });

  /**
   * Runs the checkout's pre-push hooks as `git push` would, before any token exists. As for a push,
   * the driver refuses hooks nobody approved.
   */
  const runHooks = Effect.fn("AgentPush.runHooks")(function* (
    cwd: string,
    input: { readonly remoteName: string; readonly url: string; readonly line: string },
  ) {
    if ((yield* git.pushHooks(cwd)) === null) return;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agent-hooks-" });
    const stdin = path.join(directory, "refs");
    yield* fileSystem.writeFileString(stdin, input.line);
    yield* git.execute({
      operation: "AgentPush.runHooks",
      cwd,
      args: [
        "hook",
        "run",
        "--ignore-missing",
        `--to-stdin=${stdin}`,
        "pre-push",
        "--",
        input.remoteName,
        input.url,
      ],
      timeoutMs: null,
      pushes: true,
    });
  }, Effect.scoped);

  /**
   * Checks and runs hooks for a push of the checked-out branch. Null when there is nothing to push,
   * or when it goes to a forge other than GitHub.
   */
  const prepare = Effect.fn("AgentPush.prepare")(function* (input: {
    readonly cwd: string;
    readonly status: CheckedOutBranch;
    readonly baseBranch: string | undefined;
    /** What GitHub was just seen to have; undefined to go by what was last fetched. */
    readonly onGitHub: string | null | undefined;
    readonly hooksUnapproved: (cause: GitCommandError) => GitPushHooksUnapprovedError | undefined;
  }) {
    const { cwd, status } = input;
    const { branch } = status;
    const needsPush = input.onGitHub !== undefined || (yield* server.needsPush(cwd, status));
    const remote = yield* git.resolvePushTarget(cwd, status);
    const isGitHub = reachesGitHub(cwd, branch, remote?.remoteName);
    // With nothing to push, a host nobody can name is no matter.
    if (!(yield* needsPush ? isGitHub : isGitHub.pipe(Effect.orElseSucceed(() => false)))) {
      return null;
    }
    const provider = yield* server.provider(cwd);
    const addresses = yield* addressesOf(cwd, remote?.remoteName);
    const target =
      provider.kind === GITHUB && provider.changeRequestTarget !== undefined
        ? yield* provider.changeRequestTarget({ cwd })
        : null;
    if (remote === null || target === null) {
      if (!needsPush) return null;
      return yield* refuse(
        cwd,
        `${branch} has no GitHub repository to go to that is also where its pull request would be. ${AGENT_REFUSAL_NEXT}`,
      );
    }
    if (!needsPush && status.upstreamRef !== `${remote.remoteName}/${remote.branchName}`)
      return null;
    const elsewhere = addresses.find(
      ({ url }) =>
        gitHubApiHostForRemote(url) !== target.host ||
        repositoryPathFromRemoteUrl(url)?.toLowerCase() !== target.repository.toLowerCase(),
    );
    if (addresses.length === 0 || elsewhere !== undefined) {
      if (!needsPush) return null;
      // Such as one nobody can push to, set to keep a checkout's `git push` from GitHub.
      if (elsewhere !== undefined && gitHubApiHostForRemote(elsewhere.url) === null) {
        return yield* refuse(
          cwd,
          `The remote ${remote.remoteName} has a push address that is not on GitHub, which may be to keep pushes from here away from it. Do not change this checkout's remotes or push settings. ${AGENT_REFUSAL_NEXT}`,
        );
      }
      return yield* refuse(
        cwd,
        `A push of ${branch} goes to the remote ${remote.remoteName}, which is not ${target.repository}, where the pull request would be. T3 Code's GitHub app does not push to a fork or a second repository. If this checkout already has a remote for ${target.repository}, set branch.${branch}.pushRemote to it and call again. Otherwise add none, and say that Joel must push this branch himself.`,
      );
    }
    if (target.host !== "github.com") {
      return yield* refuse(
        cwd,
        `T3 Code pushes as its GitHub app only to github.com, not to ${target.host}. ${AGENT_REFUSAL_NEXT}`,
      );
    }
    const base = input.baseBranch ?? (yield* git.readBranchBase(cwd, branch));
    if (base === remote.branchName) {
      return yield* refuse(
        cwd,
        `${base} is the base branch. Commit to a branch of your own, then call again.`,
        "head-is-base",
      );
    }
    const readCommit = git
      .resolveCommit({ cwd, revision: `refs/heads/${branch}` })
      .pipe(Effect.map(({ commitSha }) => commitSha));
    const commit = yield* readCommit;
    const lastFetched = git
      .resolveCommit({ cwd, revision: `refs/remotes/${remote.remoteName}/${remote.branchName}` })
      .pipe(
        Effect.map(({ commitSha }) => commitSha),
        Effect.orElseSucceed(() => null),
      );
    const prepared = {
      ...target,
      cwd,
      commit,
      branch: remote.branchName,
      localBranch: branch,
      hasUpstream: status.hasUpstream,
      remote,
    };
    if (!needsPush) return { ...prepared, objects: "", published: yield* lastFetched };
    yield* requireWholeCheckout(cwd, commit);

    // Not asked of GitHub now: that takes a login, and no hook runs while one is held.
    const known = input.onGitHub === undefined ? yield* lastFetched : input.onGitHub;
    yield* runHooks(cwd, {
      remoteName: remote.remoteName,
      url: addresses[0]!.url,
      line: `refs/heads/${branch} ${commit} refs/heads/${remote.branchName} ${known ?? "0".repeat(commit.length)}\n`,
    }).pipe(
      Effect.mapError((cause) =>
        cause._tag === "GitCommandError"
          ? (input.hooksUnapproved(cause) ??
            new GitManagerError({
              operation: "createPullRequest",
              cwd,
              reason: "push-failed",
              detail: `The repository's pre-push hook did not pass${cause.exitCode === undefined ? "" : ` (exit ${cause.exitCode})`}. Nothing was pushed and no pull request was opened. Run what it checks yourself, fix what it finds, then call again.`,
              cause,
            }))
          : refuse(
              cwd,
              `T3 Code could not start the repository's push hooks. ${AGENT_REFUSAL_NEXT}`,
            ),
      ),
    );
    if ((yield* readCommit) !== commit) {
      return yield* refuse(
        cwd,
        `${branch} moved while its pre-push hook ran, so what the hook checked is no longer what would be pushed. Look at the new commits, then call again.`,
        "head-moved",
      );
    }
    const objects = yield* git
      .execute({
        operation: "AgentPush.objects",
        cwd,
        args: ["rev-parse", "--git-path", "objects"],
      })
      .pipe(
        Effect.flatMap(({ stdout }) =>
          fileSystem.realPath(path.resolve(cwd, stdout.replace(/\r?\n$/, ""))),
        ),
        Effect.catchTags({
          PlatformError: () =>
            Effect.fail(
              refuse(cwd, `T3 Code could not find this checkout's commits. ${AGENT_REFUSAL_NEXT}`),
            ),
        }),
      );
    return { ...prepared, objects, published: null } satisfies PreparedAgentPush;
  });

  return { reachesGitHub, requireOtherForge, prepare };
};
