// oxlint-disable effecttsgo/node-builtin-import -- Paths are compared as the system sees them: links resolved, and by inode.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  LIVE_DATA_DIRS_ENV,
  SERVER_EXIT_CODE_STATE_DIR_OWNED,
} from "@t3tools/contracts/desktopBootstrap";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import { ServiceLauncherHostProcess } from "./cloud/serviceLauncherClient.ts";
import * as ProcessRunner from "./processRunner.ts";

const listed = (environment: NodeJS.ProcessEnv) =>
  (environment[LIVE_DATA_DIRS_ENV] ?? "").split(NodePath.delimiter).filter(Boolean);

/** Keeps the folders above, since the agent of a test server also runs under the real one. */
export const liveDataDirsWith = (environment: NodeJS.ProcessEnv, stateDir: string): string =>
  [...new Set([...listed(environment), canonical(stateDir)])].join(NodePath.delimiter);

/** The real path, also of a folder that does not exist yet. */
const canonical = (directory: string): string => {
  const missing: Array<string> = [];
  let existing = NodePath.resolve(directory);
  while (true) {
    try {
      return NodePath.join(NodeFS.realpathSync.native(existing), ...missing);
    } catch {
      const parent = NodePath.dirname(existing);
      if (parent === existing) return NodePath.resolve(directory);
      missing.unshift(NodePath.basename(existing));
      existing = parent;
    }
  }
};

/** Two paths can lead to one folder without a link, as with a bind mount. */
const isSameFolder = (left: string, right: string): boolean => {
  if (canonical(left) === canonical(right)) return true;
  try {
    const [one, other] = [left, right].map((path) => NodeFS.statSync(path, { bigint: true }));
    return one!.ino !== 0n && one!.ino === other!.ino && one!.dev === other!.dev;
  } catch {
    return false;
  }
};

export class LiveHomeError extends Schema.TaggedError<LiveHomeError>()("LiveHomeError", {
  stateDir: Schema.String,
  attempt: Schema.Literals(["start a server", "migrate the database"]),
}) {
  // The code of a folder that is taken: a launcher then waits and tries again.
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_STATE_DIR_OWNED;

  override get message(): string {
    const why = `${this.stateDir} is the data folder of the T3 Code server this agent runs under`;
    const ownFolder = "use a folder of your own: `--base-dir <another folder>`";
    return this.attempt === "start a server"
      ? `Did not start a server: ${why}. A second one there would keep the real one from starting, and could change its database for good. To test one, ${ownFolder}. If T3 Code itself is down, \`t3 service restart\` starts it.`
      : `Did not run this command: ${why}, and this version of t3 would change its database, which the installed version may then not be able to read. Use the installed \`t3\`. If that is the one that says this, T3 Code was updated, and \`t3 service restart\` updates its database too. To test another version, ${ownFolder}.`;
  }
}

/**
 * Whether systemd or launchd started this server, by itself or through T3's service launcher. It
 * asks the system, since variables of an agent can end up in a service, as after
 * `systemctl --user import-environment` in its shell, and T3 Code must start then too.
 */
const isService = Effect.fn("liveHome.isService")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const runner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const launcher = (yield* ServiceLauncherHostProcess).connected ? process.ppid : undefined;
  if (platform === "linux") {
    const isUnit = Effect.fnUntraced(
      function* (pid: number) {
        const status = yield* fs.readFileString(`/proc/${pid}/status`);
        const parent = /^PPid:\s*(\d+)$/m.exec(status)?.[1];
        const manager = yield* fs.readFileString(`/proc/${parent}/comm`);
        // A program an agent left behind is systemd's child as well, but in the agent's scope.
        const cgroup = yield* fs.readFileString(`/proc/${pid}/cgroup`);
        return manager.trim() === "systemd" && /\.service$/m.test(cgroup);
      },
      Effect.orElseSucceed(() => false),
    );
    return (yield* isUnit(process.pid)) || (launcher !== undefined && (yield* isUnit(launcher)));
  }
  // Anywhere else a program that lost its parent looks like a service, so only a launcher counts.
  if (launcher === undefined) return false;
  if (platform !== "darwin") return true;
  return yield* runner
    .run({ command: "ps", args: ["-o", "ppid=", "-p", String(launcher)], timeout: "5 seconds" })
    .pipe(
      Effect.map(({ code, stdout }) => code !== 0 || stdout.trim() === "1"),
      Effect.orElseSucceed(() => true),
    );
});

/** Fails when an agent's program is about to do this to the T3 Code server the agent runs under. */
export const refuseLiveHome = Effect.fn("liveHome.refuse")(function* (
  stateDir: string,
  attempt: LiveHomeError["attempt"],
) {
  const folders = listed(yield* HostProcess.Environment);
  if (!folders.some((folder) => isSameFolder(folder, stateDir))) return;
  if (yield* isService().pipe(Effect.provide(ProcessRunner.layer))) return;
  return yield* new LiveHomeError({ stateDir, attempt });
});
