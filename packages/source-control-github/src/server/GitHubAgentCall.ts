import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

/** The GitHub app's own credential for one repository, as an agent's call carries it. */
export interface GitHubAgentCredential {
  readonly host: string;
  readonly repository: string;
  readonly token: Redacted.Redacted<string>;
  readonly credentialFingerprint: string;
  /** Set once the call is over, when the token is being revoked: work that outlives it is refused. */
  readonly call?: { ended: boolean };
}

/**
 * Marks work an agent asked for, whose GitHub writes may carry only this credential. Null
 * `credential` means none was obtained, so every GitHub write is refused. Set by the MCP tool
 * handlers alone, through `AgentGitHub`: a service that set it could not tell an agent's call from
 * a person's button.
 */
export const GitHubAgentCall = Context.Reference<{
  readonly credential: GitHubAgentCredential | null;
} | null>("@t3tools/source-control-github/server/GitHubAgentCall", { defaultValue: () => null });

/** What an agent does after the app was refused, which must never be to act as the user. */
export const AGENT_REFUSAL_NEXT =
  "Stop and report this. Do not try it another way: Joel can press the button in T3 Code himself.";

export class GitHubAgentWriteRefusedError extends Schema.TaggedError<GitHubAgentWriteRefusedError>()(
  "GitHubAgentWriteRefusedError",
  { host: Schema.String, operation: Schema.String },
) {
  override get message(): string {
    return `T3 Code stopped ${this.operation} before it reached ${this.host}: an agent's change may go out only as T3 Code's GitHub app. ${AGENT_REFUSAL_NEXT}`;
  }
}

/**
 * Whose rate limits an agent's requests spend. They belong to the app's installation on an owner,
 * so they outlast the token, which is new for every call.
 */
export const rateLimitScope = ({ host, repository }: GitHubAgentCredential): string =>
  `agent:${host}/${repository.split("/")[0]!.toLowerCase()}`;

/**
 * Checks a request where it is sent, whoever chose its credential. The token itself is compared,
 * so a pin that names the app's fingerprint over another token is refused too.
 */
export const requireAppCredential = Effect.fnUntraced(function* (input: {
  readonly host: string;
  readonly operation: string;
  readonly token: Redacted.Redacted<string>;
}) {
  const call = yield* GitHubAgentCall;
  if (call === null) return;
  const own = call.credential;
  if (
    own === null ||
    own.call?.ended === true ||
    own.host !== input.host ||
    Redacted.value(own.token) !== Redacted.value(input.token)
  ) {
    return yield* new GitHubAgentWriteRefusedError({
      host: input.host,
      operation: input.operation,
    });
  }
});

/**
 * Refuses a `git push` for an agent. Git can answer a rejected token with the user's own
 * credential helper, or rewrite the address to SSH, so the login of a push cannot be checked here.
 */
export const refusePush = Effect.fnUntraced(function* (input: {
  readonly host: string;
  readonly operation: string;
}) {
  if ((yield* GitHubAgentCall) === null) return;
  return yield* new GitHubAgentWriteRefusedError(input);
});

/**
 * Prefixes a cache key whose answer depends on who asked, so an agent's call and the user's never
 * share an entry. Leaves the user's keys as they are.
 */
export const cacheKey = (key: string): Effect.Effect<string> =>
  Effect.map(GitHubAgentCall, (call) =>
    call === null ? key : `agent:${call.credential?.credentialFingerprint ?? ""}\0${key}`,
  );
