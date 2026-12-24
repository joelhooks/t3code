// oxlint-disable effecttsgo/node-builtin-import -- Reads a few entries of /proc while a start fails, when nothing may wait on services.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export interface FileHolder {
  readonly pid: number;
  /** The program's name only: its arguments can hold secrets. */
  readonly name: string;
  readonly files: ReadonlyArray<string>;
}

const attempt = <A>(read: () => A): A | undefined => {
  try {
    return read();
  } catch {
    // It ended meanwhile, or belongs to another user.
    return undefined;
  }
};

/**
 * This user's processes that have a file under `prefix` open, such as a database with its `-wal` and
 * `-shm`. Undefined where the system does not say, which is everywhere but on Linux.
 */
export const processesHolding = (prefix: string): ReadonlyArray<FileHolder> | undefined => {
  // The system lists the files themselves, also for a database that is a symlink.
  const real = attempt(() => NodeFS.realpathSync(prefix)) ?? prefix;
  return attempt(() => NodeFS.readdirSync("/proc"))?.flatMap((entry) => {
    if (!/^\d+$/u.test(entry)) return [];
    const folder = `/proc/${entry}/fd`;
    const files = new Set(
      (attempt(() => NodeFS.readdirSync(folder)) ?? []).flatMap((fd) => {
        const file = attempt(() => NodeFS.readlinkSync(`${folder}/${fd}`));
        return file?.startsWith(real) ? [NodePath.basename(file)] : [];
      }),
    );
    if (files.size === 0) return [];
    const name = attempt(() => NodeFS.readFileSync(`/proc/${entry}/comm`, "utf8").trim()) ?? "?";
    return [{ pid: Number(entry), name, files: [...files] }];
  });
};
