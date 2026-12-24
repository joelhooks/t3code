import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import { LIVE_DATA_DIRS_ENV } from "@t3tools/contracts/desktopBootstrap";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@t3tools/provider-opencode/server/OpenCodeServerLedger";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { backgroundPolicyTestLayer } from "../../testkit/PullRequestFixtures.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SERVER_ONLY_VARIABLES } from "../sourceControl/serverOnlyVariables.ts";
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

const updateCommandOf = (kind: string) => `T3CODE_PROVIDER_UPDATE_COMMAND_${kind.toUpperCase()}`;
const SERVER_ONLY: Record<string, string> = Object.fromEntries([
  ...SERVER_ONLY_VARIABLES.map((name) => [name, "made-up"]),
  ...BUILT_IN_DRIVERS.map(({ driverKind }) => [updateCommandOf(driverKind), '["fleet-update"]']),
]);

it.live("gives every provider the live data folder, and nothing only the server uses", () =>
  Effect.gen(function* () {
    // Where the server has it too, for a launch that extends the server's environment.
    for (const [name, value] of Object.entries(SERVER_ONLY)) vi.stubEnv(name, value);
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    // These start nothing until they are signed in or set up. They read the same environment.
    const later = ["cursor", "antigravity", "acpRegistry"];
    const kinds = BUILT_IN_DRIVERS.map(({ driverKind }) => driverKind as string);
    // Copilot's SDK starts its program by itself, so a real one has to say what it was given.
    const fs = yield* FileSystem.FileSystem;
    const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-copilot-env-" });
    const copilot = { program: `${folder}/copilot`, given: `${folder}/given` };
    yield* fs.writeFileString(
      copilot.program,
      `#!/bin/sh\nenv > "${copilot.given}.part" && mv "${copilot.given}.part" "${copilot.given}"\n`,
      { mode: 0o755 },
    );
    const waiting = new Set(
      kinds.filter((kind) => !later.includes(kind) && kind !== "githubCopilot"),
    );
    const told: Array<string> = [];
    const config = yield* Layer.build(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-env-" }),
    );
    const live = yield* fs.realPath(Context.get(config, ServerConfig.ServerConfig).stateDir);
    const all = yield* Deferred.make<void>();
    const spawner = ChildProcessSpawner.make((command) => {
      if (!ChildProcess.isStandardCommand(command)) return Effect.die("no process is started here");
      const { env = {}, extendEnv } = command.options;
      const given = extendEnv === true ? { ...process.env, ...env } : env;
      for (const name of Object.keys(SERVER_ONLY)) {
        if (given[name] !== undefined) told.push(`${command.command} ${name}`);
      }
      if (command.command.startsWith("/agent/") && given[LIVE_DATA_DIRS_ENV] !== live) {
        told.push(`${command.command} no ${LIVE_DATA_DIRS_ENV}`);
      }
      waiting.delete(command.command.replace("/agent/", ""));
      return (waiting.size === 0 ? Deferred.succeed(all, undefined) : Effect.void).pipe(
        Effect.andThen(
          Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
              description: "no process is started here",
            }),
          ),
        ),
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
                config: {
                  binaryPath: kind === "githubCopilot" ? copilot.program : `/agent/${kind}`,
                  commandPath: `/agent/${kind}`,
                },
              },
            ]),
          ),
        }),
      ),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(Layer.succeedContext(config)),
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
    const copilotGiven = yield* fs.watch(folder).pipe(
      Stream.filterEffect(() => fs.exists(copilot.given)),
      Stream.runHead,
      Effect.andThen(fs.readFileString(copilot.given)),
      Effect.forkScoped({ startImmediately: true }),
    );
    const registry = Context.get(
      yield* Layer.build(layerRegistry),
      ProviderRegistry.ProviderRegistry,
    );
    // The server itself still updates a provider the way its settings say.
    for (const kind of kinds) {
      const { update } = yield* registry.getProviderMaintenanceCapabilitiesForInstance(
        ProviderInstanceId.make(kind),
        ProviderDriverKind.make(kind),
      );
      if (update?.executable !== "fleet-update") told.push(`${kind} is not updated as configured`);
    }
    yield* Deferred.await(all).pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.die(`never started: ${[...waiting].join(", ")}`),
      }),
    );
    const names = (yield* Fiber.join(copilotGiven))
      .split("\n")
      .map((line) => line.replace(/=.*/u, ""));
    expect(names).toContain("HOME");
    expect(names).toContain(LIVE_DATA_DIRS_ENV);
    told.push(...names.filter((name) => name in SERVER_ONLY));
    expect(told).toEqual([]);
  }).pipe(Effect.provide(NodeServices.layer)),
);
