import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@t3tools/provider-opencode/server/OpenCodeServerLedger";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { backgroundPolicyTestLayer } from "../../testkit/PullRequestFixtures.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AGENT_GITHUB_SETTING, PUSH_RULES_SETTING } from "../sourceControl/serverOnlyVariables.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderInstanceRegistryHydration from "./ProviderInstanceRegistryHydration.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as ResetCreditCoordinator from "./resetCreditCoordinator.ts";

const SERVER_ONLY = { [AGENT_GITHUB_SETTING]: "/helper", [PUSH_RULES_SETTING]: "/rules.json" };

it.live("keeps the GitHub app's settings out of every provider's environment", () =>
  Effect.gen(function* () {
    // Where the server has it too, for a launch that extends the server's environment.
    for (const [name, value] of Object.entries(SERVER_ONLY)) vi.stubEnv(name, value);
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    // These start nothing until they are signed in or set up. They read the same environment.
    const later = ["cursor", "antigravity", "acpRegistry"];
    const kinds = BUILT_IN_DRIVERS.map(({ driverKind }) => driverKind as string);
    const waiting = new Set(kinds.filter((kind) => !later.includes(kind)));
    const told: Array<string> = [];
    const all = yield* Deferred.make<void>();
    const spawner = ChildProcessSpawner.make((command) => {
      if (!ChildProcess.isStandardCommand(command)) return Effect.die("no process is started here");
      const { env = {}, extendEnv } = command.options;
      const given = extendEnv === true ? { ...process.env, ...env } : env;
      for (const name of Object.keys(SERVER_ONLY)) {
        if (given[name] !== undefined) told.push(`${command.command} ${name}`);
      }
      waiting.delete(command.command.replace("/agent/", ""));
      return (waiting.size === 0 ? Deferred.succeed(all, undefined) : Effect.void).pipe(
        Effect.andThen(Effect.die("no process is started here")),
      );
    });
    const layerRegistry = ProviderRegistry.layer.pipe(
      Layer.provideMerge(
        ProviderInstanceRegistryHydration.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              PortScanner.layerTest,
              ProviderInstallationGate.layer,
              SqlitePersistence.layerMemory,
            ),
          ),
        ),
      ),
      Layer.provideMerge(AntigravityInstallation.AntigravityInstallation.layer),
      Layer.provideMerge(
        CodexInstallation.CodexInstallation.layer.pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              Layer.succeed(
                CodexManagedTokenBroker.CodexManagedTokenBroker,
                CodexManagedTokenBroker.CodexManagedTokenBroker.of({} as never),
              ),
              Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {} as never),
            ),
          ),
        ),
      ),
      Layer.provideMerge(
        ServerSettings.layerTest({
          providerInstances: Object.fromEntries(
            kinds.map((kind) => [
              ProviderInstanceId.make(kind),
              {
                driver: ProviderDriverKind.make(kind),
                enabled: true,
                config: { binaryPath: `/agent/${kind}`, commandPath: `/agent/${kind}` },
              },
            ]),
          ),
        }),
      ),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-env-" })),
      Layer.provideMerge(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" })),
            ),
          ),
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(
          ProviderEventLoggers.ProviderEventLoggers,
          ProviderEventLoggers.NoOpProviderEventLoggers,
        ),
      ),
      Layer.provideMerge(ProviderLatestVersions.layer),
      Layer.provideMerge(McpProviderSessions.layer),
      Layer.provideMerge(ModelManifest.layerTest),
      Layer.provideMerge(ResetCreditCoordinator.layerTest),
      Layer.provideMerge(OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest))),
      Layer.provideMerge(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provideMerge(backgroundPolicyTestLayer()),
      Layer.provideMerge(
        Layer.succeed(HostProcess.Environment, {
          PATH: "/usr/bin",
          HOME: "/nowhere",
          T3CODE_CURSOR_ENABLED: "1",
          ...SERVER_ONLY,
        }),
      ),
    );
    yield* Layer.build(layerRegistry);
    yield* Deferred.await(all).pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.die(`never started: ${[...waiting].join(", ")}`),
      }),
    );
    expect(told).toEqual([]);
  }),
);
