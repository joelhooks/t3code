import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fakeSourceControlDriverInstance } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import { layerInstantHelper, makeAgentGitHubHarness } from "../../testkit/AgentGitHubHarness.ts";
import { repositoryIdentityResolverTestLayer } from "../../testkit/PullRequestFixtures.ts";
import * as AgentGitHub from "./AgentGitHub.ts";
import * as AgentGitHubCredentials from "./AgentGitHubCredentials.ts";
import * as AgentSourceControlEnvironment from "./AgentSourceControlEnvironment.ts";
import * as BuiltInDrivers from "./builtInDrivers.ts";

const SETTING = "T3CODE_AGENT_GITHUB_CREDENTIAL_COMMAND";
const request = {
  tool: "pull_request_merge",
  host: "github.com",
  repository: "acme/web",
  permissions: { metadata: "read", pull_requests: "write", contents: "read" },
} as const;

/** A helper that keeps what it is asked and answers a new made-up token each time. */
const counting = (directory: string) => `#!/bin/sh
cat >> "${directory}/asked"
printf '%s' '{"token":"ghs_made-up-'"$(wc -l < "${directory}/asked" | tr -d ' ')"'","expiresAt":"1970-01-01T01:00:00Z"}'
`;

const withHelper = Effect.fn("withHelper")(function* (script: (directory: string) => string) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agid-helper-" });
  const command = (yield* Path.Path).join(directory, "helper");
  yield* fs.writeFileString(command, script(directory), { mode: 0o755 });
  const credentials = yield* named(command);
  const asked = fs.readFileString((yield* Path.Path).join(directory, "asked")).pipe(
    Effect.map((text) =>
      text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown),
    ),
  );
  return { credentials, asked };
});

const named = (command: string | undefined) =>
  AgentGitHubCredentials.AgentGitHubCredentials.pipe(
    Effect.provide(
      AgentGitHubCredentials.layer.pipe(
        Layer.provide(Layer.succeed(HostProcess.Environment, { [SETTING]: command })),
      ),
    ),
  );

const layerTest = Layer.merge(NodeServices.layer, NodeCrypto.layer);

it.layer(layerTest)("AgentGitHubCredentials", (it) => {
  it.effect("asks for every call, says which tool it is for, and keeps nothing", () =>
    Effect.gen(function* () {
      const { credentials, asked } = yield* withHelper(counting);
      const token = credentials.get(request).pipe(Effect.map((held) => Redacted.value(held.token)));
      expect([yield* token, yield* token]).toEqual(["ghs_made-up-1", "ghs_made-up-2"]);
      expect(yield* asked).toEqual([
        { version: 1, ...request },
        { version: 1, ...request },
      ]);
      // One that could run out during the call is not started on.
      yield* TestClock.adjust("51 minutes");
      expect(yield* Effect.flip(credentials.get(request))).toMatchObject({ reason: "malformed" });
    }),
  );

  it.effect("keeps the login chosen in Settings out of agents' shells, and says so once", () =>
    Effect.gen(function* () {
      const kind = SourceControlProviderKind.make("github");
      const shells = Effect.fnUntraced(function* (command: string | undefined) {
        const logged: Array<unknown> = [];
        const environment = yield* Effect.gen(function* () {
          const agents = yield* AgentSourceControlEnvironment.AgentSourceControlEnvironment;
          yield* agents.forCheckout("/repo");
          return yield* agents.forCheckout("/repo");
        }).pipe(
          Effect.provide(
            Layer.merge(
              Logger.layer([Logger.make((entry) => logged.push(entry.message))]),
              AgentSourceControlEnvironment.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(HostProcess.Environment, { [SETTING]: command }),
                    repositoryIdentityResolverTestLayer(() =>
                      Effect.succeed({
                        canonicalKey: "github.com/acme/web",
                        locator: { source: "git-remote", remoteName: "origin", remoteUrl: "" },
                        provider: kind,
                      }),
                    ),
                    Layer.succeed(
                      BuiltInDrivers.SourceControlDrivers,
                      BuiltInDrivers.SourceControlDrivers.of(
                        BuiltInDrivers.fromInstances([
                          {
                            ...fakeSourceControlDriverInstance(kind),
                            agentEnvironment: () =>
                              Effect.succeed({ GH_TOKEN: Redacted.make("gho_made-up") }),
                          },
                        ]),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
        return { names: Object.keys(environment), logs: logged.length };
      });
      expect(yield* shells(undefined)).toEqual({ names: ["GH_TOKEN"], logs: 0 });
      expect(yield* shells("/nowhere/agid-helper")).toEqual({ names: [], logs: 1 });
    }),
  );

  it.effect("tells an unset helper from one that is set and unusable", () =>
    Effect.gen(function* () {
      expect((yield* named(undefined)).configured).toBe(false);
      for (const [command, reason] of [
        ["", "misconfigured"],
        ["helper --flag", "misconfigured"],
        ["/nowhere/agid-helper", "not-started"],
      ] as const) {
        const credentials = yield* named(command);
        expect(credentials.configured).toBe(true);
        expect(yield* Effect.flip(credentials.get(request))).toMatchObject({ reason });
      }
    }),
  );

  it.effect("gives up on a helper that never answers", () =>
    Effect.gen(function* () {
      const { credentials } = yield* withHelper(() => "#!/bin/sh\nexec sleep 600\n");
      const waiting = yield* credentials
        .get(request)
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("20 seconds");
      expect(yield* Fiber.join(waiting)).toMatchObject({ reason: "timed-out" });
    }),
  );

  it.effect("does not hold a call for a GitHub that never says its token ended", () =>
    Effect.gen(function* () {
      const base = yield* makeAgentGitHubHarness({
        layerSpawner: layerInstantHelper(),
        driver: { revokeCallToken: () => Effect.never },
      });
      const agentGitHub = yield* AgentGitHub.AgentGitHub.pipe(
        Effect.provide(base.layerAgentGitHub),
      );
      const working = yield* Deferred.make<void>();
      const call = yield* Deferred.succeed(working, undefined).pipe(
        Effect.as("done"),
        agentGitHub.run({
          tool: "pull_request_respond",
          target: { kind: "github", host: "github.com", repository: "acme/web" },
          permissions: AgentGitHub.NEEDS.pull_request_comment(),
          action: "comment",
          refuse: ({ detail }) => new Error(detail),
        }),
        Effect.forkChild,
      );
      yield* Deferred.await(working);
      yield* TestClock.adjust("10 seconds");
      expect(yield* Fiber.join(call)).toBe("done");
    }),
  );
});
