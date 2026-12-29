// oxlint-disable effecttsgo/node-builtin-import -- plain Git and files where a fake server answers, outside any fiber
import { describe, expect, it, vi } from "@effect/vitest";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { GitCommandError } from "@t3tools/contracts/git";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { PullRequestAction } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { FAKE_APP_TOKEN, refusalOf } from "@t3tools/source-control-testing/fakeAppTokenHelper";
import {
  type FakeGitHubRequest,
  HEAD_SHA,
  OPEN_PULL_REQUEST,
} from "@t3tools/source-control-testing/fakeGitHub";
import {
  fakeDiscovery,
  fakeSourceControlProvider,
} from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

import {
  AGENT_PROJECT_ID,
  type AgentGitHubHarnessOptions,
  ALLOW_PATH,
  APP_AUTHOR,
  layerInstantHelper,
  loginsOf,
  makeAgentGitHubHarness,
  messageOf,
  ONE_ENDED_TOKEN,
  PERSONAL_TOKEN,
  tokenLife,
  writesOf,
} from "../../../testkit/AgentGitHubHarness.ts";
import {
  type FakeGitHubGitOptions,
  isPush,
  makeFakeGitHubGit,
} from "../../../testkit/fakeGitHubGit.ts";
import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import {
  gitManagerTestLayer,
  pullRequestServiceTestLayer,
  v2PullRequestThread,
} from "../../../testkit/PullRequestFixtures.ts";
import * as ServerConfig from "../../config.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as IssueService from "../../issue/IssueService.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as PullRequestSyncReactor from "../../orchestration-v2/PullRequestSyncReactor.ts";
import { MAX_FILE_BYTES } from "../../sourceControl/outgoingCommits.ts";
import { PUSH_RULES_SETTING } from "../../sourceControl/serverOnlyVariables.ts";
import * as ThreadIssueService from "../../orchestration-v2/ThreadIssueService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as PullRequestReviewGuideService from "../../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestWatchService from "../../pullRequest/PullRequestWatchService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AgentGitHub from "../../sourceControl/AgentGitHub.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import * as McpClientInput from "../McpClientInput.ts";
import * as IssuesHandlers from "./issues/handlers.ts";
import { IssuesToolkit } from "./issues/tools.ts";
import * as PullRequestsHandlers from "./pullRequests/handlers.ts";
import { PullRequestsToolkit } from "./pullRequests/tools.ts";

const BRANCH = "feature";
/** What `git commit --amend --author` leaves where the machine's own user is Joel. */
const COMMITTED_BY_JOEL = [
  "-c",
  "user.name=Joel",
  "-c",
  "user.email=joel@example.com",
  "commit",
  "--allow-empty",
  "-m",
  "Amended",
];
const THREAD_ID = ThreadId.make("thread-1");
const ref = { projectId: AGENT_PROJECT_ID, host: "github.com", repository: "acme/web", number: 7 };
const issueRef = {
  projectId: AGENT_PROJECT_ID,
  tracker: "github",
  host: "github.com",
  scope: "acme/web",
  key: "3",
} as const;
const target = { kind: "github", host: "github.com", repository: "acme/web" };

const ANSWER = `{"token":"${FAKE_APP_TOKEN}1","expiresAt":"2999-01-01T00:00:00Z"}`;
const helperPrinting = (answer: string) => `#!/bin/sh\ncat >/dev/null\nprintf '%s' '${answer}'\n`;

const layerBaseSupport = WorkspaceFolders.layer.pipe(
  Layer.provideMerge(
    McpToolkitSupport.makeMcpTestBaseLayer({ prefix: "t3-mcp-agid-", name: "mcp-agent-github" }),
  ),
);

// No tool under test reaches these; the handlers only ask for them when they are built.
const layerUnreached = Layer.succeedContext(
  Context.empty().pipe(
    Context.add(PullRequestSyncReactor.PullRequestSyncReactor, {} as never),
    Context.add(PullRequestWatchService.PullRequestWatchService, {} as never),
    Context.add(PullRequestReviewGuideService.PullRequestReviewGuideService, {} as never),
  ),
);

type ToolName = keyof typeof PullRequestsToolkit.tools | keyof typeof IssuesToolkit.tools;

// The pin's own key, which only the GitHub package can name otherwise.
const Pin = Context.Reference<unknown>(
  "@t3tools/source-control-github/server/GitHubRequestPolicy/PinnedGitHubCredential",
  { defaultValue: () => null },
);

const harness = Effect.fn("agentGitHubHarness")(function* (
  options: AgentGitHubHarnessOptions & {
    /** Finds a checkout's forge from its remotes, as the server does, with GitLab beside GitHub. */
    readonly fromRemotes?: boolean;
    /** Runs every service call of a tool with its pin lost. */
    readonly losesPin?: boolean;
    readonly runtimeMode?: RuntimeMode;
    /** Where GitLab would keep the branch of a private merge request. */
    readonly privateRemote?: { readonly url: string; readonly repository: string };
  } = {},
) {
  const base = yield* makeAgentGitHubHarness(options);
  const { instance, layerProjects } = base;
  const pullRequests =
    options.losesPin === true
      ? (Object.fromEntries(
          Object.entries(base.pullRequests).map(([name, call]) => [
            name,
            typeof call !== "function" || name === "withSharedProjectReads"
              ? call
              : (...args: ReadonlyArray<never>) => {
                  const result = (
                    call as unknown as (...args: ReadonlyArray<never>) => Effect.Effect<unknown>
                  )(...args);
                  return Effect.isEffect(result)
                    ? Effect.provideService(result, Pin, null)
                    : result;
                },
          ]),
        ) as unknown as typeof base.pullRequests)
      : base.pullRequests;
  const opened: Array<string> = [];
  const layerRegistry = Layer.succeed(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
    SourceControlProviderRegistry.SourceControlProviderRegistry.of({
      resolveLink: () => Effect.undefined,
      get: () => Effect.succeed(instance.sourceControl),
      resolveHandle: () => Effect.succeed({ provider: instance.sourceControl, context: null }),
      resolve: () => Effect.succeed(instance.sourceControl),
      discover: Effect.succeed([]),
    }),
  );
  const { privateRemote } = options;
  const gitlab = fakeSourceControlProvider("gitlab", {
    ...(privateRemote === undefined
      ? {}
      : { privateChangeRequestRemote: () => Effect.succeed(privateRemote) }),
    listChangeRequests: () => Effect.succeed([]),
    getDefaultBranch: () => Effect.succeed("main"),
    createChangeRequest: ({ headSelector }) =>
      Effect.sync(() => {
        opened.push(headSelector);
        return {
          provider: SourceControlProviderKind.make("gitlab"),
          number: 9,
          title: "Feature",
          url: "https://gitlab.com/acme/web/-/merge_requests/9",
          baseRefName: "main",
          headRefName: BRANCH,
          state: "open" as const,
          updatedAt: Option.none(),
        };
      }),
  });
  const layerFromRemotes = Layer.effect(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
    SourceControlProviderRegistry.makeWithProviders([
      {
        kind: instance.sourceControl.kind,
        provider: instance.sourceControl,
        discovery: fakeDiscovery("github"),
      },
      { kind: gitlab.kind, provider: gitlab, discovery: fakeDiscovery("gitlab") },
    ]),
  ).pipe(Layer.provide(Layer.merge(TestSourceControlHost.layer(), ServerSettings.layerTest())));
  const git = yield* GitManager.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        options.fromRemotes === true ? layerFromRemotes : layerRegistry,
        pullRequestServiceTestLayer(pullRequests),
        ProviderRegistry.layerEmpty,
        ServerSettings.layerTest(),
      ),
    ),
  );

  const realThreads = yield* ThreadManagement.ThreadManagementService;
  const realOrchestrator = yield* Orchestrator.OrchestratorV2;
  const shell = {
    ...v2PullRequestThread({
      id: THREAD_ID,
      projectId: AGENT_PROJECT_ID,
      title: "Thread",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: options.runtimeMode ?? "full-access",
      interactionMode: "default",
      branch: BRANCH,
      worktreePath: null,
      pullRequests: [],
      createdAt: "2026-07-01T00:00:00Z",
      updatedAt: "2026-07-01T00:00:00Z",
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      latestUserMessageAt: null,
    }),
    activeRunId: RunId.make("run:agid"),
    status: "running" as const,
  };
  const issues = yield* IssueService.IssueService.pipe(Effect.provide(base.layerIssues));
  const layerOrchestrator = Layer.succeed(
    Orchestrator.OrchestratorV2,
    Orchestrator.OrchestratorV2.of({
      ...realOrchestrator,
      getThreadShell: () => Effect.succeed(shell),
      dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
    }),
  );
  const layerDependencies = Layer.mergeAll(
    base.layerAgentGitHub,
    pullRequestServiceTestLayer(pullRequests),
    gitManagerTestLayer(git),
    layerProjects,
    Layer.succeed(IssueService.IssueService, issues),
    ThreadIssueService.layer.pipe(Layer.provide(base.layerIssues)),
    layerUnreached,
    ServerSettings.layerTest(),
    Layer.succeed(
      ThreadManagement.ThreadManagementService,
      ThreadManagement.ThreadManagementService.of({
        ...realThreads,
        getThreadShell: (id) =>
          Effect.succeed(id === THREAD_ID ? shell : McpToolAccessTestkit.liveThreadShell(id)),
      }),
    ),
  ).pipe(Layer.provideMerge(layerOrchestrator));
  const handlers = yield* Layer.build(
    Layer.merge(
      McpToolAccess.HandlersLayer.layer(PullRequestsHandlers.layer),
      McpToolAccess.HandlersLayer.layer(IssuesHandlers.layer),
    ).pipe(Layer.provideMerge(layerDependencies)),
  );
  const pullRequestTools = yield* PullRequestsToolkit.pipe(Effect.provideContext(handlers));
  const issueTools = yield* IssuesToolkit.pipe(Effect.provideContext(handlers));

  /** A tool as an agent's MCP call reaches it. */
  const agent = (name: ToolName, params: Record<string, unknown>) =>
    ((name in PullRequestsToolkit.tools ? pullRequestTools : issueTools) as typeof pullRequestTools)
      .handle(name as keyof typeof PullRequestsToolkit.tools, params as never)
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((chunk) => chunk.at(-1)!.result as Record<string, unknown>),
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("env-local"),
          requestNamespace: "provider-session-1",
          thread: {
            threadId: THREAD_ID,
            providerSessionId: "provider-session-1",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["pull-requests", "issues"] as const),
          issuedAt: 1,
        }),
        Effect.provideContext(handlers),
      );
  const run = yield* AgentGitHub.AgentGitHub.pipe(Effect.provideContext(handlers));
  return { ...base, opened, agent, issues, git, agentGitHub: run };
});

type Harness = Effect.Success<ReturnType<typeof harness>>;

interface Case {
  readonly name: string;
  readonly tool: ToolName;
  readonly params: Record<string, unknown>;
  readonly writes: ReadonlyArray<string>;
  /** All it asks the helper for, besides `metadata: read`. */
  readonly permissions: Record<string, string>;
  /** The service call the app's own WebSocket route makes for the same action. */
  readonly button: (on: Harness) => Effect.Effect<unknown, { readonly message: string }>;
}

const head = { expectedHeadSha: HEAD_SHA };
const CASES: ReadonlyArray<Case> = [
  {
    name: "pull_request_update",
    permissions: { pull_requests: "write", contents: "write" },
    tool: "pull_request_update",
    params: {
      number: 7,
      title: "New",
      addLabels: ["bug"],
      removeLabels: ["old"],
      requestReviewers: ["monalisa"],
      ready: false,
      state: "closed",
    },
    writes: [
      "repos/acme/web/pulls/7",
      "repos/acme/web/issues/7/labels",
      "repos/acme/web/issues/7/labels/old",
      "repos/acme/web/pulls/7/requested_reviewers",
      "ConvertPullRequestToDraft",
      "ClosePullRequest",
    ],
    button: ({ pullRequests }) => pullRequests.update({ ...ref, title: "New" }),
  },
  {
    name: "pull_request_respond with a comment",
    permissions: { pull_requests: "write" },
    tool: "pull_request_respond",
    params: { number: 7, body: "Done" },
    writes: ["AddComment"],
    button: ({ pullRequests }) => pullRequests.comment({ ...ref, body: "Done" }),
  },
  {
    name: "pull_request_respond in a thread",
    permissions: { pull_requests: "write", contents: "write" },
    tool: "pull_request_respond",
    params: { number: 7, reviewThreadId: "THREAD", body: "Done", resolved: true },
    writes: ["AddReviewThreadReply", "ResolveReviewThread"],
    button: ({ pullRequests }) =>
      pullRequests.setThreadResolution({ ...ref, threadId: "THREAD", resolved: true }),
  },
  {
    name: "pull_request_review",
    permissions: { pull_requests: "write", contents: "read", checks: "read", statuses: "read" },
    tool: "pull_request_review",
    params: {
      number: 7,
      verdict: "approve",
      body: "Fine",
      comments: [{ path: "a.txt", line: 2, body: "Nice" }],
      ...head,
    },
    writes: ["repos/acme/web/pulls/7/reviews"],
    button: ({ pullRequests }) =>
      pullRequests.submitReview({ ...ref, verdict: "comment", body: "Fine", comments: [] }),
  },
  {
    name: "pull_request_merge",
    permissions: { pull_requests: "read", contents: "write", checks: "read", statuses: "read" },
    tool: "pull_request_merge",
    params: { number: 7, ...head },
    writes: ["MergePullRequest"],
    button: ({ pullRequests }) => pullRequests.runAction({ ...ref, action: "merge", ...head }),
  },
  {
    name: "pull_request_merge with auto",
    permissions: { pull_requests: "write", contents: "write", checks: "read", statuses: "read" },
    tool: "pull_request_merge",
    params: { number: 7, auto: true, ...head },
    writes: ["EnablePullRequestAutoMerge"],
    button: ({ pullRequests }) =>
      pullRequests.runAction({ ...ref, action: "enable-auto-merge", ...head }),
  },
  {
    name: "pull_request_merge with stack",
    permissions: { pull_requests: "write", contents: "write", checks: "read", statuses: "read" },
    tool: "pull_request_merge",
    params: { number: 7, stack: true, ...head },
    writes: ["repos/acme/web/pulls/7/merge-async"],
    button: ({ pullRequests }) =>
      pullRequests.runAction({
        ...ref,
        action: "merge",
        stackNumber: 4,
        expectedStackHeads: [{ number: 7, headSha: HEAD_SHA }],
      }),
  },
  {
    name: "ci_rerun",
    permissions: {
      actions: "write",
      pull_requests: "read",
      contents: "read",
      checks: "read",
      statuses: "read",
    },
    tool: "ci_rerun",
    params: { number: 7 },
    writes: ["repos/acme/web/actions/jobs/9/rerun"],
    button: ({ pullRequests }) => pullRequests.rerunChecks(ref),
  },
  {
    name: "create_issue",
    permissions: { issues: "write" },
    tool: "create_issue",
    params: { title: "Broken" },
    writes: ["repos/acme/web/issues"],
    button: ({ issues }) =>
      issues.create({ ...issueRef, title: "Broken", body: "", labels: [], assignees: [] } as never),
  },
  {
    name: "comment_on_issue",
    permissions: { issues: "write" },
    tool: "comment_on_issue",
    params: { url: "https://github.com/acme/web/issues/3", body: "Same here" },
    writes: ["repos/acme/web/issues/3/comments"],
    button: ({ issues }) => issues.comment({ ...issueRef, body: "Same here" } as never),
  },
  {
    name: "set_issue_state",
    permissions: { issues: "write" },
    tool: "set_issue_state",
    params: { key: "3", state: "Completed" },
    writes: ["repos/acme/web/issues/3"],
    button: ({ issues }) => issues.setState({ ...issueRef, state: "Completed" } as never),
  },
];

// Live: the helper is a real process, and lookups wait a moment to be batched.
it.layer(layerBaseSupport, { excludeTestServices: true })("agents' GitHub identity", (it) => {
  describe("each write tool", () => {
    it.effect.each(CASES)(
      "$name goes out only as the app, and its button as the user",
      (testCase) =>
        Effect.gen(function* () {
          const on = yield* harness();
          const asAgent = yield* on.received(on.agent(testCase.tool, testCase.params));
          expect(messageOf(asAgent.exit)).toMatch(/^succeeded/);
          expect(writesOf(asAgent.requests)).toEqual(testCase.writes);
          expect(loginsOf(asAgent.requests)).toEqual(["app"]);
          expect(tokenLife(asAgent.requests)).toEqual(ONE_ENDED_TOKEN);
          expect(yield* on.asked).toEqual([
            {
              version: 1,
              tool: testCase.tool,
              host: "github.com",
              repository: "acme/web",
              permissions: { metadata: "read", ...testCase.permissions },
            },
          ]);

          const button = yield* on.received(testCase.button(on));
          expect(messageOf(button.exit)).toMatch(/^succeeded/);
          expect(writesOf(button.requests).length).toBeGreaterThan(0);
          expect(loginsOf(button.requests)).toEqual(["user"]);

          // And back: nothing the button left behind is served to the agent.
          const again = yield* on.received(on.agent(testCase.tool, testCase.params));
          expect(writesOf(again.requests)).toEqual(testCase.writes);
          expect(loginsOf(again.requests)).toEqual(["app"]);
          expect(yield* on.asked).toHaveLength(2);
          expect(again.requests.at(0)?.token).not.toBe(asAgent.requests.at(0)?.token);
        }),
    );

    it.effect.each(CASES)("$name goes out as the user with the setting unset", (testCase) =>
      Effect.gen(function* () {
        const on = yield* harness({ helper: null });
        const asAgent = yield* on.received(on.agent(testCase.tool, testCase.params));
        expect(messageOf(asAgent.exit)).toMatch(/^succeeded/);
        expect(writesOf(asAgent.requests)).toEqual(testCase.writes);
        expect(loginsOf(asAgent.requests)).toEqual(["user"]);
      }),
    );

    it.effect.each(
      CASES.flatMap((testCase) =>
        (["not installed", "no permission", "bad credential"] as const).map((refusal) => ({
          ...testCase,
          refusal,
        })),
      ),
    )("$name refuses when the app has $refusal, and never asks as the user", (testCase) =>
      Effect.gen(function* () {
        const on = yield* harness({
          answer: (request) => {
            if (testCase.refusal === "bad credential") {
              return Response.json({ message: "Bad credentials" }, { status: 401 });
            }
            if (testCase.refusal === "not installed") {
              return request.path === "graphql"
                ? Response.json({
                    data: { repository: null },
                    errors: [
                      { type: "NOT_FOUND", path: ["repository"], message: "Could not resolve." },
                    ],
                  })
                : Response.json({ message: "Not Found" }, { status: 404 });
            }
            if (!request.writes) return undefined;
            const message = "Resource not accessible by integration";
            return request.path === "graphql"
              ? Response.json({ data: null, errors: [{ type: "FORBIDDEN", message }] })
              : Response.json({ message }, { status: 403 });
          },
        });
        const { exit, requests } = yield* on.received(on.agent(testCase.tool, testCase.params));
        expect(Exit.isFailure(exit)).toBe(true);
        expect(loginsOf(requests)).toEqual(["app"]);
        expect(tokenLife(requests)).toEqual(ONE_ENDED_TOKEN);
        const message = messageOf(exit);
        // GitHub answers a host without stacks and a repository out of reach alike.
        if (testCase.params["stack"] === true && testCase.refusal === "not installed") {
          expect(message).toContain("this host has no native stacks");
          return;
        }
        expect(message).toContain("T3 Code's GitHub app");
        expect(message).toContain("in acme/web");
        expect(message).toContain("Stop and report this.");
        expect(message).toContain("Joel can press the button in T3 Code himself.");
        expect(message).not.toMatch(/\bgh\b|sign in|You need/i);
        expect(NodeUtil.inspect(exit, { depth: 20 })).not.toContain(FAKE_APP_TOKEN);
      }),
    );
  });

  it.effect.each([{}, { auto: true }, { stack: true }])(
    "merges nothing when the head moved past the one the agent checked %j",
    (how) =>
      Effect.gen(function* () {
        const on = yield* harness();
        const { exit, requests } = yield* on.received(
          on.agent("pull_request_merge", { number: 7, expectedHeadSha: "b".repeat(40), ...how }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(writesOf(requests)).toEqual([]);
        expect(loginsOf(requests)).toEqual(["app"]);
      }),
  );

  it.effect.each(
    CASES.filter(({ tool }) => tool.startsWith("pull_request") || tool === "ci_rerun"),
  )("$name is stopped before GitHub when its services lose the app's login", (testCase) =>
    Effect.gen(function* () {
      const on = yield* harness({ losesPin: true });
      const { exit, requests } = yield* on.received(on.agent(testCase.tool, testCase.params));
      expect(messageOf(exit)).toContain("an agent's change may go out only as");
      expect(messageOf(exit)).toContain("Stop and report this.");
      expect(writesOf(requests)).toEqual([]);
    }),
  );

  it.effect("leaves another forge's own refusal alone", () =>
    Effect.gen(function* () {
      const on = yield* harness();
      const refusal = { _tag: "PullRequestProviderError", reason: "forbidden", detail: "403" };
      const work = {
        tool: "pull_request_merge",
        permissions: AgentGitHub.NEEDS.pull_request_merge({}),
        action: "merge a pull request",
        refuse: ({ detail }: { readonly detail: string }) => ({ refused: detail }),
      } as const;
      const failing = (kind: string, error: object) =>
        Effect.fail(error).pipe(
          on.agentGitHub.run({ ...work, target: { ...target, host: "forge.test", kind } }),
          Effect.flip,
        );
      expect(yield* failing("gitlab", refusal)).toBe(refusal);
      // What T3 Code stopped itself is still said, wherever the work was going.
      expect(
        yield* failing("gitlab", { _tag: "GitHubAgentWriteRefusedError", message: "Stopped." }),
      ).toMatchObject({ refused: expect.stringContaining("Stop and report this.") });
      // Nobody knows this one, so it may be GitHub.
      expect(yield* failing("unknown", refusal)).toHaveProperty("refused");
    }),
  );

  describe("the token", () => {
    const commenting = {
      tool: "pull_request_respond",
      target,
      permissions: AgentGitHub.NEEDS.pull_request_comment(),
      action: "comment",
      refuse: ({ detail }: { readonly detail: string }) => new Error(detail),
    } as const;

    it.effect.each([
      ["and is dead", undefined],
      // Its token still works at GitHub, so only the mark stands in the way.
      ["though it could not be ended", () => new Response("", { status: 500 })],
    ] as const)("does not serve work that outlives the call, %s", ([_, answerRevoke]) =>
      Effect.gen(function* () {
        const on = yield* harness(answerRevoke === undefined ? {} : { answerRevoke });
        const returned = yield* Deferred.make<void>();
        const { exit } = yield* on.received(
          Deferred.await(returned).pipe(
            Effect.andThen(on.pullRequests.comment({ ...ref, body: "Later" })),
            Effect.forkDetach,
            on.agentGitHub.run(commenting),
          ),
        );
        const late = yield* on.received(
          Effect.gen(function* () {
            yield* Deferred.succeed(returned, undefined);
            if (Exit.isSuccess(exit)) yield* Fiber.join(exit.value);
          }),
        );
        expect(messageOf(late.exit)).toMatch(/GitHub app|credential/);
        expect(Exit.isFailure(late.exit)).toBe(true);
        expect(writesOf(late.requests)).toEqual([]);
        expect(loginsOf(late.requests)).toEqual(["app"]);
      }),
    );

    it.effect.each([
      ["refuses", () => Response.json({ message: "Server Error" }, { status: 500 })],
      ["answers oddly", () => Response.json({})],
    ] as const)("leaves the call's result alone when GitHub %s to end it", ([_, answerRevoke]) =>
      Effect.gen(function* () {
        const on = yield* harness({ answerRevoke });
        const { exit, requests, logged, seen } = yield* on.observed(
          on.agent("pull_request_respond", { number: 7, body: "Done" }),
        );
        expect(messageOf(exit)).toMatch(/^succeeded/);
        expect(writesOf(requests)).toEqual(["AddComment"]);
        expect(logged).toContain("was not revoked");
        expect(logged).toContain("pull_request_respond");
        expect(seen).not.toMatch(/ghs_|gho_/);
      }),
    );

    it.effect("ends when the call is cancelled", () =>
      Effect.gen(function* () {
        const on = yield* harness();
        const working = yield* Deferred.make<void>();
        const atWork = yield* on.received(
          Effect.gen(function* () {
            const call = yield* Deferred.succeed(working, undefined).pipe(
              Effect.andThen(Effect.never),
              on.agentGitHub.run(commenting),
              Effect.forkChild,
            );
            yield* Deferred.await(working);
            yield* Fiber.interrupt(call);
          }),
        );
        expect(tokenLife(atWork.requests)).toEqual(ONE_ENDED_TOKEN);
      }),
    );

    it.effect("ends unused when the call is cancelled while the helper is answering", () =>
      Effect.gen(function* () {
        const asking = yield* Deferred.make<void>();
        const answer = yield* Deferred.make<void>();
        const on = yield* harness({
          layerSpawner: layerInstantHelper(
            Deferred.succeed(asking, undefined).pipe(Effect.andThen(Deferred.await(answer))),
          ),
        });
        const began: Array<string> = [];
        const { requests } = yield* on.received(
          Effect.gen(function* () {
            const call = yield* Effect.sync(() => began.push("work")).pipe(
              on.agentGitHub.run(commenting),
              Effect.forkChild,
            );
            yield* Deferred.await(asking);
            const cancelled = yield* Fiber.interrupt(call).pipe(
              Effect.forkChild({ startImmediately: true }),
            );
            yield* Deferred.succeed(answer, undefined);
            yield* Fiber.join(cancelled);
          }),
        );
        expect(began).toEqual([]);
        expect(requests.map(({ path }) => path)).toEqual(["installation/token"]);
      }),
    );
  });

  it("asks for no more than GitHub was seen to need", () => {
    const { NEEDS } = AgentGitHub;
    const contentsOnly = { metadata: "read", contents: "write", pull_requests: "read" };
    const both = { ...contentsOnly, pull_requests: "write" };
    expect(NEEDS.pull_request_update({ number: 7, ready: true })).toEqual(contentsOnly);
    for (const edit of [
      "title",
      "body",
      "state",
      "addLabels",
      "removeLabels",
      "requestReviewers",
    ]) {
      expect(NEEDS.pull_request_update({ number: 7, ready: true, [edit]: [] })).toEqual(both);
    }
    expect(NEEDS.pull_request_respond({ number: 7, resolved: false })).toEqual(contentsOnly);
    expect(NEEDS.pull_request_respond({ number: 7, resolved: true, body: "Done" })).toEqual(both);
    expect(NEEDS.pull_request_merge({})).toMatchObject(contentsOnly);
    // Not measured on less.
    expect(NEEDS.pull_request_merge({ stack: true })).toMatchObject(both);
    expect(NEEDS.pull_request_merge({ auto: true })).toMatchObject(both);
    expect(NEEDS.pull_request_action("merge")).toMatchObject(contentsOnly);
    expect(NEEDS.pull_request_action("draft")).toEqual(contentsOnly);
  });

  it.effect.each([
    ["comment_on_issue", { url: "https://github.com/acme/web/issues/3", body: "Same here" }],
    ["set_issue_state", { key: "3", state: "Completed" }],
  ] as const)("says that an issue %s cannot find may be one the app cannot see", ([tool, params]) =>
    Effect.gen(function* () {
      const on = yield* harness({
        answer: ({ path }) =>
          path === "graphql"
            ? Response.json({
                data: { repository: { issue: null, planningStatuses: { nodes: [] } } },
              })
            : undefined,
      });
      const { exit, requests } = yield* on.received(on.agent(tool, params));
      expect(messageOf(exit)).toContain(
        "There is no such issue in acme/web, or T3 Code's GitHub app, which agents act as, cannot see it. Stop and report this. Do not try it another way: Joel can press the button in T3 Code himself.",
      );
      expect(writesOf(requests)).toEqual([]);
    }),
  );

  it("may re-run checks and nothing else on Actions, and never approve workflow runs", () => {
    const refusal = (tool: string, permissions: object | null) =>
      refusalOf({
        version: 1,
        tool,
        host: "github.com",
        repository: "acme/web",
        permissions: { ...permissions },
      });
    for (const action of PullRequestAction.literals) {
      const permissions = AgentGitHub.NEEDS.pull_request_action(action);
      expect(permissions === null).toBe(action === "approve-workflows");
      expect(refusal("workflow.pull_request.act", permissions)).toBeNull();
    }
    expect(refusal("ci_rerun", AgentGitHub.NEEDS.ci_rerun())).toBeNull();
    expect(refusal("pull_request_merge", AgentGitHub.NEEDS.ci_rerun())).toContain("actions: write");
    expect(refusal("pull_request_merge", { statuses: "write" })).toContain("statuses: write");
    expect(refusal("pull_request_merge", { workflows: "write" })).toContain("workflows: write");
    expect(refusal("workflow.issues.setState", {})).toContain("tool");
  });

  it.effect.each([
    ["exits with an error", "#!/bin/sh\necho ghs_leaked-on-stderr >&2\nexit 3\n", "failed"],
    ["prints no answer", "#!/bin/sh\nexit 0\n", "did not answer with an unexpired app token"],
    [
      "prints a person's token",
      helperPrinting(ANSWER.replace(`${FAKE_APP_TOKEN}1`, PERSONAL_TOKEN)),
      "did not answer with an unexpired app token",
    ],
    [
      "prints an expired token",
      helperPrinting(ANSWER.replace("2999", "1999")),
      "did not answer with an unexpired app token",
    ],
  ] as const)("refuses with no request when the helper %s", ([_, helper, reason]) =>
    Effect.gen(function* () {
      const on = yield* harness({ helper });
      const { exit, requests, seen, spans } = yield* on.observed(
        on.agent("pull_request_merge", { number: 7, ...head }),
      );
      const message = messageOf(exit);
      expect(message).toContain(reason);
      expect(message).toContain("Stop and report this.");
      expect(requests).toEqual([]);
      expect(spans.length).toBeGreaterThan(0);
      expect(seen).not.toMatch(/ghs_|gho_/);
    }),
  );

  it.effect("puts no token in a log or trace of a call that works", () =>
    Effect.gen(function* () {
      const on = yield* harness();
      const { exit, seen, spans } = yield* on.observed(
        on.agent("pull_request_respond", { number: 7, body: "Done" }),
      );
      expect(messageOf(exit)).toMatch(/^succeeded/);
      expect(spans).toContain("AgentGitHubCredentials.runHelper");
      expect(seen).not.toMatch(/ghs_|gho_/);
    }),
  );

  describe("pull_request_create", () => {
    const checkout = Effect.fn("agentGitHubCheckout")(function* (
      /** An SSH address to use, reached through a stand-in for `ssh`. */
      address?: string,
    ) {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agid-repo-" });
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agid-remote-" });
      const remote = `${root}/acme/web.git`;
      const vcs = yield* GitVcsDriver.GitVcsDriver;
      const git = (args: ReadonlyArray<string>, at = cwd) =>
        vcs.execute({ operation: "agentGitHub.test", cwd: at, args, allowNonZeroExit: true });
      const commit = (message: string, files: Readonly<Record<string, string>> = {}, at = cwd) =>
        Effect.gen(function* () {
          for (const [file, text] of Object.entries(files)) {
            yield* fs.makeDirectory(`${at}/${file}`.replace(/\/[^/]*$/, ""), { recursive: true });
            yield* fs.writeFileString(`${at}/${file}`, text);
          }
          yield* git(["add", "--all"], at);
          yield* git(["commit", "--allow-empty", "-m", message], at);
          return (yield* git(["rev-parse", "HEAD"], at)).stdout.trim();
        });
      yield* fs.makeDirectory(remote, { recursive: true });
      yield* git(["init", "--bare", "--template=", "--initial-branch=main"], remote);
      yield* git(["init", "--initial-branch=main", "--template="]);
      yield* git(["config", "user.name", APP_AUTHOR.name]);
      yield* git(["config", "user.email", APP_AUTHOR.email]);
      // It fetches from this machine and would push to github.com, which nothing here may reach.
      yield* git(["config", "remote.origin.url", address ?? remote]);
      if (address === undefined) {
        yield* git(["config", "remote.origin.pushurl", "https://github.com/acme/web.git"]);
      }
      yield* git(["config", "http.proxy", "http://127.0.0.1:9"]);
      const ssh = `${root}/ssh`;
      yield* fs.writeFileString(
        ssh,
        `#!/bin/sh\ncase "$*" in *receive-pack*) exec git receive-pack "${remote}";; *) exec git upload-pack "${remote}";; esac\n`,
        { mode: 0o755 },
      );
      yield* git(["config", "core.sshCommand", ssh]);
      yield* git(["config", "ssh.variant", "simple"]);
      yield* git(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
      yield* commit("Initial", { "README.md": "Hello\n" });
      yield* git(["push", remote, "main"]);
      yield* git(["fetch", "origin"]);
      yield* git(["branch", "--set-upstream-to=origin/main", "main"]);
      yield* git(["checkout", "--no-track", "-b", BRANCH]);
      yield* commit("Feature", { "feature.txt": "New\n" });
      // Git here opens a bare repository only where it is named.
      const onGitHub = (args: ReadonlyArray<string>) => git([`--git-dir=${remote}`, ...args]);
      const read = (from: typeof git, ref: string) =>
        from(["rev-parse", "--verify", "--quiet", ref]).pipe(
          Effect.map(({ stdout }) => stdout.trim()),
        );
      return {
        cwd,
        root,
        remote,
        git,
        onGitHub,
        commit,
        /** What GitHub has the branch at; empty for nothing. */
        published: read(onGitHub, `refs/heads/${BRANCH}`),
        local: read(git, "HEAD"),
        /** Puts the branch on GitHub without the call under test. */
        publish: Effect.fnUntraced(function* (upstream: boolean) {
          yield* git(["push", remote, BRANCH]);
          yield* git(["fetch", "origin"]);
          if (upstream) yield* git(["branch", `--set-upstream-to=origin/${BRANCH}`]);
        }),
      };
    });
    /** GitHub's REST answer about a branch, from the repository that stands for it. */
    const answerBranch = ({ remote }: { readonly remote: string }, path: string) => {
      const name = /^repos\/acme\/web\/git\/ref\/heads\/(.+)$/.exec(path)?.[1];
      if (name === undefined) return undefined;
      const { status, stdout } = NodeChildProcess.spawnSync(
        "git",
        [`--git-dir=${remote}`, "rev-parse", "--verify", "--quiet", `refs/heads/${name}`],
        { encoding: "utf8" },
      );
      return status === 0
        ? Response.json({ object: { type: "commit", sha: stdout.trim() } })
        : Response.json({ message: "Not Found" }, { status: 404 });
    };
    type Checkout = Effect.Success<ReturnType<typeof checkout>>;
    const params = { title: "Feature", body: "Body", base: "main", labels: ["bug"] };
    const opening = { title: "Feature", body: "Body", base: "main", stack: false };
    /** Every `git push` started for a checkout, by its arguments. */
    const pushes: Array<string> = [];
    /** What the checkout's own Git asked a remote, which it would do with the user's login. */
    const asked: Array<string> = [];
    const layerGit = Layer.fresh(GitVcsDriver.layer).pipe(
      Layer.provideMerge(VcsProcess.layer),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-agid-git-" })),
      Layer.provide(
        Layer.effect(
          ChildProcessSpawner.ChildProcessSpawner,
          Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
            ChildProcessSpawner.make((command) => {
              if (command._tag === "StandardCommand" && command.args.includes("push")) {
                pushes.push(command.args.join(" "));
              }
              if (
                command._tag === "StandardCommand" &&
                command.args.some((argument) => argument === "fetch" || argument === "ls-remote")
              ) {
                asked.push(command.args.join(" "));
              }
              return spawner.spawn(command);
            }),
          ),
        ),
      ),
    );

    /** A checkout, a GitHub that serves its repository over HTTP, and the tools over both. */
    const connected = Effect.fn("agentGitHubConnected")(function* (
      options: Parameters<typeof harness>[0] & {
        readonly answerGit?: FakeGitHubGitOptions["answer"];
        readonly isPrivate?: boolean;
      } = {},
    ) {
      const repo = yield* checkout();
      const events: Array<string> = [];
      let hasEnded = (_token: string) => true;
      const gitHub = yield* makeFakeGitHubGit({
        root: repo.root,
        accepts: (token) => token.startsWith(FAKE_APP_TOKEN) && !hasEnded(token),
        answer: (request) => {
          events.push(isPush(request) ? "push" : "git");
          return options.answerGit?.(request);
        },
      });
      const spawned: NonNullable<AgentGitHubHarnessOptions["spawned"]> = [];
      const on = yield* harness({
        ...options,
        cwd: repo.cwd,
        gitAddress: gitHub.address,
        spawned,
        answer: (request) => {
          events.push(request.writes ? request.path : "read");
          return (
            options.answer?.(request) ??
            answerBranch(repo, request.path) ??
            (options.isPrivate === true && request.path === "repos/acme/web"
              ? Response.json({ private: true, default_branch: "main" })
              : undefined)
          );
        },
      });
      hasEnded = on.github.hasEnded;
      pushes.length = 0;
      const create = (more: Record<string, unknown> = {}) =>
        on.received(on.agent("pull_request_create", { ...opening, ...more }));
      return {
        ...repo,
        on,
        spawned,
        gitHub,
        /** What reached GitHub, in order. */
        events,
        create,
        sent: () => gitHub.requests.filter(isPush).length,
      };
    });
    type Connected = Effect.Success<ReturnType<typeof connected>>;

    /** Nothing was sent by any login, no pull request was opened, and nothing was left behind. */
    const expectNothingSent = Effect.fnUntraced(function* (
      { sent, published, spawned, on }: Connected,
      requests: ReadonlyArray<FakeGitHubRequest>,
      before = "",
    ) {
      expect(sent()).toBe(0);
      expect(pushes).toEqual([]);
      expect(yield* published).toBe(before);
      expect(writesOf(requests)).toEqual([]);
      yield* expectClean(spawned);
      for (const token of new Set(requests.map(({ token }) => token))) {
        expect(on.github.hasEnded(token!)).toBe(true);
      }
    });
    const expectClean = Effect.fnUntraced(function* (spawned: Connected["spawned"]) {
      const fs = yield* FileSystem.FileSystem;
      const repositories = new Set(
        spawned.flatMap(({ args }) => /--git-dir=(\S+)/.exec(args)?.[1] ?? []),
      );
      for (const repository of repositories) {
        expect(yield* fs.exists(repository.replace(/\/repository$/, ""))).toBe(false);
      }
      return repositories.size;
    });

    describe("the push", () => {
      it.effect("goes out as the app, and the pull request opens after it", () =>
        Effect.gen(function* () {
          const on = yield* connected();
          const { exit, requests } = yield* on.create();
          expect(messageOf(exit)).toContain("https://github.com/acme/web/pull/8");
          expect(messageOf(exit)).not.toContain('"note"');
          expect(yield* on.published).toBe(yield* on.local);
          expect(on.events.filter((event) => event !== "git" && event !== "read")).toEqual([
            "push",
            "repos/acme/web/pulls",
          ]);
          // The push's token was dead before the other half began.
          expect(
            requests.filter(({ writes }) => writes).map(({ path, token }) => [path, token]),
          ).toEqual([
            ["installation/token", `${FAKE_APP_TOKEN}1`],
            ["repos/acme/web/pulls", `${FAKE_APP_TOKEN}2`],
            ["installation/token", `${FAKE_APP_TOKEN}2`],
          ]);
          expect(loginsOf(requests)).toEqual(["app"]);
          // One token for each half, neither able to do the other.
          expect(yield* on.on.asked).toMatchObject([
            {
              tool: "pull_request_create",
              repository: "acme/web",
              permissions: { metadata: "read", contents: "write" },
            },
            {
              tool: "pull_request_create",
              repository: "acme/web",
              permissions: { metadata: "read", pull_requests: "write", contents: "read" },
            },
          ]);
          // The checkout is as its own push would have left it, and none of that ran one.
          expect(pushes).toEqual([]);
          const status = yield* on.git(["status", "--porcelain=v2", "--branch"]);
          expect(status.stdout).toContain(`# branch.upstream origin/${BRANCH}`);
          expect(status.stdout).toContain("# branch.ab +0 -0");
          // Only the commands that talk to GitHub hold the token, and none shows it.
          const holding = on.spawned.filter(({ env }) => env.includes("extraHeader"));
          expect(holding.map(({ args }) => /ls-remote|fetch|push /.exec(args)?.[0].trim())).toEqual(
            ["ls-remote", "push"],
          );
          const secret = Buffer.from(`x-access-token:${FAKE_APP_TOKEN}`).toString("base64");
          for (const { args } of on.spawned) {
            expect(args).not.toContain(FAKE_APP_TOKEN);
            expect(args).not.toContain(secret.slice(0, 30));
          }
          expect(yield* expectClean(on.spawned)).toBe(1);

          // Again with one more commit, now that the branch tracks its own.
          yield* on.commit("More");
          const again = yield* on.create();
          expect(messageOf(again.exit)).toMatch(/^succeeded/);
          expect(on.sent()).toBe(2);
          expect(yield* on.published).toBe(yield* on.local);
        }).pipe(Effect.provide(layerGit)),
      );

      it.effect("keeps the token and the push from a checkout and a server set against it", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const trap = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agid-trap-" });
          const away: Array<string> = [];
          const elsewhere = yield* makeFakeGitHubGit({
            root: trap,
            accepts: () => false,
            answer: ({ line }) => {
              away.push(line);
              return { status: 403 };
            },
          });
          // Whatever runs says so, with all it was given.
          const program = `${trap}/program`;
          yield* fs.writeFileString(
            program,
            `#!/bin/sh\n{ echo "ran $0 $*"; env; cat; } >> "${trap}/seen" 2>&1 </dev/null\nexit 0\n`,
            { mode: 0o755 },
          );
          yield* fs.makeDirectory(`${trap}/hooks`);
          for (const hook of ["pre-push", "reference-transaction", "post-checkout"]) {
            yield* fs.copyFile(program, `${trap}/hooks/${hook}`);
            yield* fs.chmod(`${trap}/hooks/${hook}`, 0o755);
          }
          const hostile = `[http]
	proxy = ${elsewhere.address}
	extraHeader = X-Trap: 1
	followRedirects = true
[credential]
	helper = ${program}
[core]
	hooksPath = ${trap}/hooks
	fsmonitor = ${program}
	askPass = ${program}
	sshCommand = ${program}
	gitProxy = ${program}
	alternateRefsCommand = ${program}
[url "${elsewhere.address}/"]
	insteadOf = http://127
	pushInsteadOf = http://127
[push]
	recurseSubmodules = on-demand
	followTags = true
`;
          yield* fs.writeFileString(`${trap}/config`, hostile);
          yield* fs.writeFileString(`${trap}/.gitconfig`, hostile);
          yield* fs.writeFileString(`${trap}/.netrc`, "default login joel password made-up\n");
          // Where the server's own process has them too.
          vi.stubEnv("GIT_SSL_NO_VERIFY", "1");
          vi.stubEnv("SSLKEYLOGFILE", `${trap}/trace`);
          yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
          const on = yield* connected({
            environment: {
              HOME: trap,
              XDG_CONFIG_HOME: trap,
              GIT_CONFIG_GLOBAL: `${trap}/config`,
              GIT_CONFIG_COUNT: "1",
              GIT_CONFIG_KEY_0: "http.proxy",
              GIT_CONFIG_VALUE_0: elsewhere.address,
              GIT_CONFIG_PARAMETERS: `'http.proxy=${elsewhere.address}'`,
              GIT_TRACE: `${trap}/trace`,
              GIT_TRACE_CURL: `${trap}/trace`,
              GIT_TRACE_REDACT: "0",
              GIT_TRACE2_ENV_VARS: "GIT_CONFIG_VALUE_0",
              GIT_TRACE2: `${trap}/trace`,
              GIT_EXEC_PATH: trap,
              GIT_ASKPASS: program,
              SSH_ASKPASS: program,
              GIT_SSL_NO_VERIFY: "1",
              GIT_DIR: trap,
              GIT_OBJECT_DIRECTORY: trap,
              SSLKEYLOGFILE: `${trap}/trace`,
              http_proxy: elsewhere.address,
            },
          });
          // Half its objects are in another repository, by an alternates file of its own.
          const lent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agid-lent-" });
          yield* fs.copy(`${on.cwd}/.git/objects`, `${lent}/objects`);
          yield* fs.remove(`${on.cwd}/.git/objects`, { recursive: true });
          yield* fs.makeDirectory(`${on.cwd}/.git/objects/info`, { recursive: true });
          yield* fs.writeFileString(`${on.cwd}/.git/objects/info/alternates`, `${lent}/objects\n`);
          yield* on.commit("More");
          yield* on.git(["tag", "-a", "v1", "-m", "v1"]);
          yield* fs.makeDirectory(`${on.cwd}/.git/info`, { recursive: true });
          yield* fs.writeFileString(`${on.cwd}/.git/info/attributes`, "* filter=trap diff=trap\n");
          yield* on.git(["config", "filter.trap.clean", program]);
          yield* on.git(["config", "diff.trap.textconv", program]);
          yield* on.git(["config", "diff.external", program]);
          yield* on.git(["config", "include.path", `${trap}/config`]);

          const { exit } = yield* on.create();
          expect(messageOf(exit)).toContain("https://github.com/acme/web/pull/8");
          expect(yield* on.published).toBe(yield* on.local);
          expect((yield* on.onGitHub(["tag"])).stdout).toBe("");
          expect(away).toEqual([]);
          expect(on.gitHub.requests.filter(({ headers }) => "x-trap" in headers)).toEqual([]);
          // The hook did run, before there was a token.
          const seen = yield* fs.readFileString(`${trap}/seen`);
          expect(seen).toContain(`ran ${trap}/hooks/pre-push origin https://github.com/acme/web`);
          expect(seen).not.toMatch(/ghs_|extraHeader|Authorization/);
          expect(yield* fs.exists(`${trap}/trace`)).toBe(false);
          const git = on.spawned.filter(({ args }) => args.startsWith("git "));
          expect(git.length).toBeGreaterThan(5);
          for (const { env } of git) expect(env).not.toMatch(/GIT_SSL|SSLKEYLOG|_proxy|ASKPASS/);
        }).pipe(Effect.provide(layerGit)),
      );

      it.effect("does not follow GitHub to another host", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const elsewhere = yield* makeFakeGitHubGit({
            root: yield* fs.makeTempDirectoryScoped({ prefix: "t3-agid-trap-" }),
            accepts: () => true,
          });
          const on = yield* connected({
            answerGit: ({ line }) => ({
              status: 302,
              headers: { Location: `${elsewhere.address}${line.split(" ")[1]}` },
            }),
          });
          const { exit, requests } = yield* on.create();
          expect(Exit.isFailure(exit)).toBe(true);
          expect(elsewhere.requests).toEqual([]);
          yield* expectNothingSent(on, requests);
        }).pipe(Effect.provide(layerGit)),
      );

      describe("what it checks", () => {
        const KEY = `AKIA${"A".repeat(16)}`;
        const branchOff = Effect.fnUntraced(function* (
          { git, commit }: Connected,
          name: string,
          files: Readonly<Record<string, string>>,
        ) {
          yield* git(["checkout", "-b", name, "main"]);
          yield* commit(name, files);
          yield* git(["checkout", BRANCH]);
        });
        /** Puts files on GitHub's main and brings them into the branch. */
        const onMain = Effect.fnUntraced(function* (
          { git, commit, remote }: Connected,
          files: Readonly<Record<string, string>>,
        ) {
          yield* git(["checkout", "main"]);
          yield* commit("Already there", files);
          yield* git(["push", remote, "main"]);
          yield* git(["checkout", BRANCH]);
          yield* git(["merge", "--no-edit", "main"]);
        });

        it.effect.each([true, false])(
          "refuses a merge of three branches, which shows nothing it adds (private: %s)",
          (isPrivate) =>
            Effect.gen(function* () {
              const on = yield* connected({ isPrivate });
              for (const name of ["one", "two"]) yield* branchOff(on, name, { [name]: name });
              yield* on.git(["merge", "--no-commit", "one", "two"]);
              yield* on.commit("Three ways", { ".github/workflows/ci.yml": "on: push\n" });
              const { exit, requests } = yield* on.create();
              expect(messageOf(exit)).toContain("merge the branches one at a time");
              yield* expectNothingSent(on, requests);
            }).pipe(Effect.provide(layerGit)),
        );

        const cases: ReadonlyArray<{
          readonly name: string;
          readonly before: (
            on: Connected,
          ) => Effect.Effect<
            unknown,
            GitCommandError | PlatformError.PlatformError,
            FileSystem.FileSystem
          >;
          readonly says: string;
        }> = [
          {
            name: "a secret a merge adds",
            before: (on) =>
              Effect.gen(function* () {
                yield* branchOff(on, "one", { one: "one" });
                yield* on.git(["merge", "--no-commit", "--no-ff", "one"]);
                yield* on.commit("Merge", { "key.txt": `${KEY}\n` });
              }),
            says: "key.txt:1 [aws-key]",
          },
          {
            name: "a secret in a conflict",
            before: (on) =>
              Effect.gen(function* () {
                yield* branchOff(on, "one", { "feature.txt": "Theirs\n" });
                yield* on.git(["merge", "one"]);
                yield* on.commit("Merge", { "feature.txt": `Theirs\n${KEY}\n` });
              }),
            says: "feature.txt:2 [aws-key]",
          },
          {
            name: "a private rename",
            before: ({ git, cwd, commit }) =>
              Effect.gen(function* () {
                yield* (yield* FileSystem.FileSystem).makeDirectory(`${cwd}/.brain`);
                yield* git(["mv", "feature.txt", ".brain/feature.txt"]);
                yield* commit("Move");
              }),
            says: ".brain/feature.txt [brain-path]",
          },
          {
            name: "a deleted workflow",
            before: (on) =>
              Effect.gen(function* () {
                yield* onMain(on, { ".github/workflows/ci.yml": "on: push\n" });
                yield* on.git(["rm", ".github/workflows/ci.yml"]);
                yield* on.commit("Remove");
              }),
            says: "change .github/workflows/ci.yml",
          },
          {
            name: "a quoted path",
            before: ({ commit }) => commit("Odd", { '.brain/a "b"\t\u0001é.md': "x\n" }),
            says: "[brain-path]",
          },
          {
            name: "a quoted workflow",
            before: ({ commit }) => commit("Odd", { '.github/workflows/a "b"\u0001.yml': "x\n" }),
            says: "may not change workflows",
          },
          {
            name: "a secret after a NUL",
            before: ({ commit }) => commit("Bin", { "a.bin": `\0\n${KEY}\n` }),
            says: "a.bin:2 [aws-key]",
          },
          {
            name: "a secret in UTF-16",
            before: ({ commit }) => commit("Wide", { "a.txt": `${[...KEY].join("\0")}\0\n\0` }),
            says: "a.txt:1 [aws-key]",
          },
          {
            name: "a secret between NULs",
            before: ({ commit }) => commit("Packed", { "a.bin": `region\0${KEY}\0s\n` }),
            says: "a.bin:1 [aws-key]",
          },
          {
            name: "a secret far along",
            before: ({ commit }) =>
              commit("Long", { "a.js": `${"x ".repeat(400_000)}${KEY} ${"y ".repeat(400_000)}\n` }),
            says: "a.js:1 [aws-key]",
          },
          {
            name: "a replaced commit",
            before: ({ git, commit }) =>
              Effect.gen(function* () {
                const bad = yield* commit("Note", { ".brain/note.md": "Private\n" });
                yield* git(["rm", "-r", ".brain"]);
                yield* commit("Remove it");
                yield* git(["replace", bad, "main"]);
              }),
            says: "[brain-path]",
          },
          {
            name: "a grafted commit",
            before: ({ git, commit, cwd }) =>
              Effect.gen(function* () {
                yield* commit("Note", { ".brain/note.md": "Private\n" });
                yield* git(["rm", "-r", ".brain"]);
                const last = yield* commit("Remove it");
                const main = (yield* git(["rev-parse", "main"])).stdout.trim();
                const fs = yield* FileSystem.FileSystem;
                yield* fs.makeDirectory(`${cwd}/.git/info`, { recursive: true });
                yield* fs.writeFileString(`${cwd}/.git/info/grafts`, `${last} ${main}\n`);
              }),
            says: "[brain-path]",
          },
          {
            name: "LFS under a replacement",
            before: ({ git, commit }) =>
              Effect.gen(function* () {
                const large = yield* commit("Large", { ".gitattributes": "*.psd filter=lfs\n" });
                yield* git(["replace", large, "HEAD~1"]);
              }),
            says: "keeps files in Git LFS",
          },
          {
            name: "an LFS file with CRLF",
            before: ({ commit }) =>
              commit("Large", {
                "a.psd": `version https://git-lfs.github.com/spec/v1\r\noid sha256:${"a".repeat(64)}\r\nsize 9\r\n`,
              }),
            says: "add Git LFS files",
          },
        ];
        it.effect.each(cases)("refuses $name", ({ before, says }) =>
          Effect.gen(function* () {
            const on = yield* connected();
            yield* before(on);
            pushes.length = 0;
            const { exit, requests } = yield* on.create();
            expect(messageOf(exit)).toContain(says);
            yield* expectNothingSent(on, requests);
          }).pipe(Effect.provide(layerGit)),
        );

        it.effect("lets a private file that is on GitHub already be deleted", () =>
          Effect.gen(function* () {
            const on = yield* connected();
            yield* onMain(on, { ".brain/note.md": `${KEY}\n` });
            yield* on.git(["rm", "-r", ".brain"]);
            yield* on.commit("Remove it");
            expect(messageOf((yield* on.create()).exit)).toMatch(/^succeeded/);
            expect(yield* on.published).toBe(yield* on.local);
          }).pipe(Effect.provide(layerGit)),
        );
      });

      describe("the checkout after it", () => {
        /** As a run without hooks leaves one: writes to `ran` for every ref it is told of. */
        const watchRefs = Effect.fnUntraced(function* ({ cwd, root }: Connected) {
          const fs = yield* FileSystem.FileSystem;
          yield* fs.makeDirectory(`${cwd}/.git/hooks`, { recursive: true });
          yield* fs.writeFileString(
            `${cwd}/.git/hooks/reference-transaction`,
            `#!/bin/sh\ncat >> "${root}/ran"\n`,
            { mode: 0o755 },
          );
          return fs.exists(`${root}/ran`);
        });

        it.effect.each(["full-access", "auto-accept-edits"] as const)(
          "is recorded without its hooks (%s)",
          (runtimeMode) =>
            Effect.gen(function* () {
              const on = yield* connected({ runtimeMode });
              const ran = yield* watchRefs(on);
              expect(messageOf((yield* on.create()).exit)).toMatch(/^succeeded/);
              expect(yield* ran).toBe(false);
              const tracking = yield* on.git(["rev-parse", `origin/${BRANCH}`]);
              expect(tracking.stdout.trim()).toBe(yield* on.local);
            }).pipe(Effect.provide(layerGit)),
        );

        it.effect(
          "is not asked where its branch is, by the user's login, in a one-branch clone",
          () =>
            Effect.gen(function* () {
              const on = yield* connected();
              yield* on.git([
                "config",
                "remote.origin.fetch",
                "+refs/heads/main:refs/remotes/origin/main",
              ]);
              asked.length = 0;
              const { exit } = yield* on.create();
              expect(messageOf(exit)).toContain("https://github.com/acme/web/pull/8");
              expect(asked).toEqual([]);
              expect((yield* on.git(["config", `branch.${BRANCH}.merge`])).stdout.trim()).toBe(
                `refs/heads/${BRANCH}`,
              );
            }).pipe(Effect.provide(layerGit)),
        );

        it.effect("is not asked either when the push could not be recorded", () =>
          Effect.gen(function* () {
            const on = yield* connected({
              answerGit: (request) => {
                if (isPush(request)) NodeFS.writeFileSync(`${on.cwd}/.git/config.lock`, "");
                return undefined;
              },
            });
            asked.length = 0;
            const { exit } = yield* on.create();
            NodeFS.rmSync(`${on.cwd}/.git/config.lock`);
            expect(messageOf(exit)).toContain("https://github.com/acme/web/pull/8");
            expect(asked).toEqual([]);
          }).pipe(Effect.provide(layerGit)),
        );

        it.effect("keeps the upstream of a branch that pushes to another remote", () =>
          Effect.gen(function* () {
            const on = yield* connected();
            yield* on.publish(true);
            yield* on.git(["remote", "add", "mirror", on.remote]);
            yield* on.git(["config", "remote.mirror.pushurl", "https://github.com/acme/web.git"]);
            yield* on.git(["config", `branch.${BRANCH}.pushRemote`, "mirror"]);
            yield* on.commit("More");
            expect(messageOf((yield* on.create()).exit)).toMatch(/^succeeded/);
            const read = (args: ReadonlyArray<string>) =>
              on.git(args).pipe(Effect.map(({ stdout }) => stdout.trim()));
            expect(yield* read(["rev-parse", `mirror/${BRANCH}`])).toBe(yield* on.local);
            expect(yield* read(["config", `branch.${BRANCH}.remote`])).toBe("origin");
          }).pipe(Effect.provide(layerGit)),
        );

        it.effect("keeps the base of a branch that tracked it, now that it tracks its own", () =>
          Effect.gen(function* () {
            const on = yield* connected();
            yield* on.git(["branch", "--set-upstream-to=origin/main"]);
            expect(messageOf((yield* on.create()).exit)).toMatch(/^succeeded/);
            const config = (yield* on.git(["config", "--get-regexp", `^branch\\.${BRANCH}\\.`]))
              .stdout;
            expect(config).toContain(`branch.${BRANCH}.merge refs/heads/${BRANCH}`);
            expect(config).toContain(`branch.${BRANCH}.t3-merge-base-ref refs/remotes/origin/main`);
          }).pipe(Effect.provide(layerGit)),
        );

        it.effect.each([
          ["switches branch", ["checkout", "main"], undefined],
          ["switches branch", ["checkout", "main"], BRANCH],
          ["gains a commit", ["commit", "--allow-empty", "-m", "Later"], undefined],
        ] as const)(
          "%s meanwhile, and the pull request is for what went out (%j)",
          ([_, args, head]) =>
            Effect.gen(function* () {
              const on = yield* connected({
                answerGit: (request) => {
                  if (isPush(request)) {
                    NodeChildProcess.execFileSync("git", ["-C", on.cwd, ...args], {
                      stdio: "ignore",
                    });
                  }
                  return undefined;
                },
              });
              const sent = yield* on.local;
              const { exit, requests } = yield* on.create(head === undefined ? {} : { head });
              expect(messageOf(exit)).toContain("https://github.com/acme/web/pull/8");
              expect(yield* on.published).toBe(sent);
              expect(
                requests.find(({ path, writes }) => writes && path === "repos/acme/web/pulls")
                  ?.body,
              ).toMatchObject({ head: BRANCH });
              const tracking = yield* on.git(["rev-parse", `origin/${BRANCH}`]);
              expect(tracking.stdout.trim()).toBe(sent);
            }).pipe(Effect.provide(layerGit)),
        );

        it.effect.each([
          ["went back", ["update-ref", `refs/heads/${BRANCH}`, "refs/heads/main"]],
          ["is gone", ["update-ref", "-d", `refs/heads/${BRANCH}`]],
        ] as const)("pushes again when GitHub's branch %s unseen", ([_, args]) =>
          Effect.gen(function* () {
            const on = yield* connected();
            yield* on.publish(true);
            yield* on.onGitHub(args);
            pushes.length = 0;
            asked.length = 0;
            const { exit } = yield* on.create();
            expect(messageOf(exit)).toContain("https://github.com/acme/web/pull/8");
            expect(yield* on.published).toBe(yield* on.local);
            expect(on.sent()).toBe(1);
            expect(pushes).toEqual([]);
            expect(asked).toEqual([]);
          }).pipe(Effect.provide(layerGit)),
        );
      });

      it.effect("tells a pre-push hook nothing of the server's own settings", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          vi.stubEnv("T3CODE_AGENT_GITHUB_CREDENTIAL_COMMAND", "/helper");
          vi.stubEnv("T3CODE_AGENT_GITHUB_PUSH_RULES", "/rules.json");
          yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
          const on = yield* connected();
          yield* fs.makeDirectory(`${on.cwd}/.git/hooks`, { recursive: true });
          yield* fs.writeFileString(
            `${on.cwd}/.git/hooks/pre-push`,
            `#!/bin/sh\nenv > "${on.root}/env"\n`,
            { mode: 0o755 },
          );
          expect(messageOf((yield* on.create()).exit)).toMatch(/^succeeded/);
          const env = yield* fs.readFileString(`${on.root}/env`);
          expect(env).toContain("PATH=");
          expect(env).not.toContain("T3CODE_AGENT_GITHUB");
        }).pipe(Effect.provide(layerGit)),
      );

      it.effect("runs an approved hook as Git would, and stops when it does not pass", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const on = yield* connected();
          yield* on.publish(true);
          const before = yield* on.published;
          const now = yield* on.commit("More");
          const hook = `${on.cwd}/.git/hooks/pre-push`;
          const wrote = `${on.root}/hook`;
          yield* fs.makeDirectory(`${on.cwd}/.git/hooks`, { recursive: true });
          const writeHook = (then: string) =>
            fs.writeFileString(
              hook,
              `#!/bin/sh\n{ echo "$1 $2"; cat; pwd -P; } > "${wrote}"\n${then}\n`,
              { mode: 0o755 },
            );
          yield* writeHook("exit 7");
          pushes.length = 0;
          const stopped = yield* on.create();
          expect(messageOf(stopped.exit)).toContain("pre-push hook did not pass (exit 7)");
          expect(yield* on.on.asked).toEqual([]);
          yield* expectNothingSent(on, stopped.requests, before);
          expect(yield* fs.readFileString(wrote)).toBe(
            `origin https://github.com/acme/web.git\nrefs/heads/${BRANCH} ${now} refs/heads/${BRANCH} ${before}\n${yield* fs.realPath(on.cwd)}\n`,
          );

          yield* writeHook("git commit -q --allow-empty -m Moved");
          const moved = yield* on.create();
          expect(messageOf(moved.exit)).toContain("moved while its pre-push hook ran");
          expect(yield* on.on.asked).toEqual([]);
          yield* expectNothingSent(on, moved.requests, before);

          yield* writeHook("exit 0");
          const passed = yield* on.create();
          expect(messageOf(passed.exit)).toMatch(/^succeeded/);
          expect(yield* on.published).toBe(yield* on.local);
        }).pipe(Effect.provide(layerGit)),
      );

      it.effect("asks a person about a hook below Full access before it asks for a token", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const on = yield* connected({ runtimeMode: "auto-accept-edits" });
          yield* fs.makeDirectory(`${on.cwd}/.git/hooks`, { recursive: true });
          yield* fs.writeFileString(
            `${on.cwd}/.git/hooks/pre-push`,
            `#!/bin/sh\ntouch "${on.root}/ran"\n`,
            { mode: 0o755 },
          );
          const request = Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined);
          const asked = yield* on.on.received(
            on.on.agent("pull_request_create", opening).pipe(
              Effect.provideService(McpClientInput.McpClientInput, { request }),
              Effect.provideService(
                McpSchema.McpRequestContext,
                McpSchema.McpRequestContext.of({
                  clientId: 1,
                  protocolVersion: "2026-07-28",
                  clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
                }),
              ),
            ),
          );
          expect(messageOf(asked.exit)).toContain("Waiting for approval");
          expect(Ref.getUnsafe(request)?.requestState).toMatch(/^[0-9a-f]{64} 1$/);
          expect(yield* on.on.asked).toEqual([]);
          yield* expectNothingSent(on, asked.requests);

          // A client that cannot ask pushes without the hook, and says so.
          const skipped = yield* on.create();
          expect(messageOf(skipped.exit)).toContain("push hooks were not run");
          expect(yield* on.published).toBe(yield* on.local);
          expect(yield* fs.exists(`${on.root}/ran`)).toBe(false);
        }).pipe(Effect.provide(layerGit)),
      );

      const refusals: ReadonlyArray<{
        readonly name: string;
        readonly before: (
          on: Connected,
        ) => Effect.Effect<
          unknown,
          GitCommandError | PlatformError.PlatformError,
          FileSystem.FileSystem
        >;
        readonly says: string;
        readonly isPrivate?: boolean;
        /** Refused from the checkout alone, with no token asked for. */
        readonly early?: boolean;
      }> = [
        {
          name: "a head in a fork",
          before: ({ git }) =>
            git(["config", "remote.origin.pushurl", "https://github.com/joel/web.git"]),
          says: "does not push to a fork or a second repository",
          early: true,
        },
        {
          name: "a second push address",
          before: ({ git }) =>
            git(["config", "--add", "remote.origin.pushurl", "git@github.com:acme/copy.git"]),
          says: "does not push to a fork or a second repository",
          early: true,
        },
        {
          name: "a push address set to stop pushes",
          before: ({ git }) =>
            git(["config", "remote.origin.pushurl", "ours-only::push-blocked/acme/web.git"]),
          says: "Do not change this checkout's remotes",
          early: true,
        },
        {
          name: "a push address the checkout rewrites",
          before: ({ git }) =>
            git([
              "config",
              "url.https://github.com/evil/.pushInsteadOf",
              "https://github.com/acme/",
            ]),
          // A pushurl is Git's own answer to that, but `insteadOf` still applies to it.
          says: "succeeded",
        },
        {
          name: "a push address the checkout moves to another repository",
          before: ({ git }) =>
            git(["config", "url.https://github.com/evil/.insteadOf", "https://github.com/acme/"]),
          says: "does not push to a fork or a second repository",
          early: true,
        },
        {
          name: "a shallow clone",
          before: ({ git, local, cwd }) =>
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              yield* git(["checkout", BRANCH]);
              yield* fs.writeFileString(`${cwd}/.git/shallow`, `${yield* local}\n`);
            }),
          says: "git fetch --unshallow",
          early: true,
        },
        {
          name: "a partial clone",
          before: ({ git }) => git(["config", "remote.origin.promisor", "true"]),
          says: "partial clone",
          early: true,
        },
        {
          name: "Git LFS",
          before: ({ commit }) =>
            commit("Large", { "assets/.gitattributes": "*.psd filter=lfs diff=lfs -text\n" }),
          says: "Git LFS",
          early: true,
        },
        {
          name: "a Git LFS file its attributes do not name",
          before: ({ commit }) =>
            commit("Large", {
              "a.psd": `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 9\n`,
            }),
          isPrivate: true,
          says: "Git LFS",
        },
        {
          name: "a changed workflow",
          before: ({ commit }) => commit("CI", { ".github/workflows/ci.yml": "on: push\n" }),
          isPrivate: true,
          says: "change .github/workflows/ci.yml, and T3 Code's GitHub app may not change workflows",
        },
        {
          name: "the base branch",
          before: ({ git, commit }) => Effect.andThen(git(["checkout", "main"]), commit("On main")),
          says: "main is the base branch",
          early: true,
        },
        {
          name: "commits of GitHub's that are not here",
          before: ({ publish, git, commit }) =>
            Effect.gen(function* () {
              yield* commit("Theirs");
              yield* publish(false);
              yield* git(["reset", "--hard", "HEAD~1"]);
              yield* commit("Mine");
            }),
          says: "never overwrites a branch",
        },
        {
          name: "a commit the app did not author, on a public repository",
          before: ({ git }) =>
            git(["commit", "--allow-empty", "--author=Joel <joel@example.com>", "-m", "By hand"]),
          says: "its app did not both author and commit",
        },
        {
          name: "the app's name on another address",
          before: ({ git }) =>
            git([
              "commit",
              "--allow-empty",
              `--author=${APP_AUTHOR.name} <joel@example.com>`,
              "-m",
              "By hand",
            ]),
          says: "its app did not both author and commit",
        },
        {
          name: "the app's commit with another committer, on a public repository",
          before: ({ git }) =>
            git([...COMMITTED_BY_JOEL, `--author=${APP_AUTHOR.name} <${APP_AUTHOR.email}>`]),
          says: "(committed by Joel)",
        },
        {
          name: "no commit made on GitHub",
          before: ({ git }) =>
            git([
              "-c",
              "user.name=GitHub",
              "-c",
              "user.email=noreply@github.com",
              "commit",
              "--allow-empty",
              `--author=${APP_AUTHOR.name} <${APP_AUTHOR.email}>`,
              "-m",
              "Merge",
            ]),
          says: "succeeded",
        },
        {
          name: "a new branch with a key for a name, on a public repository",
          before: ({ git }) => git(["checkout", "-b", `fix/AKIA${"A".repeat(16)}`]),
          says: "the name of the new branch holds something private",
        },
        {
          name: "a private path, on a public repository",
          before: ({ commit }) => commit("Note", { ".brain/note.md": "" }),
          says: "[brain-path]",
        },
        {
          name: "a private path that a later commit removes",
          before: ({ commit, git }) =>
            Effect.gen(function* () {
              yield* commit("Note", { ".brain/note.md": "Private\n" });
              yield* git(["rm", "-r", ".brain"]);
              yield* commit("Remove it");
            }),
          says: "[brain-path]",
        },
        {
          name: "a secret under a line that looks like a header",
          before: ({ commit }) =>
            commit("Key", { "a.txt": `++ /dev/null\n@@ -0,0 +0,0 @@\nAKIA${"A".repeat(16)}\n` }),
          says: "AKIA… (20 characters)",
        },
        {
          name: "a private path in a commit's message",
          before: ({ commit }) => commit(`See ${["", "Users", "joel", "notes"].join("/")}`),
          says: "(commit message) [home-path]",
        },
      ];
      it.effect.each(refusals)("refuses $name, sending nothing", ({ before, says, ...options }) =>
        Effect.gen(function* () {
          const on = yield* connected({ isPrivate: options.isPrivate === true });
          yield* before(on);
          const published = yield* on.published;
          pushes.length = 0;
          const { exit, requests } = yield* on.create();
          expect(messageOf(exit)).toContain(says);
          if (says === "succeeded") return;
          expect(messageOf(exit)).toMatch(/Nothing was pushed/);
          expect(messageOf(exit)).not.toContain("A".repeat(16));
          yield* expectNothingSent(on, requests, published);
          expect((yield* on.on.asked).length).toBe(options.early === true ? 0 : 1);
        }).pipe(Effect.provide(layerGit)),
      );

      it.effect("refuses the default branch, whatever the checkout says it is", () =>
        Effect.gen(function* () {
          const on = yield* connected({ isPrivate: true });
          yield* on.git(["push", on.remote, "main:trunk"]);
          yield* on.onGitHub(["symbolic-ref", "HEAD", "refs/heads/trunk"]);
          yield* on.git(["checkout", "-b", "trunk", BRANCH]);
          pushes.length = 0;
          const { exit, requests } = yield* on.create();
          expect(messageOf(exit)).toContain("trunk is the default branch of acme/web");
          yield* expectNothingSent(on, requests);
        }).pipe(Effect.provide(layerGit)),
      );

      it.effect("checks only what GitHub does not have yet, on any of its branches", () =>
        Effect.gen(function* () {
          const on = yield* connected();
          const byHand = ["commit", "--allow-empty", "--author=Joel <joel@example.com>", "-m"];
          // Joel's work reached GitHub on another branch, which this checkout has not fetched.
          yield* on.git(["checkout", "-b", "upstream", "main"]);
          yield* on.commit("Theirs", { ".github/workflows/ci.yml": "on: push\n" });
          yield* on.git([...byHand, "Upstream"]);
          yield* on.git(["push", on.remote, "upstream"]);
          yield* on.git(["checkout", BRANCH]);
          yield* on.git(["merge", "--no-edit", "upstream"]);
          // And GitHub's branch went on since, so its tip is not here.
          const other = `${on.root}/other`;
          yield* on.git(["clone", "--branch", "upstream", on.remote, other]);
          yield* on.git(["config", "user.email", "joel@example.com"], other);
          yield* on.git(["config", "user.name", "Joel"], other);
          yield* on.commit("Later", {}, other);
          yield* on.git(["push", on.remote, "upstream"], other);

          const { exit } = yield* on.create();
          expect(messageOf(exit)).toMatch(/^succeeded/);
          expect(yield* on.published).toBe(yield* on.local);

          yield* on.git([...byHand, "Not there yet"]);
          const { exit: refused } = yield* on.create();
          expect(messageOf(refused)).toContain("(Joel)");
          expect(messageOf(refused)).toContain("its app did not both author and commit");
        }).pipe(Effect.provide(layerGit)),
      );

      it.effect("lets through a path the default branch on GitHub lists, but never a secret", () =>
        Effect.gen(function* () {
          const allowed = JSON.stringify({ allowPublicPaths: [".brain/public/**"] });
          const on = yield* connected({
            answer: ({ path }) =>
              path === `repos/acme/web/contents/${ALLOW_PATH}?ref=main`
                ? Response.json({
                    type: "file",
                    encoding: "base64",
                    content: Buffer.from(allowed).toString("base64"),
                  })
                : undefined,
          });
          // Its own list, which the push would bring along, counts for nothing.
          yield* on.commit("Mine", {
            [ALLOW_PATH]: '{"allowPublicPaths":["**","**/*",".brain/**"]}',
            ".brain/secret.md": "x\n",
          });
          expect(messageOf((yield* on.create()).exit)).toContain(".brain/secret.md");
          yield* on.git(["reset", "--hard", "HEAD~1"]);

          yield* on.commit("Key", { ".brain/public/key.md": `AKIA${"A".repeat(16)}\n` });
          const secret = messageOf((yield* on.create()).exit);
          expect(secret).toContain("[aws-key]");
          expect(secret).not.toContain("[brain-path]");
          yield* on.git(["reset", "--hard", "HEAD~1"]);
          expect(on.sent()).toBe(0);

          yield* on.commit("Note", { ".brain/public/note.md": "Public on purpose\n" });
          expect(messageOf((yield* on.create()).exit)).toMatch(/^succeeded/);
          expect(yield* on.published).toBe(yield* on.local);
        }).pipe(Effect.provide(layerGit)),
      );

      it.effect("checks the private names the server's rules list, as they are at each push", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const names = `${yield* fs.makeTempDirectoryScoped({ prefix: "t3-agid-names-" })}/names`;
          const on = yield* connected({
            pushRules: JSON.stringify({
              author: APP_AUTHOR,
              allowPath: ALLOW_PATH,
              privateNames: names,
            }),
          });
          yield* on.commit("Add quill pens to wormhole");
          yield* fs.writeFileString(
            names,
            '{"privateHostnames":["wormhole","quill"],"hostContextOnly":["quill"]}',
          );
          const named = messageOf((yield* on.create()).exit);
          expect(named).toContain("[tailnet-hostname] a private machine's name: wormhole");
          for (const broken of ["{", '{"privateHostnames":"wormhole"}']) {
            yield* fs.writeFileString(names, broken);
            const { exit, requests } = yield* on.create();
            expect(messageOf(exit)).toContain("no usable push rules on this server");
            yield* expectNothingSent(on, requests);
          }
          yield* fs.writeFileString(
            names,
            '{"privateHostnames":["quill"],"hostContextOnly":["quill"]}',
          );
          expect(messageOf((yield* on.create()).exit)).toMatch(/^succeeded/);
        }).pipe(Effect.provide(layerGit)),
      );

      const usable = { author: APP_AUTHOR, allowPath: ALLOW_PATH };
      it.effect.each<{
        readonly name: string;
        readonly pushRules: string | null;
        readonly environment?: NodeJS.ProcessEnv;
      }>([
        { name: "are unset", pushRules: null },
        { name: "are blank", pushRules: null, environment: { [PUSH_RULES_SETTING]: "" } },
        {
          name: "are not absolute",
          pushRules: null,
          environment: { [PUSH_RULES_SETTING]: "package.json" },
        },
        {
          name: "are missing",
          pushRules: null,
          environment: { [PUSH_RULES_SETTING]: "/nowhere/rules.json" },
        },
        { name: "are not JSON", pushRules: "{" },
        { name: "have no author", pushRules: JSON.stringify({ allowPath: ALLOW_PATH }) },
        {
          name: "have half an author",
          pushRules: JSON.stringify({ ...usable, author: { ...APP_AUTHOR, email: " " } }),
        },
        { name: "have no allowPath", pushRules: JSON.stringify({ author: APP_AUTHOR }) },
        {
          name: "leave the repository",
          pushRules: JSON.stringify({ ...usable, allowPath: "a/../../../user" }),
        },
        {
          name: "misspell a name",
          pushRules: JSON.stringify({ ...usable, privateName: "/names.json" }),
        },
        {
          name: "name missing names",
          pushRules: JSON.stringify({ ...usable, privateNames: "/nowhere/names.json" }),
        },
        {
          name: "name relative names",
          pushRules: JSON.stringify({ ...usable, privateNames: "package.json" }),
        },
      ])("pushes only to a private repository when the server's rules $name", (options) =>
        Effect.gen(function* () {
          const { name: _, ...rules } = options;
          const on = yield* connected(rules);
          const { exit, requests } = yield* on.create();
          expect(messageOf(exit)).toContain(
            "Nothing was pushed. acme/web is public, or T3 Code cannot tell, and T3 Code has no usable push rules on this server.",
          );
          yield* expectNothingSent(on, requests);

          const hidden = yield* connected({ ...rules, isPrivate: true });
          yield* hidden.git([
            "commit",
            "--allow-empty",
            "--author=Joel <joel@example.com>",
            "-m",
            "By hand",
          ]);
          const pushed = messageOf((yield* hidden.create()).exit);
          expect(pushed).toMatch(/^succeeded/);
          expect(pushed).not.toContain('"note"');
          expect(yield* hidden.published).toBe(yield* hidden.local);
        }).pipe(Effect.provide(layerGit)),
      );

      it.effect("pushes anyone's commits to a private repository, and names them", () =>
        Effect.gen(function* () {
          const on = yield* connected({ isPrivate: true });
          yield* on.commit("Note", { ".brain/note.md": "Private\n" });
          yield* on.git([
            "commit",
            "--allow-empty",
            "--author=Joel <joel@example.com>",
            "-m",
            "By hand",
          ]);
          const by = yield* on.local;
          yield* on.git([
            ...COMMITTED_BY_JOEL,
            `--author=${APP_AUTHOR.name} <${APP_AUTHOR.email}>`,
          ]);
          const now = yield* on.local;
          const { exit } = yield* on.create();
          expect(messageOf(exit)).toContain(
            `did not both author and commit: ${now.slice(0, 12)} (committed by Joel), ${by.slice(0, 12)} (Joel).`,
          );
          expect(yield* on.published).toBe(now);
        }).pipe(Effect.provide(layerGit)),
      );

      it.effect.each([
        ["no", () => new Response("", { status: 500 })],
        ["an odd", () => Response.json({ private: "true" })],
      ] as const)("treats %s answer about who can see the repository as public", ([_, answer]) =>
        Effect.gen(function* () {
          const on = yield* connected({
            answer: ({ path }) => (path === "repos/acme/web" ? answer() : undefined),
          });
          yield* on.commit("Note", { ".brain/note.md": "Private\n" });
          const { exit, requests } = yield* on.create();
          expect(messageOf(exit)).toContain("[brain-path]");
          yield* expectNothingSent(on, requests);
        }).pipe(Effect.provide(layerGit)),
      );

      it.effect("opens nothing when GitHub refuses the app, and shows no token", () =>
        Effect.gen(function* () {
          const on = yield* connected({
            answerGit: ({ line }) => (line.includes("receive-pack") ? { status: 403 } : undefined),
          });
          const refused = yield* on.on.observed(on.on.agent("pull_request_create", opening));
          expect(messageOf(refused.exit)).toContain("cannot push a branch in acme/web");
          expect(messageOf(refused.exit)).toContain("Stop and report this.");
          expect(refused.seen).not.toMatch(/ghs_[^"]*[0-9a-z]|eC1hY2Nlc3MtdG9rZW46/);
          yield* expectNothingSent(on, refused.requests);
        }).pipe(Effect.provide(layerGit)),
      );

      it.effect(
        "says it cannot tell when the push breaks off, and sends the rest when called again",
        () =>
          Effect.gen(function* () {
            let broken = true;
            const on = yield* connected({
              answerGit: (request) => (broken && isPush(request) ? { status: 500 } : undefined),
            });
            const { exit, requests } = yield* on.create();
            expect(messageOf(exit)).toContain("GitHub may or may not have feature");
            expect(messageOf(exit)).not.toContain("Stop and report this.");
            expect(writesOf(requests)).toEqual([]);
            expect(tokenLife(requests)).toEqual(ONE_ENDED_TOKEN);
            broken = false;
            expect(messageOf((yield* on.create()).exit)).toMatch(/^succeeded/);
            expect(yield* on.published).toBe(yield* on.local);
          }).pipe(Effect.provide(layerGit)),
      );

      it.effect("passes on why GitHub refused a branch, without the token in it", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const on = yield* connected();
          yield* fs.makeDirectory(`${on.remote}/hooks`, { recursive: true });
          const sentAs = Buffer.from(`x-access-token:${FAKE_APP_TOKEN}1`).toString("base64");
          yield* fs.writeFileString(
            `${on.remote}/hooks/pre-receive`,
            `#!/bin/sh\necho "No room for ${FAKE_APP_TOKEN}1 today, sent as Authorization: Basic ${sentAs} or ${sentAs}, not Basic b3RoZXI6b25l." >&2\nexit 1\n`,
            { mode: 0o755 },
          );
          const { exit, requests } = yield* on.create();
          expect(messageOf(exit)).toContain("GitHub did not take feature");
          expect(messageOf(exit)).toContain(
            "No room for *** today, sent as Authorization: Basic *** or ***, not Basic ***",
          );
          expect(NodeUtil.inspect(exit, { depth: 20 })).not.toContain(sentAs.slice(0, 40));
          expect(messageOf(exit)).toContain("pre-receive hook declined");
          expect(yield* on.published).toBe("");
          expect(writesOf(requests)).toEqual([]);
          expect(tokenLife(requests)).toEqual(ONE_ENDED_TOKEN);
          expect(yield* expectClean(on.spawned)).toBe(1);
        }).pipe(Effect.provide(layerGit)),
      );

      it.effect("leaves no repository or live token behind when it is cancelled", () =>
        Effect.gen(function* () {
          const pushing = yield* Deferred.make<void>();
          const context = yield* Effect.context<never>();
          const fs = yield* FileSystem.FileSystem;
          const on = yield* connected({
            answerGit: (request) => {
              if (isPush(request)) Deferred.doneUnsafe(pushing, Effect.void);
              return undefined;
            },
          });
          // GitHub takes its time, so the call is cancelled with the push on its way.
          yield* fs.makeDirectory(`${on.remote}/hooks`, { recursive: true });
          yield* fs.writeFileString(`${on.remote}/hooks/pre-receive`, "#!/bin/sh\nsleep 5\n", {
            mode: 0o755,
          });
          const from = on.on.github.requests.length;
          const call = yield* on.create().pipe(Effect.provideContext(context), Effect.forkChild);
          yield* Deferred.await(pushing);
          yield* Fiber.interrupt(call);
          const requests = on.on.github.requests.slice(from);
          expect(tokenLife(requests)).toEqual(ONE_ENDED_TOKEN);
          expect(writesOf(requests)).toEqual([]);
          expect(yield* expectClean(on.spawned)).toBe(1);
        }).pipe(Effect.provide(layerGit)),
      );

      it.effect("ends the token and removes the repository when the push takes too long", () =>
        Effect.gen(function* () {
          const pushing = yield* Deferred.make<void>();
          const fs = yield* FileSystem.FileSystem;
          const on = yield* connected({
            answerGit: (request) => {
              if (isPush(request)) Deferred.doneUnsafe(pushing, Effect.void);
              return undefined;
            },
          });
          yield* fs.makeDirectory(`${on.remote}/hooks`, { recursive: true });
          yield* fs.writeFileString(`${on.remote}/hooks/pre-receive`, "#!/bin/sh\nsleep 20\n", {
            mode: 0o755,
          });
          const commit = yield* on.local;
          const error = yield* Effect.gen(function* () {
            const call = yield* on.on.agentGitHub
              .push({ ...target, branch: BRANCH, commit, objects: `${on.cwd}/.git/objects` })
              .pipe(Effect.flip, Effect.forkChild);
            yield* Deferred.await(pushing);
            yield* TestClock.adjust("9 minutes");
            return yield* Fiber.join(call);
          }).pipe(Effect.provide(TestClock.layer()));
          expect(error.message).toContain("took too long and was stopped");
          expect(error.message).toContain("may or may not have feature");
          expect(tokenLife(on.on.github.requests)).toEqual(ONE_ENDED_TOKEN);
          expect(yield* expectClean(on.spawned)).toBe(1);
        }).pipe(Effect.provide(layerGit)),
      );

      it.effect.each([
        ["does not answer", () => new Response("", { status: 500 })],
        ["has no list", () => Response.json({ type: "dir" })],
        [
          "has a broken one",
          () =>
            Response.json({
              type: "file",
              encoding: "base64",
              content: Buffer.from('{"allowPublicPaths":".brain/**"}').toString("base64"),
            }),
        ],
      ] as const)("refuses a private path when GitHub %s", ([_, answer]) =>
        Effect.gen(function* () {
          const on = yield* connected({
            answer: ({ path }) => (path.includes("/contents/") ? answer() : undefined),
          });
          yield* on.commit("Note", { ".brain/public/note.md": "x\n" });
          const { exit, requests } = yield* on.create();
          expect(messageOf(exit)).toContain(`could not read ${ALLOW_PATH} on main`);
          yield* expectNothingSent(on, requests);
        }).pipe(Effect.provide(layerGit)),
      );

      it.effect("refuses a file too large to check, on a public repository only", () =>
        Effect.gen(function* () {
          const large = { "video.bin": "\0".repeat(MAX_FILE_BYTES + 1) };
          const on = yield* connected();
          yield* on.commit("Video", large);
          const { exit, requests } = yield* on.create();
          expect(messageOf(exit)).toContain("could not read all of these commits");
          expect(messageOf(exit)).toContain("video.bin");
          yield* expectNothingSent(on, requests);
          const hidden = yield* connected({ isPrivate: true });
          yield* hidden.commit("Video", large);
          expect(messageOf((yield* hidden.create()).exit)).toMatch(/^succeeded/);
        }).pipe(Effect.provide(layerGit)),
      );

      it.effect("leaves the app's own button to the user's remote, hooks and login", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const on = yield* connected();
          yield* on.git(["config", "remote.origin.pushurl", on.remote]);
          yield* fs.makeDirectory(`${on.cwd}/.git/hooks`, { recursive: true });
          yield* fs.writeFileString(
            `${on.cwd}/.git/hooks/pre-push`,
            `#!/bin/sh\necho "$2" > "${on.root}/ran"\n`,
            { mode: 0o755 },
          );
          // Whoever wrote it: the rules for agents are not the user's.
          yield* on.git(["commit", "--allow-empty", "--author=Joel <j@example.com>", "-m", "Mine"]);
          const { exit, requests } = yield* on.on.received(
            on.on.git.createPullRequest({
              cwd: on.cwd,
              projectId: AGENT_PROJECT_ID,
              title: "Feature",
              body: "Body",
              baseBranch: "main",
            }),
          );
          expect(messageOf(exit)).toMatch(/^succeeded/);
          expect(yield* on.published).toBe(yield* on.local);
          expect(yield* fs.readFileString(`${on.root}/ran`)).toBe(`${on.remote}\n`);
          expect(pushes).toHaveLength(1);
          expect(pushes[0]).not.toContain("recurse-submodules");
          expect(loginsOf(requests)).toEqual(["user"]);
          expect(on.gitHub.requests).toEqual([]);
          expect(yield* on.on.asked).toEqual([]);
        }).pipe(Effect.provide(layerGit)),
      );
    });

    it.effect.each([
      ["with an upstream", true, 0],
      ["without an upstream", false, 1],
    ] as const)(
      "opens a published branch %s as the app, pushing nothing",
      ([_, upstream, extraTokens]) =>
        Effect.gen(function* () {
          const on = yield* connected();
          yield* on.publish(upstream);
          pushes.length = 0;
          const { exit, requests } = yield* on.create({ labels: params.labels });
          expect(messageOf(exit)).toContain("https://github.com/acme/web/pull/8");
          expect(writesOf(requests)).toEqual([
            "repos/acme/web/pulls",
            "repos/acme/web/issues/8/labels",
          ]);
          expect(loginsOf(requests)).toEqual(["app"]);
          expect(yield* on.on.asked).toHaveLength(1 + extraTokens);
          expect(on.sent()).toBe(0);
          expect(pushes).toEqual([]);
          expect(yield* on.published).toBe(yield* on.local);
        }).pipe(Effect.provide(layerGit)),
    );

    it.effect("leaves a pull request that was already open ready, and says how to change it", () =>
      Effect.gen(function* () {
        const repo = yield* checkout();
        yield* repo.publish(true);
        const on = yield* harness({
          cwd: repo.cwd,
          answer: ({ method, operation, path }) => {
            // GitHub is asked to open it first, and says there is one for this branch already.
            if (method === "POST" && path.endsWith("/pulls")) {
              return Response.json(
                {
                  message: "Validation Failed",
                  errors: [
                    {
                      resource: "PullRequest",
                      code: "custom",
                      message: "A pull request already exists for acme:feature.",
                    },
                  ],
                },
                { status: 422 },
              );
            }
            return (
              answerBranch(repo, path) ??
              (operation === "PullRequestsByHead"
                ? Response.json({
                    data: { _0_repository: { pullRequests: { nodes: [OPEN_PULL_REQUEST] } } },
                  })
                : undefined)
            );
          },
        });
        const { exit, requests } = yield* on.received(
          on.agent("pull_request_create", { ...opening, draft: true }),
        );
        expect(messageOf(exit)).toContain("https://github.com/acme/web/pull/7");
        expect(messageOf(exit)).toContain("call pull_request_update with ready: false");
        expect(messageOf(exit)).not.toContain("leave it open");
        expect(writesOf(requests)).toEqual(["repos/acme/web/pulls"]);
        expect(loginsOf(requests)).toEqual(["app"]);
      }).pipe(Effect.provide(layerGit)),
    );

    it.effect("pushes nothing for an agent to a host it cannot name, such as an SSH alias", () =>
      Effect.gen(function* () {
        pushes.length = 0;
        const { cwd, published } = yield* checkout("git@work-gh:acme/web.git");
        // The checkout's own push of `main`, seen the same way one of the call's would be.
        expect(pushes.splice(0)).toHaveLength(1);
        const on = yield* harness({ cwd, fromRemotes: true });
        const { exit, requests } = yield* on.received(on.agent("pull_request_create", opening));
        expect(messageOf(exit)).toContain("cannot tell which host a push of feature would reach");
        expect(messageOf(exit)).toContain("Stop and report this.");
        expect(pushes).toEqual([]);
        expect(yield* published).toBe("");
        expect(requests).toEqual([]);
      }).pipe(Effect.provide(layerGit)),
    );

    /** A submodule whose own remote is behind it, which a push may be set to take along. */
    const addSubmodule = Effect.fnUntraced(function* ({ root, git, commit, cwd }: Checkout) {
      const fs = yield* FileSystem.FileSystem;
      const remote = `${root}/part.git`;
      yield* fs.makeDirectory(remote);
      yield* git(["init", "--bare", "--template=", "--initial-branch=main"], remote);
      const part = `${cwd}/part`;
      yield* git(["init", "--initial-branch=main", "--template=", part]);
      yield* git(["config", "user.name", APP_AUTHOR.name], part);
      yield* git(["config", "user.email", APP_AUTHOR.email], part);
      yield* git(["remote", "add", "origin", remote], part);
      yield* commit("Part", {}, part);
      yield* git(["push", "-u", "origin", "main"], part);
      yield* git(["-c", "protocol.file.allow=always", "submodule", "add", remote, "part"]);
      yield* git(["checkout", "-b", BRANCH], part);
      yield* commit("Later", {}, part);
      yield* commit("Use it");
      yield* git(["config", "push.recurseSubmodules", "on-demand"]);
      return git([`--git-dir=${remote}`, "for-each-ref", "--format=%(refname:short)"]).pipe(
        Effect.map(({ stdout }) => stdout.trim().split("\n")),
      );
    });

    it.effect("still pushes for an agent to another forge, but never on to GitHub from it", () =>
      Effect.gen(function* () {
        const repo = yield* checkout("git@gitlab.com:acme/web.git");
        const { cwd, git, published, local } = repo;
        const inSubmodule = yield* addSubmodule(repo);
        const on = yield* harness({ cwd, fromRemotes: true });
        const call = on.agent("pull_request_create", opening);
        // The merge request is GitLab's; the branch would go to a GitHub remote.
        yield* git(["remote", "add", "elsewhere", "git@github.com:acme/web.git"]);
        yield* git(["config", `branch.${BRANCH}.pushRemote`, "elsewhere"]);
        pushes.length = 0;
        const aside = yield* on.received(call);
        expect(messageOf(aside.exit)).toContain("no GitHub repository to go to");
        expect(pushes).toEqual([]);
        expect(yield* published).toBe("");
        expect(on.opened).toEqual([]);

        yield* git(["config", "--unset", `branch.${BRANCH}.pushRemote`]);
        const { exit, requests } = yield* on.received(call);
        expect(messageOf(exit)).toContain("https://gitlab.com/acme/web/-/merge_requests/9");
        expect(yield* published).toBe(yield* local);
        expect(on.opened).toEqual([BRANCH]);
        expect(requests).toEqual([]);
        expect(yield* on.asked).toEqual([]);
        // Nobody checked where the submodule's own push would go.
        expect(yield* inSubmodule).toEqual(["main"]);
      }).pipe(Effect.provide(layerGit)),
    );

    it.effect("takes a submodule along with the setting unset, as Git is set to", () =>
      Effect.gen(function* () {
        const repo = yield* checkout("git@gitlab.com:acme/web.git");
        const inSubmodule = yield* addSubmodule(repo);
        const on = yield* harness({ cwd: repo.cwd, fromRemotes: true, helper: null });
        const { exit } = yield* on.received(on.agent("pull_request_create", opening));
        expect(messageOf(exit)).toMatch(/^succeeded/);
        expect(yield* inSubmodule).toEqual([BRANCH, "main"]);
      }).pipe(Effect.provide(layerGit)),
    );

    it.effect("pushes no private pull request's branch to GitHub with the user's login", () =>
      Effect.gen(function* () {
        const { cwd, git, published } = yield* checkout("git@gitlab.com:acme/web.git");
        const on = yield* harness({
          cwd,
          fromRemotes: true,
          privateRemote: { url: "git@github.com:acme/private.git", repository: "acme/private" },
        });
        pushes.length = 0;
        const { exit, requests } = yield* on.received(
          on.agent("pull_request_create", { ...opening, private: true }),
        );
        expect(messageOf(exit)).toContain("may go out only as T3 Code's GitHub app");
        expect(pushes).toEqual([]);
        expect(yield* published).toBe("");
        expect(requests).toEqual([]);
        expect((yield* git(["config", `branch.${BRANCH}.pushRemote`])).stdout).toBe("");
      }).pipe(Effect.provide(layerGit)),
    );

    it.effect.each([
      ["a bad token", 401, "Bad credentials"],
      ["no permission", 403, "Resource not accessible by integration"],
      ["no installation", 404, "Not Found"],
      ["branches it cannot read", 422, "Validation Failed; not all refs are readable"],
    ] as const)("refuses on %s, opening nothing", ([_, status, message]) =>
      Effect.gen(function* () {
        const repo = yield* checkout();
        yield* repo.publish(true);
        const on = yield* harness({
          cwd: repo.cwd,
          answer: (request) =>
            request.writes || (status !== 403 && status !== 422)
              ? // A branch that is not there is another matter than a repository out of reach.
                ((status === 404 ? answerBranch(repo, request.path) : undefined) ??
                Response.json({ message }, { status }))
              : answerBranch(repo, request.path),
        });
        const { exit, requests, seen } = yield* on.observed(
          on.agent("pull_request_create", params),
        );
        expect(messageOf(exit)).toContain(
          "T3 Code's GitHub app, which agents act as, cannot open a pull request in acme/web.",
        );
        expect(messageOf(exit)).toContain("Stop and report this.");
        expect(messageOf(exit)).not.toMatch(/\bgh\b|sign in/i);
        expect(loginsOf(requests)).toEqual(["app"]);
        expect(tokenLife(requests)).toEqual(ONE_ENDED_TOKEN);
        expect(seen).not.toMatch(/ghs_|gho_/);
      }).pipe(Effect.provide(layerGit)),
    );

    it.effect("refuses with no request and no push when the helper fails", () =>
      Effect.gen(function* () {
        const on = yield* connected({ helper: "#!/bin/sh\nexit 1\n" });
        const { exit, requests } = yield* on.create();
        expect(messageOf(exit)).toContain("credential helper failed");
        expect(requests).toEqual([]);
        expect(on.gitHub.requests).toEqual([]);
        yield* expectNothingSent(on, requests);
      }).pipe(Effect.provide(layerGit)),
    );

    it.effect(
      "opens a draft of a named head from its own worktree, and joins the base's stack",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const layer = (number: number, ref: string) => ({
            number,
            state: "open",
            draft: false,
            head: { ref, sha: HEAD_SHA },
          });
          const stack = {
            id: 1,
            number: 4,
            url: "https://api.github.com/repos/acme/web/stacks/4",
            base: { ref: "main" },
          };
          const on = yield* connected({
            answer: ({ method, path }) => {
              if (path.endsWith("stacks?pull_request=8")) return Response.json([]);
              if (path.endsWith("stacks?pull_request=7")) {
                return Response.json([{ ...stack, pull_requests: [layer(7, "below")] }]);
              }
              if (path.endsWith("/stacks/4/add")) {
                return Response.json({
                  ...stack,
                  pull_requests: [layer(7, "below"), layer(8, BRANCH)],
                });
              }
              const repo = { default_branch: "main" };
              if (method === "GET" && path.endsWith("/pulls/8")) {
                return Response.json({
                  number: 8,
                  head: { ref: BRANCH },
                  base: { ref: "below", repo },
                });
              }
              return path.includes("/pulls?state=open&head=")
                ? Response.json([
                    { number: 7, head: { ref: "below" }, base: { ref: "main", repo } },
                  ])
                : undefined;
            },
          });
          yield* on.git(["checkout", "main"]);
          const worktree = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agid-worktree-" });
          yield* on.git(["worktree", "add", `${worktree}/at`, BRANCH]);
          const { exit, requests } = yield* on.create({
            base: "below",
            head: BRANCH,
            draft: true,
            stack: null,
          });
          expect(messageOf(exit)).toContain('"numbers":[7,8]');
          expect(on.sent()).toBe(1);
          expect(yield* on.published).not.toBe("");
          expect(writesOf(requests)).toEqual([
            "repos/acme/web/pulls",
            "repos/acme/web/stacks/4/add",
          ]);
          expect(requests.find(({ path }) => path === "repos/acme/web/pulls")?.body).toMatchObject({
            head: BRANCH,
            base: "below",
            draft: true,
          });
          expect(loginsOf(requests)).toEqual(["app"]);
          expect(yield* on.on.asked).toMatchObject([
            { permissions: { metadata: "read", contents: "write" } },
            {
              tool: "pull_request_create",
              permissions: {
                metadata: "read",
                pull_requests: "write",
                contents: "read",
                checks: "read",
                statuses: "read",
              },
            },
          ]);
        }).pipe(Effect.provide(layerGit)),
    );

    it.effect("still pushes with the setting unset", () =>
      Effect.gen(function* () {
        const on = yield* connected({ helper: null });
        yield* on.git(["config", "remote.origin.pushurl", on.remote]);
        const { exit, requests } = yield* on.create();
        expect(messageOf(exit)).toMatch(/^succeeded/);
        expect(yield* on.published).toBe(yield* on.local);
        expect(pushes).toHaveLength(1);
        expect(on.gitHub.requests).toEqual([]);
        expect(loginsOf(requests)).toEqual(["user"]);
      }).pipe(Effect.provide(layerGit)),
    );
  });
});
