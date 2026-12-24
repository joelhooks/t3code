// oxlint-disable effecttsgo/node-builtin-import -- Real processes, since who started one is what counts.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { LIVE_DATA_DIRS_ENV } from "@t3tools/contracts/desktopBootstrap";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { liveDataDirsWith, refuseLiveHome } from "./liveHome.ts";

const refusal = (stateDir: string, live: string) =>
  refuseLiveHome(stateDir, "start a server").pipe(
    Effect.as("allowed"),
    Effect.catch(({ _tag }) => Effect.succeed(_tag)),
    Effect.provideService(HostProcess.Environment, { [LIVE_DATA_DIRS_ENV]: live }),
  );

it.effect("knows the live data folder by any path that leads to it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-live-home-" });
    const live = path.join(root, "home/.t3/userdata");
    yield* fs.makeDirectory(live, { recursive: true });
    yield* fs.symlink(path.join(root, "home"), path.join(root, "link"));
    yield* fs.symlink(live, path.join(root, "data"));
    const listed = liveDataDirsWith({}, live);
    for (const same of [
      live,
      `${live}/`,
      path.join(root, "link/.t3/userdata"),
      path.join(root, "data"),
      path.relative(process.cwd(), live),
    ]) {
      expect(yield* refusal(same, listed), same).toBe("LiveHomeError");
      expect(liveDataDirsWith({}, same)).toBe(listed);
    }
    for (const other of ["home/.t3/dev", "home/.t3", "other/.t3/userdata"]) {
      expect(yield* refusal(path.join(root, other), listed), other).toBe("allowed");
    }

    // Both not there yet: the way to them is all there is to compare.
    const later = liveDataDirsWith({}, path.join(root, "home/later/userdata"));
    expect(yield* refusal(path.join(root, "link/later/userdata"), later)).toBe("LiveHomeError");

    // The agent of a test server still runs under the real one.
    const both = liveDataDirsWith({ [LIVE_DATA_DIRS_ENV]: listed }, path.join(root, "test"));
    expect(yield* refusal(live, both)).toBe("LiveHomeError");
    expect(liveDataDirsWith({ [LIVE_DATA_DIRS_ENV]: both }, live)).toBe(both);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const hasUserManager =
  HostProcess.Platform.defaultValue() === "linux" &&
  NodeChildProcess.spawnSync("systemd-run", ["--user", "--scope", "--collect", "--", "true"])
    .status === 0;

// systemd hands its units the person's XDG_CONFIG_HOME, where T3's service has its unit file. A test
// that starts that service must see the real home read-only (ProtectHome=read-only, PrivateUsers=yes).
describe.skipIf(!hasUserManager)("a process with an agent's variables", () => {
  const folder = "/nowhere/t3-live-home-test/userdata";
  const attempt = `
    const Effect = await import("effect/Effect");
    const { layer } = await import("@effect/platform-node/NodeServices");
    const { refuseLiveHome } = await import(${JSON.stringify(`${import.meta.dirname}/liveHome.ts`)});
    const allowed = refuseLiveHome(${JSON.stringify(folder)}, "start a server").pipe(Effect.as("allowed"));
    console.log(await Effect.runPromise(allowed.pipe(Effect.catch((error) => Effect.succeed(error._tag)), Effect.provide(layer))));
    process.disconnect?.();`;
  /** As the service launcher starts a server. */
  const launcher = `
    const { spawn } = require("node:child_process");
    spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(attempt)}], { stdio: ["ignore", "inherit", "inherit", "ipc"] });`;
  const server = ["--input-type=module", "-e", attempt];

  it.effect.each([
    { by: "systemd", as: "service", script: server, expected: "allowed" },
    {
      by: "T3's launcher under systemd",
      as: "service",
      script: ["-e", launcher],
      expected: "allowed",
    },
    { by: "an agent", as: "scope", script: server, expected: "LiveHomeError" },
    {
      by: "a launcher of an agent",
      as: "scope",
      script: ["-e", launcher],
      expected: "LiveHomeError",
    },
  ] as const)("is $expected when started by $by", ({ as, script, expected }) =>
    Effect.gen(function* () {
      const node = yield* HostProcess.ExecutablePath;
      const unit = `t3-live-home-test-${NodeCrypto.randomUUID()}.${as}`;
      const { stdout, stderr } = NodeChildProcess.spawnSync(
        "systemd-run",
        [
          "--user",
          "--collect",
          "--quiet",
          `--unit=${unit}`,
          ...(as === "scope" ? ["--scope"] : ["--wait", "--pipe", "--expand-environment=no"]),
          `--working-directory=${import.meta.dirname}`,
          `--setenv=${LIVE_DATA_DIRS_ENV}=${folder}`,
          "--",
          node,
          ...script,
        ],
        { encoding: "utf8" },
      );
      expect(stdout.trim(), stderr).toBe(expected);
    }),
  );
});
