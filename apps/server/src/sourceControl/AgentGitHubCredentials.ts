import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  AGENT_REFUSAL_NEXT,
  type GitHubAgentCredential,
} from "@t3tools/source-control-github/server/GitHubAgentCall";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { AGENT_GITHUB_SETTING } from "./serverOnlyVariables.ts";

/** Whether a helper is named, working or not: agents then never act on GitHub as the user. */
export const isAgentGitHubSet = (environment: NodeJS.ProcessEnv): boolean =>
  environment[AGENT_GITHUB_SETTING] !== undefined;

const HELPER_TIMEOUT = Duration.seconds(20);
const MAX_ANSWER_BYTES = 64 * 1024;
/** A call can poll a merge for five minutes, and must not outlast its token. */
const LEAST_REMAINING = Duration.minutes(10);

/**
 * All an agent may ask for. The helper refuses any other name or level, and the whole call with
 * it. `workflows` is never on it, and `actions: write` is for `ci_rerun` alone.
 */
export interface GitHubAppPermissions {
  readonly metadata: "read";
  readonly contents?: "read" | "write";
  readonly pull_requests?: "read" | "write";
  readonly issues?: "read" | "write";
  readonly actions?: "read" | "write";
  readonly checks?: "read";
  readonly statuses?: "read";
}

/**
 * Whose work a token is for, as the helper's audit names it. Never a caller's own words. The
 * helper takes lower case only, and refuses a request with any field it does not know.
 */
export type AgentTool =
  | "pull_request_create"
  | "pull_request_update"
  | "pull_request_merge"
  | "pull_request_respond"
  | "pull_request_review"
  | "ci_rerun"
  | "create_issue"
  | "comment_on_issue"
  | "set_issue_state"
  | "workflow.issue.comment"
  | "workflow.issue.create"
  | "workflow.issue.set_state"
  | "workflow.pull_request.comment"
  | "workflow.pull_request.act";

export interface AgentGitHubCredentialRequest {
  readonly tool: AgentTool;
  readonly host: string;
  /** `owner/name`. */
  readonly repository: string;
  readonly permissions: GitHubAppPermissions;
}

const HelperRequest = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    tool: Schema.String,
    host: Schema.String,
    repository: Schema.String,
    permissions: Schema.Record(Schema.String, Schema.Literals(["read", "write"])),
  }),
);
const encodeHelperRequest = Schema.encodeSync(HelperRequest);

// Only an app installation's token starts with `ghs_`. A helper that hands over a person's login
// by mistake is refused here, since nothing later could tell the two apart.
const decodeHelperAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      token: Schema.String.check(Schema.isPattern(/^ghs_[A-Za-z0-9_.-]{1,4096}$/)),
      expiresAt: Schema.String,
    }),
  ),
);

const REASONS = {
  misconfigured: `${AGENT_GITHUB_SETTING} is set but is not the absolute path of one program`,
  "not-started": "its credential helper could not be started",
  failed: "its credential helper failed",
  "timed-out": "its credential helper did not answer in time",
  malformed: "its credential helper did not answer with an unexpired app token",
} as const;

/** Carries no cause: a helper's output or a decode failure could hold the token. */
export class AgentGitHubCredentialError extends Schema.TaggedError<AgentGitHubCredentialError>()(
  "AgentGitHubCredentialError",
  {
    host: Schema.String,
    repository: Schema.String,
    reason: Schema.Literals(["misconfigured", "not-started", "failed", "timed-out", "malformed"]),
  },
) {
  override get message(): string {
    return `T3 Code has no GitHub app credential for ${this.repository} on ${this.host}: ${REASONS[this.reason]}. Nothing was sent to GitHub. ${AGENT_REFUSAL_NEXT}`;
  }
}

export class AgentGitHubCredentials extends Context.Service<
  AgentGitHubCredentials,
  {
    /** False when no helper is named. A helper that is named but broken is still configured. */
    readonly configured: boolean;
    /** A token of the app's for one call, new every time. Nothing here keeps it. */
    readonly get: (
      request: AgentGitHubCredentialRequest,
    ) => Effect.Effect<GitHubAgentCredential, AgentGitHubCredentialError>;
  }
>()("t3/sourceControl/AgentGitHubCredentials") {}

const make = Effect.gen(function* () {
  const environment = yield* HostProcess.Environment;
  const command = environment[AGENT_GITHUB_SETTING];
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;

  const runHelper = Effect.fn("AgentGitHubCredentials.runHelper")(function* (
    helper: string,
    request: AgentGitHubCredentialRequest,
  ) {
    const fail = (reason: AgentGitHubCredentialError["reason"]) =>
      new AgentGitHubCredentialError({
        host: request.host,
        repository: request.repository,
        reason,
      });
    if (!path.isAbsolute(helper)) return yield* fail("misconfigured");
    return yield* Effect.gen(function* () {
      const child = yield* spawner
        .spawn(
          ChildProcess.make(helper, [], {
            cwd: path.dirname(helper),
            shell: false,
            stdin: {
              stream: Stream.encodeText(
                Stream.make(
                  `${encodeHelperRequest({
                    version: 1,
                    ...request,
                    permissions: { ...request.permissions },
                  })}\n`,
                ),
              ),
            },
            stderr: "ignore",
            forceKillAfter: "1 second",
          }),
        )
        .pipe(Effect.mapError(() => fail("not-started")));
      const [answer, exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: MAX_ANSWER_BYTES }),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.mapError(() => fail("failed")));
      if (exitCode !== 0) return yield* fail("failed");
      const decoded = answer.truncated ? Option.none() : decodeHelperAnswer(answer.text);
      const expiresAt = Option.flatMap(decoded, ({ expiresAt }) => DateTime.make(expiresAt));
      if (Option.isNone(decoded) || Option.isNone(expiresAt)) return yield* fail("malformed");
      const expiresAtMs = DateTime.toEpochMillis(expiresAt.value);
      if (expiresAtMs - (yield* Clock.currentTimeMillis) < Duration.toMillis(LEAST_REMAINING)) {
        return yield* fail("malformed");
      }
      return Redacted.make(decoded.value.token);
    }).pipe(
      Effect.scoped,
      // A cancelled call still waits for its token, to revoke it; only the time limit cuts in.
      Effect.interruptible,
      Effect.timeoutOrElse({
        duration: HELPER_TIMEOUT,
        orElse: () => Effect.fail(fail("timed-out")),
      }),
    );
  });

  return AgentGitHubCredentials.of({
    configured: isAgentGitHubSet(environment),
    get: Effect.fn("AgentGitHubCredentials.get")(function* (asked) {
      const request = { ...asked, host: asked.host.trim().toLowerCase() };
      const token = yield* runHelper(command ?? "", request);
      const hash = yield* digest
        .digest(Digest.sha256, new TextEncoder().encode(Redacted.value(token)))
        .pipe(Effect.orDie);
      return {
        host: request.host,
        repository: request.repository,
        token,
        credentialFingerprint: `${request.host}:${Hex.encode(hash)}`,
        call: { ended: false },
      };
    }),
  });
});

export const layer = Layer.effect(AgentGitHubCredentials, make);
