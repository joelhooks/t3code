import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../processRunner.ts";
import { checkEnvironment } from "./checkEnvironment.ts";
import type { SensorCheck } from "./watchState.ts";

/** Checks across all watches that may run at once; the rest wait their turn. */
const CHECK_CONCURRENCY = 8;
/** So that one thread's slow checks leave room for the others'. */
const THREAD_CONCURRENCY = 2;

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
 * Waits for the check's stdin to close, which it does when the check ends and when T3 Code dies,
 * however it dies. Then it ends all that is left: the scope, or without one the process group.
 */
const END_SCRIPT = [
  "trap '' HUP INT TERM",
  "read -r _",
  `while IFS= read -r line; do case $line in 0::*/t3code-${SCOPE_NAME}-*.scope)`,
  '  echo 1 >"/sys/fs/cgroup${line#0::}/cgroup.kill" ;;',
  "esac; done </proc/self/cgroup",
  'kill -KILL -- "-$1"',
].join("\n");

/**
 * Keeps the command out of the helper's own command line, where a condition such as
 * `pgrep -f build` would find it and pass.
 */
const CHECK_SCRIPT = [
  `command=$${CHECK_COMMAND}`,
  `unset ${CHECK_COMMAND}`,
  "exec 3<&0 </dev/null",
  '/bin/sh -c "$1" t3-check-end "$$" <&3 3<&- >/dev/null 2>&1 &',
  "exec 3<&-",
  'exec /bin/sh -c "$command"',
].join("\n");

export const makeCheckRunner = Effect.gen(function* () {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const agentScope = yield* AgentScope;
  const hostEnvironment = yield* HostProcess.Environment;
  const isWindows = yield* HostProcess.isWindows;
  const slots = yield* Semaphore.make(CHECK_CONCURRENCY);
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

  /** The command's exit code, or null when it timed out. */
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
    });
    const { code } = yield* processRunner
      .run({ ...input, command, args, env: { ...env, [CHECK_COMMAND]: check.command } })
      .pipe(Effect.ensuring(unit === undefined ? Effect.void : agentScope.stop(unit)));
    return code;
  });

  return { inTurn, run };
});
