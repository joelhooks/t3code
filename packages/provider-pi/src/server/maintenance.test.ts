import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveProviderMaintenanceCapabilitiesEffect } from "@t3tools/provider-core/server/maintenanceResolver";
import { PiMaintenanceResolver } from "./maintenance.ts";

const noSpawn = ChildProcessSpawner.make(() =>
  Effect.die("maintenance resolution should not spawn a process here"),
);

const resolveStandalone = Effect.fn(function* (
  env: NodeJS.ProcessEnv,
  options?: { readonly quotedWrapper?: boolean; readonly brandName?: string },
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pi-maintenance-" });
  const releaseBinary = path.join(root, "pi release", "pi");
  yield* fileSystem.makeDirectory(path.join(root, "pi release", "export-html"), {
    recursive: true,
  });
  yield* fileSystem.writeFileString(
    path.join(root, "pi release", "package.json"),
    JSON.stringify({ piConfig: { name: options?.brandName, configDir: ".pi" } }),
  );
  yield* fileSystem.writeFileString(releaseBinary, "#!/bin/sh\n");
  yield* fileSystem.chmod(releaseBinary, 0o755);
  const binaryPath = options?.quotedWrapper ? path.join(root, "bin", "pi") : releaseBinary;
  if (options?.quotedWrapper) {
    yield* fileSystem.makeDirectory(path.dirname(binaryPath));
    yield* fileSystem.writeFileString(binaryPath, `#!/bin/sh\nexec "${releaseBinary}" "$@"\n`);
    yield* fileSystem.chmod(binaryPath, 0o755);
  }
  return yield* resolveProviderMaintenanceCapabilitiesEffect(PiMaintenanceResolver, {
    binaryPath,
    env: { PATH: "", PI_CODING_AGENT_DIR: path.join(root, "agent"), ...env },
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn));
});

it.layer(NodeServices.layer)("PiMaintenanceResolver", (it) => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "requires explicit Pi configuration even for mise and npm installs and defers to fleet overrides",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pi-config-" });
        const agentDir = path.join(root, "agent");
        yield* fs.makeDirectory(agentDir);
        const settings = path.join(agentDir, "settings.json");
        const mise = path.join(root, ".local/share/mise/installs/pi/1.2.3/bin/pi");
        const npm = path.join(root, "lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
        const resolve = (binaryPath: string, env?: NodeJS.ProcessEnv) =>
          resolveProviderMaintenanceCapabilitiesEffect(PiMaintenanceResolver, {
            binaryPath,
            env: { PATH: "", PI_CODING_AGENT_DIR: agentDir, ...env },
          });
        for (const binaryPath of [mise, npm]) {
          yield* fs.makeDirectory(path.dirname(binaryPath), { recursive: true });
          yield* fs.writeFileString(binaryPath, "#!/bin/sh\n", { mode: 0o755 });
          const manual = yield* resolve(binaryPath);
          assert.isNull(manual.update);
          assert.equal(manual.installPath, yield* fs.realPath(binaryPath));
          assert.equal(manual.packageName, "@earendil-works/pi-coding-agent");
        }
        const configured = yield* resolve(mise, { PI_SELF_UPDATE_COMMAND: "my-updater" });
        assert.equal(configured.update?.executable, mise);
        assert.deepEqual(configured.update?.args, ["update", "--self"]);
        assert.equal(configured.update?.env?.PI_SELF_UPDATE_COMMAND, "my-updater");

        const fromHost = yield* resolveProviderMaintenanceCapabilitiesEffect(
          PiMaintenanceResolver,
          {
            binaryPath: mise,
          },
        ).pipe(
          Effect.provideService(HostProcess.Environment, {
            PATH: "",
            PI_CODING_AGENT_DIR: agentDir,
            PI_SELF_UPDATE_COMMAND: "host-updater",
          }),
        );
        assert.deepEqual(fromHost.update?.args, ["update", "--self"]);
        assert.equal(fromHost.update?.env?.PI_SELF_UPDATE_COMMAND, "host-updater");
        assert.equal(fromHost.update?.env?.PI_CODING_AGENT_DIR, agentDir);

        yield* fs.writeFileString(settings, JSON.stringify({ selfUpdateCommand: [] }));
        assert.isNull((yield* resolve(npm)).update);
        yield* fs.writeFileString(
          settings,
          JSON.stringify({ selfUpdateCommand: ["custom", "upgrade"] }),
        );
        const global = yield* resolve(npm);
        assert.equal(global.update?.executable, npm);
        assert.deepEqual(global.update?.args, ["update", "--self"]);
        assert.equal(global.update?.env?.PI_CODING_AGENT_DIR, agentDir);

        const fleet = yield* resolve(npm, {
          T3CODE_PROVIDER_UPDATE_COMMAND_PI: '["fleet", "update", "pi"]',
        });
        assert.equal(fleet.update?.executable, "fleet");
        assert.deepEqual(fleet.update?.args, ["update", "pi"]);
        const disabled = yield* resolve(mise, {
          PI_SELF_UPDATE_COMMAND: "my-updater",
          T3CODE_PROVIDER_UPDATE_COMMAND_PI: "off",
        });
        assert.isNull(disabled.update);
        assert.include(disabled.updateDisabledMessage, "managed externally");
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
        Effect.scoped,
      ),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "keeps the standalone release manual-only unless Pi has a self-update command",
    () =>
      Effect.gen(function* () {
        assert.isNull((yield* resolveStandalone({})).update);
        assert.isNull((yield* resolveStandalone({}, { quotedWrapper: true })).update);
        const configured = yield* resolveStandalone({ PI_SELF_UPDATE_COMMAND: "my-updater" });
        assert.deepEqual(configured.update?.args, ["update", "--self"]);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "does not check a rebranded release against Pi's npm package",
    () =>
      Effect.gen(function* () {
        for (const quotedWrapper of [false, true]) {
          const pi = yield* resolveStandalone({}, { quotedWrapper });
          assert.equal(pi.packageName, "@earendil-works/pi-coding-agent");
          const fork = yield* resolveStandalone({}, { quotedWrapper, brandName: "fork" });
          assert.isNull(fork.packageName);
          assert.isNull(fork.update);
        }
        const configured = yield* resolveStandalone(
          { PI_SELF_UPDATE_COMMAND: "my-updater" },
          { brandName: "fork" },
        );
        assert.isNull(configured.packageName);
        assert.deepEqual(configured.update?.args, ["update", "--self"]);
      }).pipe(Effect.scoped),
  );
});
