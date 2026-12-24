import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../processRunner.ts";
import { checkEnvironment } from "./checkEnvironment.ts";
import type { SensorCheck } from "./watchState.ts";

/** So that one thread's slow checks leave room for the others'. */
const THREAD_CONCURRENCY = 2;
const MIN_CONCURRENCY = THREAD_CONCURRENCY + 1;
const MAX_CONCURRENCY = 8;
const MEMORY_PER_CHECK = 8 * 1024 ** 3;

/**
 * Checks across all watches that may run at once; the rest wait their turn. Each may use 1 GB, which
 * does not count towards the agents' shared limit, so a small machine runs fewer.
 */
export const checksAtOnce = (totalMemoryBytes: number) =>
  Math.min(
    MAX_CONCURRENCY,
    Math.max(MIN_CONCURRENCY, Math.floor(totalMemoryBytes / MEMORY_PER_CHECK)),
  );

/** Room for T3 Code to end a check that timed out, before systemd does it and hides why it ended. */
const END_GRACE_MS = 10_000;

const SCOPE_NAME = "awakes";
const SCOPE_PROPERTIES = [
  // By default the journal gets the whole command line.
  "Description=T3 Code watch check",
  "MemoryMax=1G",
  "MemorySwapMax=0",
  // Counts threads too, and one Node process has more than ten.
  "TasksMax=256",
  "CPUWeight=20",
  "KillSignal=SIGKILL",
];

/** Carries the command past the helper below, and is gone before the command starts. */
export const CHECK_COMMAND = "T3_WATCH_COMMAND";

/**
 * Written to stdout just before the command starts. A launcher that fails exits 1, as a condition
 * that is not met does, and only this tells them apart. It comes first and no output is ever shown,
 * so a command can neither fake it, hide it nor leak it.
 */
export const CHECK_STARTED = "t3-check-started";

const ownScope = (file: string) =>
  `while IFS= read -r line; do case $line in 0::*/t3code-${SCOPE_NAME}-*.scope) echo 1 >"/sys/fs/cgroup\${line#0::}/${file}" ;; esac; done 2>/dev/null </proc/self/cgroup`;

/**
 * Waits for the check's stdin to close, which it does when the check ends and when T3 Code dies,
 * however it dies. Then it ends all that is left: the scope, or without one the process group.
 */
const END_SCRIPT = [
  "trap '' HUP INT TERM",
  "read -r _",
  ownScope("cgroup.kill"),
  'kill -KILL -- "-$1"',
].join("\n");

/**
 * Keeps the command out of the helper's own command line, where a condition such as
 * `pgrep -f build` would find it and pass.
 */
const CHECK_SCRIPT = [
  `command=$${CHECK_COMMAND}`,
  `unset ${CHECK_COMMAND}`,
  // Else a pipe could pass off the kill of a tool that used too much memory as an ordinary failure.
  ownScope("memory.oom.group"),
  "exec 3<&0 </dev/null",
  '/bin/sh -c "$1" t3-check-end "$$" <&3 3<&- >/dev/null 2>&1 &',
  "exec 3<&-",
  `printf %s ${CHECK_STARTED}`,
  'exec /bin/sh -c "$command"',
].join("\n");

export class CheckNotStartedError extends Schema.TaggedError<CheckNotStartedError>()(
  "CheckNotStartedError",
  { exitCode: Schema.NullOr(Schema.Number), launcherOutput: Schema.String },
) {
  override get message(): string {
    const ended =
      this.exitCode === null ? "timed out" : `exited with code ${String(this.exitCode)}`;
    return `The watch's check never started: its launcher ${ended}. ${this.launcherOutput}`.trim();
  }
}

export const makeCheckRunner = Effect.gen(function* () {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const agentScope = yield* AgentScope;
  const hostEnvironment = yield* HostProcess.Environment;
  const isWindows = yield* HostProcess.isWindows;
  const totalMemoryBytes = yield* HostProcess.TotalMemoryBytes;
  const slots = yield* Semaphore.make(checksAtOnce(totalMemoryBytes()));
  const threadSlots = new Map<ThreadId, Semaphore.Semaphore>();

  /** Waits for the thread's own turn first, so it never holds more of the shared ones. */
  const inTurn =
    (threadId: ThreadId) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.suspend(() => {
        const own = threadSlots.get(threadId) ?? Semaphore.makeUnsafe(THREAD_CONCURRENCY);
        threadSlots.set(threadId, own);
        return effect.pipe(slots.withPermits(1), own.withPermits(1));
      });

  /** The command's exit code, or null when it timed out. Fails when it did not get to run. */
  const run = Effect.fn("awakes.runCheck")(function* (
    check: SensorCheck,
    threadId: ThreadId,
    timeoutMs: number,
  ) {
    const env = checkEnvironment(hostEnvironment, threadId, isWindows);
    const input = {
      cwd: check.cwd,
      extendEnv: false,
      timeout: timeoutMs,
      timeoutBehavior: "timedOutResult",
      maxOutputBytes: 4_096,
      outputMode: "truncate",
    } as const;
    if (isWindows) {
      // Nothing stands between T3 Code and cmd.exe here, so one that can't start fails by itself.
      const args = [check.command];
      const { code } = yield* processRunner.run({
        ...input,
        command: "cmd.exe",
        args,
        shell: true,
        env,
      });
      return code;
    }
    const { command, args, unit } = yield* agentScope.wrap({
      command: "/bin/sh",
      args: ["-c", CHECK_SCRIPT, "t3-check", END_SCRIPT],
      name: SCOPE_NAME,
      env,
      properties: SCOPE_PROPERTIES,
      // Ends what is left of a check that has lost both T3 Code and the helper above.
      background: { maxRuntimeMs: timeoutMs + END_GRACE_MS },
    });
    let head = "";
    const { code, stderr } = yield* processRunner
      .run({
        ...input,
        command,
        args,
        env: { ...env, [CHECK_COMMAND]: check.command },
        // Seen as it comes, since a result that timed out has no output.
        onStdoutChunk: (chunk) => {
          const missing = CHECK_STARTED.length - head.length;
          if (missing > 0) head += Buffer.from(chunk.subarray(0, missing)).toString("latin1");
        },
      })
      .pipe(Effect.ensuring(unit === undefined ? Effect.void : agentScope.stop(unit)));
    if (head !== CHECK_STARTED) {
      return yield* new CheckNotStartedError({ exitCode: code, launcherOutput: stderr.trim() });
    }
    return code;
  });

  return { inTurn, run };
});
