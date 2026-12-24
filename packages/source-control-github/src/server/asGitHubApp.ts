import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Effect from "effect/Effect";

import { GitHubAgentCall, type GitHubAgentCredential, rateLimitScope } from "./GitHubAgentCall.ts";
import { GitHubCredentialRepository, PinnedGitHubCredential } from "./GitHubRequestPolicy.ts";

/**
 * Runs an agent's work marked as such, with the app's credential pinned and its own rate-limit
 * scope. The pin chooses the credential; the mark is what refuses a write if the pin is lost.
 */
export const asGitHubApp =
  (credential: GitHubAgentCredential) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    effect.pipe(
      Effect.provideService(PinnedGitHubCredential, {
        host: credential.host,
        token: credential.token,
        credentialFingerprint: credential.credentialFingerprint,
        // Never "app": that source is the user's own sign-in, whose refusals are retried as them.
        source: "agent",
      }),
      Effect.provideService(SourceControlRateLimit.CredentialScope, rateLimitScope(credential)),
      Effect.provideService(GitHubAgentCall, { credential }),
    );

/**
 * Runs `effect` with no caller's login. The driver is built by whichever call needs it first and
 * its caches keep the context they were made in, so an agent's login there would later be served
 * to the user, and a login the user's call pinned to an agent.
 */
export const withoutCaller = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  effect.pipe(
    Effect.provideService(PinnedGitHubCredential, null),
    Effect.provideService(GitHubCredentialRepository, null),
    Effect.provideService(SourceControlRateLimit.CredentialScope, ""),
    Effect.provideService(GitHubAgentCall, null),
  );
