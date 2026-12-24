import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import * as GitHubDriver from "@t3tools/source-control-github/server/driver";
import {
  FAKE_APP_TOKEN,
  fakeAppTokenHelper,
  type FakeAppTokenRequest,
} from "@t3tools/source-control-testing/fakeAppTokenHelper";
import { type FakeGitHubRequest, makeFakeGitHub } from "@t3tools/source-control-testing/fakeGitHub";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Tracer from "effect/Tracer";
import * as NodeUtil from "node:util";

import * as IssueService from "../src/issue/IssueService.ts";
import * as IssueTrackerRegistry from "../src/issue/IssueTrackerRegistry.ts";
import * as IssueTrackerBindings from "../src/persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as AgentGitHub from "../src/sourceControl/AgentGitHub.ts";
import * as AgentGitHubPush from "../src/sourceControl/AgentGitHubPush.ts";
import * as BuiltInDrivers from "../src/sourceControl/builtInDrivers.ts";
import { PUSH_RULES_SETTING } from "../src/sourceControl/serverOnlyVariables.ts";
import { repositoryIdentityResolverTestLayer } from "./PullRequestFixtures.ts";
import { makePullRequestServiceHarness } from "./PullRequestServiceHarness.ts";

// Every token here is made up.
export const PERSONAL_TOKEN = "gho_made-up-personal-token";
const SETTING = "T3CODE_AGENT_GITHUB_CREDENTIAL_COMMAND";
export const AGENT_PROJECT_ID = ProjectId.make("project-1");

const REVOKE = "installation/token";

/** Whose login each request came in on, once each. */
export const loginsOf = (requests: ReadonlyArray<FakeGitHubRequest>) => [
  ...new Set(
    requests.map(({ token }) =>
      token === PERSONAL_TOKEN ? "user" : token?.startsWith(FAKE_APP_TOKEN) ? "app" : token,
    ),
  ),
];
/** What was changed, the end of the token itself aside. */
export const writesOf = (requests: ReadonlyArray<FakeGitHubRequest>) =>
  requests
    .filter((request) => request.writes && request.path !== REVOKE)
    .map((request) => request.operation ?? request.path);
/** How many tokens were used, and whether the last thing done was to end the one there was. */
export const tokenLife = (requests: ReadonlyArray<FakeGitHubRequest>) => ({
  tokens: new Set(requests.map(({ token }) => token)).size,
  revokes: requests.filter(({ path }) => path === REVOKE).length,
  endedLast: requests.at(-1)?.path === REVOKE,
});
export const ONE_ENDED_TOKEN = { tokens: 1, revokes: 1, endedLast: true };

export const messageOf = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? Option.match(Cause.findErrorOption(exit.cause), {
        onNone: () => Cause.pretty(exit.cause),
        onSome: (error) => (error as { readonly message: string }).message,
      })
    : `succeeded: ${JSON.stringify(exit.value)}`;

/** The app and the allow file the server's push rules name in tests. */
export const APP_AUTHOR = {
  name: "acme-agent[bot]",
  email: "1+acme-agent[bot]@users.noreply.github.com",
};
export const ALLOW_PATH = ".acme/public.json";
const PUSH_RULES = JSON.stringify({ author: APP_AUTHOR, allowPath: ALLOW_PATH });

/** `AgentGitHub` with no helper named, whatever this machine's own environment says. */
export const layerAgentGitHubUnset = AgentGitHub.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(HostProcess.Environment, {}),
      Layer.succeed(
        BuiltInDrivers.SourceControlDrivers,
        BuiltInDrivers.SourceControlDrivers.of(BuiltInDrivers.fromInstances([])),
      ),
      NodeServices.layer,
      NodeCrypto.layer,
    ),
  ),
);

/** A helper that grants anything, from inside the test: at once, or once `answer` is done. */
export const layerInstantHelper = (answer: Effect.Effect<void> = Effect.void) => {
  let minted = 0;
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.sync(() =>
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.as(answer, ChildProcessSpawner.ExitCode(0)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.encodeText(
            Stream.make(
              `{"token":"${FAKE_APP_TOKEN}${++minted}","expiresAt":"2999-01-01T00:00:00Z"}`,
            ),
          ),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      ),
    ),
  );
};

/** What a program gets that is started with the server's own environment besides its own. */
const serverEnvironment = process.env;
const layerSpawnLog = (log: NonNullable<AgentGitHubHarnessOptions["spawned"]>) =>
  Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
      ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) {
          log.push({
            args: [command.command, ...command.args].join(" "),
            env: JSON.stringify({
              ...(command.options.extendEnv === true ? serverEnvironment : {}),
              ...command.options.env,
            }),
          });
        }
        return spawner.spawn(command);
      }),
    ),
  ).pipe(Layer.provide(NodeServices.layer));

export interface AgentGitHubHarnessOptions {
  /** A helper to use instead of the fake one that keeps to the real one's list; null for none. */
  readonly helper?: string | null;
  /** Answers a request to GitHub itself, but never one that ends a token. */
  readonly answer?: (request: FakeGitHubRequest) => Response | undefined;
  /** Answers the requests that end a token. */
  readonly answerRevoke?: () => Response;
  readonly cwd?: string;
  readonly layerSpawner?: ReturnType<typeof layerInstantHelper>;
  /** Where `AgentGitHub` pushes, instead of github.com. */
  readonly gitAddress?: string;
  /** The text of the server's push rules file; null when the server names none. */
  readonly pushRules?: string | null;
  /** The server's environment, besides the helper, the push rules and the path to Git. */
  readonly environment?: NodeJS.ProcessEnv;
  /** Every program `AgentGitHub` starts, with its arguments and environment. */
  readonly spawned?: Array<{ readonly args: string; readonly env: string }>;
  /** Changes the driver `AgentGitHub` ends tokens through. */
  readonly driver?: Partial<SourceControlDriverInstance>;
}

/**
 * The real GitHub driver, pull request and issue services and `AgentGitHub`, over a fake GitHub
 * and a fake helper program. The server is signed in as the user, through `gh`.
 */
export const makeAgentGitHubHarness = Effect.fn("makeAgentGitHubHarness")(function* (
  options: AgentGitHubHarnessOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const github = makeFakeGitHub({
    answer: (request) =>
      request.path === REVOKE ? options.answerRevoke?.() : options.answer?.(request),
  });
  const cwd = options.cwd ?? "/workspace/web";
  const project: OrchestrationProjectShell = {
    id: AGENT_PROJECT_ID,
    title: "web",
    workspaceRoot: cwd,
    defaultModelSelection: null,
    scripts: [],
    repositoryIdentity: {
      canonicalKey: "github.com/acme/web",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/web.git",
      },
      provider: SourceControlProviderKind.make("github"),
      displayName: "acme/web",
      owner: "acme",
      name: "web",
    },
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-01T00:00:00Z",
  };

  const { PATH: serverPath } = yield* HostProcess.Environment;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agid-helper-" });
  const log = path.join(directory, "asked");
  const pushRules = path.join(directory, "push-rules.json");
  if (options.pushRules !== null) {
    yield* fs.writeFileString(pushRules, options.pushRules ?? PUSH_RULES);
  }
  const helper = options.helper === undefined ? fakeAppTokenHelper(log) : options.helper;
  const command = path.join(directory, "helper");
  if (helper !== null) yield* fs.writeFileString(command, helper, { mode: 0o755 });
  /** What the helper granted so far. */
  const asked = fs.readFileString(log).pipe(
    Effect.map((text) =>
      text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as FakeAppTokenRequest),
    ),
    Effect.orElseSucceed((): ReadonlyArray<FakeAppTokenRequest> => []),
  );

  const instance = yield* GitHubDriver.driver.make.pipe(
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
                TestSourceControlHost.processOutput(
                  args.includes("token") ? PERSONAL_TOKEN : args.includes("user") ? "joel" : "",
                ),
              ),
          },
          git: { writeConfigValue: () => Effect.void },
        }),
      ),
    ),
  );
  const prHarness = yield* makePullRequestServiceHarness({
    projects: [project],
    providers: [instance.pullRequests!],
  });
  const layerProjects = Layer.succeed(
    ProjectService.ProjectService,
    ProjectService.ProjectService.of({
      ...prHarness.projectService,
      getShell: () => Effect.succeedSome(project),
      listShells: () => Effect.succeed([project]),
    }),
  );
  // Built here, so its database stays open for as long as the test.
  const issues = yield* Layer.build(
    IssueService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            IssueTrackerRegistry.IssueTrackerRegistry,
            IssueTrackerRegistry.fromTrackers([instance.issues!]),
          ),
          IssueTrackerBindings.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          repositoryIdentityResolverTestLayer(),
          layerProjects,
        ),
      ),
    ),
  );
  const layerAgentGitHub = AgentGitHub.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Environment, {
          PATH: serverPath,
          ...(options.pushRules === null ? {} : { [PUSH_RULES_SETTING]: pushRules }),
          ...options.environment,
          ...(helper === null ? {} : { [SETTING]: command }),
        }),
        // Port 9 of this machine, where nothing answers: no test may reach the real one.
        Layer.succeed(AgentGitHubPush.GitHubGitAddress, options.gitAddress ?? "http://127.0.0.1:9"),
        Layer.succeed(
          BuiltInDrivers.SourceControlDrivers,
          BuiltInDrivers.SourceControlDrivers.of(
            BuiltInDrivers.fromInstances([{ ...instance, ...options.driver }]),
          ),
        ),
        NodeServices.layer,
        ...(options.layerSpawner === undefined ? [] : [options.layerSpawner]),
        ...(options.spawned === undefined ? [] : [layerSpawnLog(options.spawned)]),
        NodeCrypto.layer,
      ),
    ),
  );

  /** Runs `effect` and answers how it ended and what GitHub received because of it. */
  const received = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const from = github.requests.length;
      const exit = yield* Effect.exit(effect);
      return { exit, requests: github.requests.slice(from) };
    });
  /** `received`, with everything the call put in its result, logs and spans as text. */
  const observed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const logged: Array<unknown> = [];
      const spans: Array<Tracer.Span> = [];
      const result = yield* received(
        effect.pipe(
          Effect.provideService(
            Tracer.Tracer,
            Tracer.make({
              span: (options) => {
                const span = new Tracer.NativeSpan(options);
                spans.push(span);
                return span;
              },
            }),
          ),
          Effect.provide(Logger.layer([Logger.make((entry) => logged.push(entry.message))])),
        ),
      );
      // What an exporter sends: a span's result is kept in memory only, unlike its failure.
      const traced = spans.map(({ name, attributes, status }) => [
        name,
        [...attributes],
        status._tag === "Ended" && Exit.isFailure(status.exit)
          ? Cause.pretty(status.exit.cause)
          : null,
      ]);
      return {
        ...result,
        logged: NodeUtil.inspect(logged, { depth: 20 }),
        spans: spans.map(({ name }) => name),
        seen: NodeUtil.inspect([result.exit, logged, traced], { depth: 20 }),
      };
    });
  return {
    github,
    pushRules,
    instance,
    asked,
    received,
    observed,
    pullRequests: prHarness.service,
    layerPullRequests: prHarness.layer,
    layerProjects,
    layerIssues: Layer.succeedContext(issues),
    layerAgentGitHub,
  };
});
