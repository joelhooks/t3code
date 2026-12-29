import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

/** One request as github.com would see it, with the login it came in on. */
export interface FakeGitHubRequest {
  readonly method: string;
  /** The REST path, or `graphql`. */
  readonly path: string;
  /** The GraphQL operation's name. */
  readonly operation: string | null;
  readonly writes: boolean;
  readonly token: string | null;
  readonly body: unknown;
}

export const HEAD_SHA = "a".repeat(40);

const FAILED_JOB_URL = "https://github.com/acme/web/actions/runs/5/job/9";
const actor = { __typename: "User", id: "U_1", login: "octocat", avatarUrl: "", name: null };
const mergeMethods = {
  mergeCommitAllowed: true,
  squashMergeAllowed: true,
  rebaseMergeAllowed: true,
  autoMergeAllowed: true,
};
const onePage = { hasNextPage: false, endCursor: null };

/** Pull request 7, open and ready, as GraphQL answers it. */
export const OPEN_PULL_REQUEST = {
  id: "PR_7",
  number: 7,
  title: "Pull request 7",
  url: "https://github.com/acme/web/pull/7",
  body: "",
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  mergeStateStatus: "BLOCKED",
  reviewDecision: null,
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-02T00:00:00Z",
  mergedAt: null,
  closedAt: null,
  mergeCommit: null,
  mergedBy: null,
  isCrossRepository: false,
  maintainerCanModify: true,
  headRepository: { name: "web", nameWithOwner: "acme/web", viewerPermission: "WRITE" },
  headRepositoryOwner: { __typename: "Organization", login: "acme" },
  headRef: { id: "REF" },
  headRefName: "feature",
  headRefOid: HEAD_SHA,
  baseRefName: "main",
  baseRef: {
    compare: { behindBy: 0 },
    rules: { nodes: [], pageInfo: onePage },
    refUpdateRule: null,
  },
  author: actor,
  autoMergeRequest: null,
  isInMergeQueue: false,
  isMergeQueueEnabled: false,
  mergeQueueEntry: null,
  viewerCanUpdate: true,
  viewerDidAuthor: false,
  viewerCanUpdateBranch: true,
  reviewRequests: { nodes: [] },
  latestReviews: { nodes: [] },
  latestOpinionatedReviews: { nodes: [] },
  labels: { nodes: [] },
  stack: null,
  stackEntry: null,
  statusCheckRollup: {
    state: "FAILURE",
    contexts: { nodes: [{ __typename: "CheckRun", name: "build" }], pageInfo: onePage },
  },
  potentialMergeCommit: null,
  commits: {
    nodes: [
      {
        commit: {
          checkSuites: { totalCount: 0, nodes: [] },
          statusCheckRollup: {
            state: "FAILURE",
            contexts: {
              pageInfo: onePage,
              nodes: [
                {
                  __typename: "CheckRun",
                  id: "CR_9",
                  name: "build",
                  status: "COMPLETED",
                  conclusion: "FAILURE",
                  startedAt: null,
                  completedAt: null,
                  detailsUrl: FAILED_JOB_URL,
                  title: null,
                  summary: null,
                  isRequired: false,
                  pendingDeploymentRequest: null,
                  checkSuite: { workflowRun: null },
                },
              ],
            },
          },
        },
      },
    ],
  },
};

const issue = {
  id: "I_3",
  state: "OPEN",
  stateReason: null,
  viewerCanSetStatus: false,
  status: null,
};

const repository = {
  ...mergeMethods,
  viewerPermission: "WRITE",
  pullRequest: OPEN_PULL_REQUEST,
  pullRequests: { nodes: [] },
  issue,
  planningStatuses: { nodes: [] },
  ref: { rules: { nodes: [], pageInfo: onePage }, refUpdateRule: null },
  defaultBranchRef: {
    name: "main",
    rules: { nodes: [], pageInfo: onePage },
    refUpdateRule: null,
  },
  assignableUsers: {
    pageInfo: { hasNextPage: false },
    nodes: [actor, { ...actor, login: "monalisa" }],
  },
};

/** Every answer a query here may select from; clients drop the fields they did not ask for. */
function queryData(query: string): Record<string, unknown> {
  const aliases = [...query.matchAll(/(_\d+_repository)\s*:/g)].map((match) => match[1]!);
  return {
    rateLimit: { cost: 1 },
    viewer: { __typename: "Bot", login: "acme-agent[bot]", databaseId: 42 },
    node: {
      __typename: "PullRequestReviewThread",
      id: "THREAD",
      threadPullRequest: { id: OPEN_PULL_REQUEST.id },
    },
    ...Object.fromEntries(
      (aliases.length === 0 ? ["repository"] : aliases).map((a) => [a, repository]),
    ),
  };
}

function mutationData(query: string): Record<string, unknown> {
  // The one root field of the mutation, whatever it is: `name(input: ...)`.
  const field = /\{\s*(\w+)\s*\(/.exec(query)?.[1] ?? "unknown";
  const merged = field === "mergePullRequest";
  const after = {
    ...OPEN_PULL_REQUEST,
    ...(merged ? { state: "MERGED", mergedAt: "2026-07-03T00:00:00Z" } : {}),
  };
  return {
    [field]: {
      clientMutationId: null,
      pullRequest: after,
      revertPullRequest: { id: "PR_9" },
      comment: { id: "C_1" },
      thread: { isResolved: true },
    },
  };
}

const PATCH_LINES = "@@ -1,1 +1,2 @@\n one\n+two";
const DIFF = `diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n${PATCH_LINES}\n`;
const stack = {
  id: 1,
  number: 4,
  base: { ref: "main" },
  url: "https://api.github.com/repos/acme/web/stacks/4",
  pull_requests: [
    { number: 7, state: "open", draft: false, head: { ref: "feature", sha: HEAD_SHA } },
  ],
};

const repo = {
  id: 1,
  name: "web",
  full_name: "acme/web",
  default_branch: "main",
  owner: { type: "Organization", login: "acme" },
};

function restBody(
  method: string,
  path: string,
  sent: Readonly<Record<string, unknown>> | null,
): unknown {
  const name = path.split("?")[0]!;
  if (name === "user") return { id: 1, login: "octocat" };
  if (name.includes("/contents/")) return undefined;
  if (name.endsWith("/stacks")) return [stack];
  if (name.endsWith("/stacks/4")) return stack;
  if (method === "GET" && name.endsWith("/pulls/7")) {
    return { head: { ref: "feature", sha: HEAD_SHA, repo }, base: { ref: "main", repo } };
  }
  if (name.endsWith("/merge-async")) return { status: "merged", details: {} };
  if (name.endsWith("/files")) {
    return [
      { filename: "a.txt", status: "modified", additions: 1, deletions: 0, patch: PATCH_LINES },
    ];
  }
  if (name.endsWith("/actions/jobs/9")) return { id: 9, run_id: 5 };
  if (name.endsWith("/actions/runs")) return { total_count: 0, workflow_runs: [] };
  if (method === "POST" && name.endsWith("/pulls")) {
    return {
      number: 8,
      title: "Opened",
      html_url: "https://github.com/acme/web/pull/8",
      state: "open",
      draft: sent?.["draft"] === true,
      merged_at: null,
      closed_at: null,
      updated_at: "2026-07-02T00:00:00Z",
      head: { ref: "feature", sha: HEAD_SHA, repo },
      base: { ref: sent?.["base"] ?? "main", repo },
    };
  }
  if (method === "POST" && name.endsWith("/issues")) {
    return { number: 3, html_url: "https://github.com/acme/web/issues/3" };
  }
  return {};
}

export interface FakeGitHub {
  /** Whether a token was ended, by itself. */
  readonly hasEnded: (token: string) => boolean;
  /** Everything received so far, in order. */
  readonly requests: Array<FakeGitHubRequest>;
  readonly layer: Layer.Layer<HttpClient.HttpClient>;
}

/**
 * A github.com that knows one repository, `acme/web`, with pull request 7 and issue 3 in it. A
 * token that ended itself is refused from then on.
 */
export function makeFakeGitHub(
  options: {
    /** Answers a request itself, such as to refuse it; undefined leaves it to the fake. */
    readonly answer?: (request: FakeGitHubRequest) => Response | undefined;
  } = {},
): FakeGitHub {
  const requests: Array<FakeGitHubRequest> = [];
  const ended = new Set<string | null>();
  const respond = (sent: HttpClientRequest.HttpClientRequest) => {
    const url = new URL(sent.url);
    const text = sent.body._tag === "Uint8Array" ? new TextDecoder().decode(sent.body.body) : "";
    const body = text === "" ? null : (JSON.parse(text) as Record<string, unknown>);
    const graphql = url.pathname === "/graphql";
    const query = graphql ? String(body?.["query"] ?? "") : "";
    const request: FakeGitHubRequest = {
      method: sent.method,
      path: graphql ? "graphql" : `${url.pathname.slice(1)}${url.search}`,
      operation: graphql ? (/^\s*\w+\s+(\w+)/.exec(query)?.[1] ?? null) : null,
      writes: graphql ? !/^\s*query\b/.test(query) : sent.method !== "GET",
      token: /^Bearer (.+)$/.exec(sent.headers["authorization"] ?? "")?.[1] ?? null,
      body,
    };
    requests.push(request);
    if (ended.has(request.token)) {
      return Response.json({ message: "Bad credentials" }, { status: 401 });
    }
    const answered = options.answer?.(request);
    if (answered !== undefined) return answered;
    if (request.method === "DELETE" && request.path === "installation/token") {
      ended.add(request.token);
      return new Response(null, { status: 204 });
    }
    if (request.path === "user" && request.token?.startsWith("ghs_")) {
      return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
    }
    if (/\bdiff\b/.test(sent.headers["accept"] ?? "")) return new Response(DIFF);
    const rest = graphql ? null : restBody(request.method, request.path, body);
    if (rest === undefined) return Response.json({ message: "Not Found" }, { status: 404 });
    return Response.json(
      !graphql ? rest : { data: request.writes ? mutationData(query) : queryData(query) },
    );
  };
  return {
    hasEnded: (token) => ended.has(token),
    requests,
    layer: Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => HttpClientResponse.fromWeb(request, respond(request))),
      ),
    ),
  };
}
