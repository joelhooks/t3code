import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import { type FakeGitHubRequest, makeFakeGitHub } from "@t3tools/source-control-testing/fakeGitHub";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import { asGitHubApp, type withoutCaller } from "./asGitHubApp.ts";
import { driver } from "./driver.ts";
import { GitHubAgentCall, type GitHubAgentCredential } from "./GitHubAgentCall.ts";
import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubMediaFetch from "./gitHubMediaFetch.ts";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";
import { cascadeRebaseStack } from "./githubStackRebase.ts";

// Every token here is made up.
const APP = "ghs_made-up-app";
const PERSONAL = "gho_made-up-personal";
const SIGN_IN = "ghu_made-up-sign-in";
const agentCredential: GitHubAgentCredential = {
  host: "github.com",
  repository: "acme/web",
  token: Redacted.make(APP),
  credentialFingerprint: "github.com:app",
};
const pr = { cwd: "/w", host: "github.com", repository: "acme/web", number: 7 };

function harness(
  options: {
    /** T3 Code's own app sign-in, which acts as the user and outranks `gh`. */
    readonly signedIn?: boolean;
    readonly answer?: (request: FakeGitHubRequest) => Response | undefined;
  } = {},
) {
  const github = makeFakeGitHub(options.answer === undefined ? {} : { answer: options.answer });
  const forgotten: Array<string> = [];
  const credentials = Layer.succeed(
    GitHubCredentials.GitHubCredentials,
    GitHubCredentials.GitHubCredentials.of({
      get: (host) =>
        Effect.succeed({
          host,
          token: Redacted.make(PERSONAL),
          source: "gh",
          account: "joel",
          fingerprint: `${host}:personal`,
        }),
      saved: () => Effect.succeedNone,
      fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
      invalidate: (host) => Effect.sync(() => void forgotten.push(host)),
    }),
  );
  // Nothing here signs in or out.
  const signIn = Layer.succeed(GitHubAppSignIn.GitHubAppSignIn, {
    enabled: options.signedIn === true,
    token: () => Effect.succeed(options.signedIn === true ? Option.some(SIGN_IN) : Option.none()),
    invalidate: () => Effect.void,
  } as unknown as GitHubAppSignIn.GitHubAppSignIn["Service"]);
  const layer = GitHubPullRequestApi.layer.pipe(
    Layer.provideMerge(GitHubAppAccess.layer),
    Layer.provideMerge(GitHubRest.layer),
    Layer.provideMerge(Layer.mergeAll(credentials, github.layer, signIn, GitHubQuota.layer)),
    Layer.provideMerge(SourceControlRateLimit.layer),
    // Runs no process: `git` here would die the test.
    Layer.provideMerge(TestSourceControlHost.layer()),
    Layer.provideMerge(NodeServices.layer),
  );
  return { github, layer, forgotten };
}

/** An agent's call whose pin some code between the tool and the request replaced or dropped. */
const agentWithPin =
  (pin: typeof GitHubRequestPolicy.PinnedGitHubCredential.Service) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, pin),
      asGitHubApp(agentCredential),
    );
const personalPin = {
  host: "github.com",
  token: Redacted.make(PERSONAL),
  credentialFingerprint: "github.com:personal",
};
const BROKEN_PINS = [
  ["lost", null],
  ["replaced by the user's", personalPin],
  [
    "replaced by the user's under the app's name",
    { ...personalPin, credentialFingerprint: agentCredential.credentialFingerprint },
  ],
] as const;

const refused = { _tag: "GitHubAgentWriteRefusedError", host: "github.com" };

describe("the check where requests are sent", () => {
  it.effect.each(BROKEN_PINS)("refuses every write when the pin is %s", ([_, pin]) => {
    const { github, layer } = harness();
    return Effect.gen(function* () {
      const rest = yield* GitHubRest.GitHubRest;
      const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;
      const api = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
        const error = yield* rest
          .rest({ host: "github.com", operation: "write", method, path: "repos/acme/web/x" })
          .pipe(agentWithPin(pin), Effect.flip);
        expect(error).toMatchObject(refused);
      }
      expect(
        yield* api.commentOnPullRequest({ ...pr, body: "Hi" }).pipe(agentWithPin(pin), Effect.flip),
      ).toMatchObject(refused);
      // A request that does not say what it does is a write.
      const unsaid = { host: "github.com", operation: "new", resource: "core", allowReserve: true };
      expect(
        yield* policy
          .request<void, never, never>(unsaid, () => Effect.die("sent"))
          .pipe(agentWithPin(pin), Effect.flip),
      ).toMatchObject(refused);
      expect(github.requests.filter((request) => request.writes)).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses every write of a call that got no credential", () => {
    const { github, layer } = harness();
    return Effect.gen(function* () {
      const rest = yield* GitHubRest.GitHubRest;
      const write = { host: "github.com", operation: "write", method: "POST", path: "x" } as const;
      expect(
        yield* rest
          .rest(write)
          .pipe(Effect.provideService(GitHubAgentCall, { credential: null }), Effect.flip),
      ).toMatchObject(refused);
      expect(github.requests).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("holds where code verifies and pins a login of its own", () => {
    const { github, layer } = harness();
    return Effect.gen(function* () {
      const api = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const write = api.withVerifiedCredential(pr, () =>
        api.commentOnPullRequest({ ...pr, body: "Hi" }),
      );
      yield* write.pipe(asGitHubApp(agentCredential));
      expect(github.requests.map(({ token }) => token)).toEqual([APP, APP, APP, APP]);

      const from = github.requests.length;
      expect(yield* write.pipe(agentWithPin(null), Effect.flip)).toMatchObject(refused);
      expect(github.requests.slice(from).filter((request) => request.writes)).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses a stack rebase, whose push could reach another login", () => {
    const { github, layer } = harness();
    return Effect.gen(function* () {
      const layers = [{ number: 7, headBranch: "feature", headSha: "abc" }];
      const error = yield* cascadeRebaseStack({ ...pr, base: "main", layers }).pipe(
        asGitHubApp(agentCredential),
        Effect.flip,
      );
      expect(error).toMatchObject({ ...refused, operation: "cascadeRebaseStack" });
      expect(github.requests).toEqual([]);
    }).pipe(Effect.provide(layer));
  });
});

describe("an agent's call", () => {
  it.effect.each([
    ["an agent's", asGitHubApp(agentCredential)],
    [
      "a user's, on another login of theirs,",
      Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
        ...personalPin,
        token: Redacted.make("gho_made-up-other"),
        credentialFingerprint: "github.com:other",
      }),
    ],
  ] as const)(
    "%s call that first loads the driver lends its login to nobody after",
    ([_, first]) => {
      const github = makeFakeGitHub();
      return Effect.gen(function* () {
        // Built once per server, by whichever call needs it first.
        const { pullRequests, sourceControl } = yield* (first as typeof withoutCaller)(driver.make);
        const calls = Effect.gen(function* () {
          const from = github.requests.length;
          yield* pullRequests!.comment({ ...pr, body: "Hi" });
          // Asked from inside a cache, which keeps the context it was made in.
          yield* sourceControl.createsChangeRequestsIn!({
            cwd: "/w",
            repository: "acme/renamed",
            context: {
              provider: {
                kind: SourceControlProviderKind.make("github"),
                name: "GitHub",
                baseUrl: "https://github.com",
              },
              remoteName: "origin",
              remoteUrl: "https://github.com/acme/renamed.git",
            },
          });
          const requests = github.requests.slice(from);
          expect(requests.length).toBeGreaterThan(0);
          return [...new Set(requests.map(({ token }) => token))];
        });
        expect(yield* calls).toEqual([PERSONAL]);
        expect(yield* calls.pipe(asGitHubApp(agentCredential))).toEqual([APP]);
        expect(yield* calls).toEqual([PERSONAL]);

        // Each found out for itself whether the repository is there, and only once.
        const looked = github.requests.filter(({ path }) => path === "repos/acme/web");
        expect(looked.map(({ token }) => token)).toEqual([PERSONAL, APP]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            github.layer,
            SourceControlRateLimit.layer,
            FeatureFlags.layerTest(),
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeed(HostProcess.Environment, { GH_REPO: "acme/web" }),
            TestSourceControlHost.layer({
              process: {
                run: ({ args }) =>
                  Effect.succeed(
                    TestSourceControlHost.processOutput(args.includes("token") ? PERSONAL : ""),
                  ),
              },
            }),
          ),
        ),
      );
    },
  );

  it.effect("never uses or asks about the user's app sign-in, nor retries as the user", () => {
    const { github, layer } = harness({
      signedIn: true,
      answer: (request) =>
        request.path === "graphql"
          ? undefined
          : Response.json({ message: "Not Found" }, { status: 404 }),
    });
    return Effect.gen(function* () {
      const rest = yield* GitHubRest.GitHubRest;
      const access = yield* GitHubAppAccess.GitHubAppAccess;
      const read = rest.rest({ host: "github.com", operation: "read", path: "repos/acme/web" });

      const held = yield* access
        .credentialFor("github.com", "acme/web")
        .pipe(asGitHubApp(agentCredential));
      expect(Redacted.value(held.token)).toBe(APP);
      expect(github.requests).toEqual([]);

      yield* read.pipe(asGitHubApp(agentCredential), Effect.flip);
      expect(github.requests.map(({ token }) => token)).toEqual([APP]);
      // Even with its pin lost, one answer is all it gets.
      yield* read.pipe(agentWithPin(null), Effect.flip);
      expect(github.requests.map(({ token }) => token)).toEqual([APP, SIGN_IN]);

      // The user's own read still falls back to their login.
      yield* read.pipe(Effect.flip);
      expect(github.requests.map(({ token }) => token).slice(2)).toEqual([SIGN_IN, PERSONAL]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("fetches media as the app", () => {
    const { github, layer } = harness({
      answer: (request) =>
        request.method === "GET"
          ? new Response("x", { headers: { "content-type": "image/png" } })
          : undefined,
    });
    return Effect.gen(function* () {
      const fetchMedia = yield* GitHubMediaFetch.make;
      const image = {
        url: "https://github.com/acme/web/assets/1/abc",
        repository: "acme/web",
        headers: {},
      };
      yield* fetchMedia(image as never).pipe(asGitHubApp(agentCredential));
      yield* fetchMedia(image as never);
      expect(github.requests.map(({ token }) => token)).toEqual([APP, PERSONAL]);
    }).pipe(Effect.scoped, Effect.provide(layer));
  });

  it.effect("refused on its token, names the app and leaves the user's login held", () => {
    const { github, layer, forgotten } = harness({
      answer: () => Response.json({ message: "Bad credentials" }, { status: 401 }),
    });
    return Effect.gen(function* () {
      const api = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      // It pins its own login again, to ask only for what changed.
      const stack = api.getPullRequestStack(pr);
      const error = yield* stack.pipe(asGitHubApp(agentCredential), Effect.flip);
      expect(error).toMatchObject({ _tag: "GitHubApiAuthenticationError", credential: "agent" });
      expect(error.message).not.toMatch(/\bgh\b/);
      expect(forgotten).toEqual([]);
      // The user's own is asked for again, as before.
      yield* Effect.flip(stack);
      expect(forgotten).toEqual(["github.com"]);
      expect(github.requests.map(({ token }) => token)).toEqual([APP, PERSONAL]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("with no credential, joins no batch of the user's", () => {
    const { github, layer } = harness();
    return Effect.gen(function* () {
      const api = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const summary = api.getPullRequestSummary(pr);
      // Nothing but the mark tells these apart: same login, no pin, no rate-limit scope.
      const reads = yield* Effect.all(
        [summary, summary.pipe(Effect.provideService(GitHubAgentCall, { credential: null }))],
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(reads);
      expect(github.requests).toHaveLength(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("shares neither a held pull request id nor a batch with the user", () => {
    const { github, layer } = harness();
    return Effect.gen(function* () {
      const api = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const comment = api.commentOnPullRequest({ ...pr, body: "Hi" });
      yield* comment;
      yield* comment.pipe(asGitHubApp(agentCredential));
      expect(github.requests.map(({ operation, token }) => [operation, token])).toEqual([
        ["PullRequestNodeId", PERSONAL],
        ["AddComment", PERSONAL],
        ["PullRequestNodeId", APP],
        ["AddComment", APP],
      ]);

      const from = github.requests.length;
      const summary = api.getPullRequestSummary(pr);
      const reads = yield* Effect.all(
        [summary, summary.pipe(asGitHubApp(agentCredential)), summary.pipe(agentWithPin(null))],
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(reads);
      expect(
        github.requests
          .slice(from)
          .map(({ token }) => token)
          .toSorted(),
      ).toEqual([APP, PERSONAL, PERSONAL].toSorted());
    }).pipe(Effect.provide(layer));
  });
});
