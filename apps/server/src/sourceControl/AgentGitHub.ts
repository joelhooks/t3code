import type { PullRequestAction } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  AGENT_REFUSAL_NEXT,
  GitHubAgentCall,
  type GitHubAgentCredential,
} from "@t3tools/source-control-github/server/GitHubAgentCall";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as AgentGitHubCredentials from "./AgentGitHubCredentials.ts";
import * as AgentGitHubPush from "./AgentGitHubPush.ts";
import * as BuiltInDrivers from "./builtInDrivers.ts";

type Permissions = AgentGitHubCredentials.GitHubAppPermissions;

const PULL_REQUEST = { metadata: "read", pull_requests: "write" } as const;
// A pull request's summary rolls up its checks and commit statuses.
const SUMMARY = { checks: "read", statuses: "read" } as const;
const ISSUE = { metadata: "read", issues: "write" } as const;
// Merging moves the base branch. GitHub's GraphQL also asks for it to resolve a thread, or to make
// a pull request ready or a draft, and takes it in place of writing the pull request itself.
const CONTENTS = { contents: "write" } as const;
const CONTENTS_ONLY = { metadata: "read", pull_requests: "read", ...CONTENTS } as const;

// A pull request that is not named may be one this thread just opened, and only its summary says
// which branch it is from.
const naming = (input: { readonly number?: number | undefined }) =>
  input.number === undefined ? SUMMARY : {};

/** The least each call needs, for the reads around its write as well as the write. */
export const NEEDS = {
  // On a private repository GitHub reads both branches with the token that opens the pull request.
  // The summary is read only to see whether a pull request that was already open is a draft.
  pull_request_create: (input: { readonly draft?: boolean | undefined }): Permissions => ({
    ...PULL_REQUEST,
    contents: "read",
    ...(input.draft === true ? SUMMARY : {}),
  }),
  // Pushing its branch first is a call to the helper of its own, so neither token can do both.
  push: (): Permissions => ({ metadata: "read", ...CONTENTS }),
  pull_request_update: ({
    number,
    ready,
    ...edits
  }: {
    readonly number?: number | undefined;
    readonly ready?: boolean | undefined;
    readonly title?: unknown;
    readonly body?: unknown;
    readonly state?: unknown;
    readonly addLabels?: unknown;
    readonly removeLabels?: unknown;
    readonly requestReviewers?: unknown;
  }): Permissions => ({
    ...(ready === undefined
      ? PULL_REQUEST
      : [
            edits.title,
            edits.body,
            edits.state,
            edits.addLabels,
            edits.removeLabels,
            edits.requestReviewers,
          ].every((edit) => edit === undefined)
        ? CONTENTS_ONLY
        : { ...PULL_REQUEST, ...CONTENTS }),
    ...naming({ number }),
  }),
  pull_request_respond: (input: {
    readonly number?: number | undefined;
    readonly body?: string | undefined;
    readonly resolved?: boolean | undefined;
  }): Permissions => ({
    ...(input.resolved === undefined
      ? PULL_REQUEST
      : input.body === undefined
        ? CONTENTS_ONLY
        : { ...PULL_REQUEST, ...CONTENTS }),
    ...naming(input),
  }),
  // Pinned to a head, it is checked against the full detail while the quota of either GitHub API is
  // low. GitHub refuses that whole read without `contents`. It also lists workflow runs, but goes on
  // without them, so `actions` is not asked for.
  pull_request_review: (input: {
    readonly number?: number | undefined;
    readonly expectedHeadSha?: string | undefined;
  }): Permissions => ({
    ...PULL_REQUEST,
    ...naming(input),
    ...(input.expectedHeadSha === undefined ? {} : { ...SUMMARY, contents: "read" }),
  }),
  // The merge itself answers with the summary, so one that may not be read fails a merge that landed.
  pull_request_merge: (input: {
    readonly auto?: boolean | undefined;
    readonly stack?: boolean | undefined;
  }): Permissions => ({
    ...(input.auto === true || input.stack === true
      ? { ...PULL_REQUEST, ...CONTENTS }
      : CONTENTS_ONLY),
    ...SUMMARY,
  }),
  // The only call that may write `actions`. The checks to re-run come from the full detail.
  ci_rerun: (): Permissions => ({
    metadata: "read",
    actions: "write",
    pull_requests: "read",
    contents: "read",
    ...SUMMARY,
  }),
  issue: (): Permissions => ISSUE,
  pull_request_comment: (): Permissions => PULL_REQUEST,
  /** Null for an action the app may never take, whoever asks. */
  pull_request_action: (action: PullRequestAction): Permissions | null => {
    switch (action) {
      case "close":
      case "reopen":
        return PULL_REQUEST;
      case "merge":
        return { ...CONTENTS_ONLY, ...SUMMARY };
      // Whether the branch may be updated is only in the full detail.
      case "update-branch":
        return { ...PULL_REQUEST, ...SUMMARY, ...CONTENTS };
      case "ready":
      case "draft":
        return CONTENTS_ONLY;
      case "enable-auto-merge":
      case "disable-auto-merge":
      case "delete-branch":
      case "revert":
        return { ...PULL_REQUEST, ...CONTENTS };
      case "approve-workflows":
        // It takes `actions: write`, which only `ci_rerun` may have.
        return null;
    }
  },
};

/** Where an agent's work goes, by the forge or tracker that serves it. */
export interface AgentWorkTarget {
  readonly kind: string;
  readonly host: string;
  /** `owner/name` on GitHub. */
  readonly repository: string;
}

export interface AgentWork<F> {
  /** Null when it could not be worked out: the work then runs, and no GitHub write leaves it. */
  readonly target: AgentWorkTarget | null;
  readonly tool: AgentGitHubCredentials.AgentTool;
  /** Null refuses the work without asking for a token. */
  readonly permissions: Permissions | null;
  /** Completes "the app cannot ...", such as "merge a pull request". */
  readonly action: string;
  readonly refuse: (refusal: { readonly detail: string; readonly cause: unknown }) => F;
}

export class AgentGitHub extends Context.Service<
  AgentGitHub,
  {
    /** False when no helper is named: agents' work then goes out as it always has. */
    readonly configured: boolean;
    /**
     * Runs work an agent asked for as T3 Code's GitHub app, and never as the user, on a token that
     * lives as long as the work. Only MCP tool handlers and workflow steps may call this: a
     * person's button reaches the same services without it.
     */
    readonly run: <F>(
      work: AgentWork<F>,
    ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | F, R>;
    /** Pushes a branch for `pull_request_create` as the app, on a token of its own. */
    readonly push: (
      push: AgentGitHubPush.AgentPush,
    ) => Effect.Effect<AgentGitHubPush.AgentPushed, AgentGitHubPush.AgentPushError>;
    /** The commit a branch on GitHub is at, read as the calling work; null when it is not there. */
    readonly branchHead: (
      push: Pick<AgentGitHubPush.AgentPush, "host" | "repository" | "branch">,
    ) => Effect.Effect<string | null, { readonly message: string }>;
  }
>()("t3/sourceControl/AgentGitHub") {}

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null && name in value
    ? (value as Record<string, unknown>)[name]
    : undefined;

/** The error and what it wraps, outermost first. */
function chainOf(error: unknown): ReadonlyArray<unknown> {
  const chain: Array<unknown> = [];
  for (
    let at = error;
    at !== undefined && at !== null && chain.length < 10;
    at = field(at, "cause")
  )
    chain.push(at);
  return chain;
}

const wordsOf = (error: unknown): string => {
  const detail = field(error, "detail") ?? field(error, "message");
  return typeof detail === "string" ? detail : "";
};

/** How GitHub words a refusal for want of access or by a branch rule, whatever its status. */
const ACCESS_WORDS =
  /not accessible by integration|must have (?:admin|write|push)|not authorized|not permitted|protected branch|rule violations?|could not find the requested resource|not all refs are readable/i;

/** Whether what a host said about one item of a result refuses the app's access to it. */
export const readsAsNoAccess = (words: string): boolean => ACCESS_WORDS.test(words);

/** Whether the app was refused for who it is, rather than for what was asked. */
function isNoAccess(error: unknown): boolean {
  return chainOf(error).some((cause) => {
    switch (field(cause, "_tag")) {
      case "GitHubAgentWriteRefusedError":
      case "GitHubApiAuthenticationError":
        return true;
      case "GitHubApiNotFoundError":
        // GitHub read the repository, so what is missing in it is the agent's to correct.
        return field(cause, "repositoryVisible") !== true;
      case "GitHubApiResponseError":
        return (
          field(cause, "status") === 403 ||
          // GraphQL refuses with a type on an HTTP 200.
          String(field(cause, "githubErrorTypes") ?? "").includes("FORBIDDEN") ||
          readsAsNoAccess(wordsOf(cause))
        );
      default:
        // T3 Code's own check of what the signed-in account may do.
        return field(cause, "reason") === "forbidden" || /^You need .* access/.test(wordsOf(cause));
    }
  });
}

/** GitHub answers the same for an issue that is not there and one the app may not see. */
const isMissingIssue = (error: unknown): boolean =>
  chainOf(error).some((cause) => /GitHub could not find the requested issue/.test(wordsOf(cause)));

const isStopped = (error: unknown): boolean =>
  chainOf(error).some((cause) => field(cause, "_tag") === "GitHubAgentWriteRefusedError");

/** Whether another forge or tracker is known to serve it, whose refusals are not about the app. */
const servedElsewhere = (target: AgentWorkTarget | null): boolean =>
  target !== null && target.kind !== "github" && target.kind !== "unknown";

/** What failed, kept for what it says was already done, without advice meant for the user. */
function knownSoFar(error: unknown): string {
  const words = wordsOf(error).replace(AGENT_REFUSAL_NEXT, "").replace("Retry without body.", "");
  if (words.trim() === "" || /\bgh\b|sign in|authenticat|^You need /i.test(words)) return "";
  return `${words.trim().replace(/[^.!?]$/, "$&.")} `;
}

const cannot = (work: AgentWork<unknown>): string =>
  `T3 Code's GitHub app, which agents act as, cannot ${work.action}${work.target === null ? "" : ` in ${work.target.repository}`}. ${AGENT_REFUSAL_NEXT}`;

// Loaded with the driver it belongs to, which a server without GitHub never loads.
const loadPin = Effect.promise(() => import("@t3tools/source-control-github/server/asGitHubApp"));
const REVOKE_TIMEOUT = "10 seconds";

const make = Effect.gen(function* () {
  const credentials = yield* AgentGitHubCredentials.AgentGitHubCredentials;
  const drivers = yield* BuiltInDrivers.SourceControlDrivers;

  // Runs when the call ends, however it ends, and changes nothing about how it ended.
  const revoke = Effect.fn("AgentGitHub.revoke")(function* (
    credential: GitHubAgentCredential,
    tool: AgentGitHubCredentials.AgentTool,
  ) {
    if (credential.call !== undefined) credential.call.ended = true;
    const { asGitHubApp } = yield* loadPin;
    const driver = yield* drivers.get(SourceControlProviderKind.make("github"));
    const failure = yield* (
      driver?.revokeCallToken?.(credential.host) ?? Effect.succeed("no GitHub driver")
    ).pipe(
      asGitHubApp({ ...credential, call: { ended: false } }),
      // Whoever ends a call waits for this, so a stalled host must not hold them.
      Effect.interruptible,
      Effect.timeoutOrElse({
        duration: REVOKE_TIMEOUT,
        orElse: () => Effect.succeed("timed out"),
      }),
    );
    if (failure !== null) {
      yield* Effect.logWarning(
        "An agent's GitHub token was not revoked and lives until it expires",
        {
          host: credential.host,
          repository: credential.repository,
          tool,
          failure,
        },
      );
    }
  });

  const refusing =
    <F>(work: AgentWork<F>) =>
    <E>(error: E): E | F => {
      if (!servedElsewhere(work.target) && isMissingIssue(error)) {
        return work.refuse({
          detail: `There is no such issue${work.target === null ? "" : ` in ${work.target.repository}`}, or T3 Code's GitHub app, which agents act as, cannot see it. ${AGENT_REFUSAL_NEXT}`,
          cause: error,
        });
      }
      return (servedElsewhere(work.target) ? isStopped(error) : isNoAccess(error))
        ? work.refuse({
            detail: `${knownSoFar(error)}${cannot(work)}`,
            cause: error,
          })
        : error;
    };

  const run: AgentGitHub["Service"]["run"] =
    (work) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) => {
      if (!credentials.configured) return effect;
      const { target } = work;
      // Another forge ignores the mark. A GitHub host nothing here recognised is refused by it.
      if (target === null || target.kind !== "github") {
        return effect.pipe(
          Effect.provideService(GitHubAgentCall, { credential: null }),
          Effect.mapError(refusing(work)),
        );
      }
      const { permissions, tool } = work;
      if (permissions === null) {
        return Effect.fail(
          work.refuse({ detail: cannot(work), cause: new Error("The app may never do this.") }),
        );
      }
      return Effect.flatMap(loadPin, ({ asGitHubApp }) =>
        Effect.acquireUseRelease(
          credentials
            .get({ tool, host: target.host, repository: target.repository, permissions })
            .pipe(Effect.mapError((cause) => work.refuse({ detail: cause.message, cause }))),
          (credential) => effect.pipe(asGitHubApp(credential), Effect.mapError(refusing(work))),
          (credential) => revoke(credential, tool),
        ),
      );
    };

  const send = yield* AgentGitHubPush.make;
  const push: AgentGitHub["Service"]["push"] = Effect.fn("AgentGitHub.push")((branch) =>
    send(branch).pipe(
      run({
        target: { kind: "github", host: branch.host, repository: branch.repository },
        tool: "pull_request_create",
        permissions: NEEDS.push(),
        action: "push a branch",
        refuse: ({ detail }) => new AgentGitHubPush.AgentPushError({ reason: "forbidden", detail }),
      }),
    ),
  );

  const branchHead: AgentGitHub["Service"]["branchHead"] = Effect.fn("AgentGitHub.branchHead")(
    function* (push) {
      const driver = yield* drivers.get(SourceControlProviderKind.make("github"));
      return yield* driver?.pushFacts?.branchHead(push) ?? Effect.succeed(null);
    },
  );

  return AgentGitHub.of({ configured: credentials.configured, run, push, branchHead });
});

export const layer = Layer.effect(AgentGitHub, make).pipe(
  Layer.provide(AgentGitHubCredentials.layer),
);
