import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { PullRequestAction } from "@t3tools/contracts/pullRequest";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import {
  AGENT_PROJECT_ID,
  type AgentGitHubHarnessOptions,
  loginsOf,
  makeAgentGitHubHarness,
  messageOf,
  ONE_ENDED_TOKEN,
  tokenLife,
  writesOf,
} from "../../testkit/AgentGitHubHarness.ts";
import { StepReferences } from "./runReferences.ts";
import * as WorkflowForge from "./WorkflowForge.ts";

const pullRequest = {
  projectId: AGENT_PROJECT_ID,
  host: "github.com",
  repository: "acme/web",
  number: 7,
};
const issue = {
  projectId: AGENT_PROJECT_ID,
  tracker: IssueTrackerKind.make("github"),
  host: "github.com",
  scope: "acme/web",
  key: "3",
};

const harness = Effect.fn("workflowForgeHarness")(function* (
  options: AgentGitHubHarnessOptions = {},
) {
  const base = yield* makeAgentGitHubHarness(options);
  const forge = yield* WorkflowForge.WorkflowForge.pipe(
    Effect.provide(
      WorkflowForge.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            base.layerIssues,
            base.layerPullRequests,
            base.layerProjects,
            base.layerAgentGitHub,
          ),
        ),
      ),
    ),
  );
  /** A forge call as a step makes it. */
  const step = <A, E>(
    use: (forge: WorkflowForge.WorkflowForge["Service"]) => Effect.Effect<A, E>,
  ) =>
    base.received(
      use(forge).pipe(
        Effect.provideContext(Context.make(StepReferences, { note: () => Effect.void })),
      ),
    );
  return { ...base, step };
});

type Forge = WorkflowForge.WorkflowForge["Service"];
const acts = (action: PullRequestAction) => (forge: Forge) =>
  forge.pullRequests.act(pullRequest, action);
const CASES: ReadonlyArray<{
  readonly name: string;
  readonly tool: string;
  readonly use: (forge: Forge) => Effect.Effect<unknown, WorkflowForge.WorkflowForgeError>;
  readonly writes: ReadonlyArray<string>;
}> = [
  {
    name: "comments on an issue",
    tool: "workflow.issue.comment",
    use: (forge) => forge.issues.comment(issue, "Hi"),
    writes: ["repos/acme/web/issues/3/comments"],
  },
  {
    name: "files an issue",
    tool: "workflow.issue.create",
    use: (forge) => forge.issues.create({ project: AGENT_PROJECT_ID, title: "Broken" }),
    writes: ["repos/acme/web/issues"],
  },
  {
    name: "changes an issue's state",
    tool: "workflow.issue.set_state",
    use: (forge) => forge.issues.setState(issue, "Completed"),
    writes: ["repos/acme/web/issues/3"],
  },
  {
    name: "comments on a pull request",
    tool: "workflow.pull_request.comment",
    use: (forge) => forge.pullRequests.comment(pullRequest, "Hi"),
    writes: ["AddComment"],
  },
  ...(
    [
      ["merge", "MergePullRequest"],
      ["enable-auto-merge", "EnablePullRequestAutoMerge"],
      ["disable-auto-merge", "DisablePullRequestAutoMerge"],
      ["close", "ClosePullRequest"],
      ["reopen", "ReopenPullRequest"],
      ["ready", "MarkPullRequestReadyForReview"],
      ["draft", "ConvertPullRequestToDraft"],
      ["update-branch", "UpdatePullRequestBranch"],
      ["revert", "RevertPullRequest"],
      ["delete-branch", "DeletePullRequestBranch"],
    ] as const
  ).map(([action, write]) => ({
    name: `runs ${action}`,
    tool: "workflow.pull_request.act",
    use: acts(action),
    writes: [write],
  })),
];

const layerTest = NodeServices.layer;

it.layer(layerTest, { excludeTestServices: true })("a workflow on GitHub", (it) => {
  it.effect.each(CASES)("$name as the app", ({ tool, use, writes }) =>
    Effect.gen(function* () {
      const on = yield* harness({
        // Behind its base, or there would be nothing to update.
        answer: (request) => behind(request.operation),
      });
      const { exit, requests } = yield* on.step(use);
      expect(messageOf(exit)).toMatch(/^succeeded/);
      expect(writesOf(requests)).toEqual(writes);
      expect(loginsOf(requests)).toEqual(["app"]);
      expect(tokenLife(requests)).toEqual(ONE_ENDED_TOKEN);
      expect(yield* on.asked).toMatchObject([{ tool, repository: "acme/web" }]);
    }),
  );

  it.effect.each(CASES)("$name as before with the setting unset", ({ use, writes }) =>
    Effect.gen(function* () {
      const on = yield* harness({
        helper: null,
        answer: (request) => behind(request.operation),
      });
      const { exit, requests } = yield* on.step(use);
      expect(messageOf(exit)).toMatch(/^succeeded/);
      expect(writesOf(requests)).toEqual(writes);
      expect(loginsOf(requests)).toEqual(["user"]);
    }),
  );

  it.effect.each(CASES)("is refused, never the user, when it $name without a token", ({ use }) =>
    Effect.gen(function* () {
      const on = yield* harness({ helper: "#!/bin/sh\nexit 1\n" });
      const { exit, requests } = yield* on.step(use);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(messageOf(exit)).toContain("credential helper failed");
      expect(messageOf(exit)).toContain("Stop and report this.");
      expect(requests).toEqual([]);
    }),
  );

  it.effect.each(CASES)("is refused, never the user, when it $name without access", ({ use }) =>
    Effect.gen(function* () {
      const on = yield* harness({
        answer: () => Response.json({ message: "Not Found" }, { status: 404 }),
      });
      const { exit, requests } = yield* on.step(use);
      expect(messageOf(exit)).toContain("T3 Code's GitHub app, which agents act as, cannot");
      expect(messageOf(exit)).toContain("Stop and report this.");
      expect(messageOf(exit)).not.toMatch(/\bgh\b/);
      expect(loginsOf(requests)).toEqual(["app"]);
      expect(tokenLife(requests)).toEqual(ONE_ENDED_TOKEN);
    }),
  );

  it.effect("cannot approve workflow runs, which no token it may have allows", () =>
    Effect.gen(function* () {
      const on = yield* harness();
      const { exit, requests } = yield* on.step(acts("approve-workflows"));
      expect(messageOf(exit)).toContain("cannot approve-workflows a pull request in acme/web");
      expect(requests).toEqual([]);
      expect(yield* on.asked).toEqual([]);
    }),
  );
});

/** What pull request 7 must look like for each action to have something to do. */
const behind = (operation: string | null): Response | undefined => {
  switch (operation) {
    case "PullRequestActionState":
      return Response.json({
        data: {
          repository: {
            mergeCommitAllowed: true,
            squashMergeAllowed: true,
            rebaseMergeAllowed: true,
            autoMergeAllowed: true,
            pullRequest: {
              id: "PR_7",
              headRefOid: "a".repeat(40),
              baseRefName: "main",
              isMergeQueueEnabled: false,
              isInMergeQueue: false,
              mergeStateStatus: "BLOCKED",
              stack: null,
              baseRef: {
                compare: { behindBy: 2 },
                rules: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                refUpdateRule: null,
              },
            },
          },
        },
      });
    case "PullRequestBranchToDelete":
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              state: "MERGED",
              headRefName: "feature",
              baseRefName: "main",
              headRefOid: "a".repeat(40),
              headRepository: { id: "REPO" },
            },
          },
        },
      });
    case "PullRequestSourceBranch":
      return Response.json({
        data: {
          node: {
            __typename: "Repository",
            defaultBranchRef: { name: "main" },
            ref: { target: { __typename: "Commit", oid: "a".repeat(40) } },
          },
        },
      });
    default:
      return undefined;
  }
};
