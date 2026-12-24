import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { schemaToType } from "@earendil-works/pi-codemode/declarations";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts";
import * as Predicate from "effect/Predicate";

/** Runs a program over T3's own tools. Registered only while the `code_mode` feature flag is on. */
export const TOOL_EXECUTE = "tool_execute";

export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_TIMEOUT_MS = 120_000;
export const MAX_CODE_CHARS = 32_000;
const MAX_CALLS = 50;
const MAX_CONCURRENT_CALLS = 8;
const MAX_PROGRAMS = 4;
const MAX_IMAGES = 4;
const MAX_CALL_RESULT_CHARS = 1_000_000;
const MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const MAX_SAVED_RUNS = 64;
const MAX_SAVED_RESULT_CHARS = 32_000;
const MAX_ERROR_CHARS = 1_000;

/**
 * Tools a program may not call. Each one needs the person, ends or holds the turn, starts agents,
 * renders as its own row, or cannot be taken back, so it must stay a visible call of its own.
 */
export const DIRECT_ONLY_TOOLS: ReadonlySet<string> = new Set([
  // Needs the person.
  "request_secret",
  "pull_request_create",
  "t3_environment_link",
  // Shown to the person as its own row.
  "send_to_user",
  "html_render",
  "device_open",
  "device_screenshot",
  "decision_AnnotateDecision_send",
  "decision_WakeDecision_send",
  // Ends, holds or answers the turn.
  "t3_background_wait",
  "t3_submit_output",
  "t3_thread_wait",
  "t3_thread_handoff",
  "t3_worktree_handoff",
  // Starts agents, which spend money.
  "delegate_task",
  "create_threads",
  "t3_thread_launch",
  "schedule_task",
  "run_scheduled_task_now",
  "t3_workflow",
  // Changes what agents may reach, or cannot be taken back.
  "pull_request_merge",
  "t3_environment_unlink",
  "t3_environment_preferences_update",
  "t3_mcp_server_update",
  "t3_project_delete",
  "t3_thread_force_stop",
  "t3_feedback",
]);

export interface CallerModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly runtimeModeCeiling: RuntimeMode | undefined;
}

/**
 * One approved program would stand in for every approval its calls need, so programs run only
 * where no call is approved one by one.
 */
export const refusalFor = (modes: CallerModes): string | undefined =>
  modes.runtimeMode === "full-access" &&
  modes.interactionMode === "default" &&
  (modes.runtimeModeCeiling === undefined || modes.runtimeModeCeiling === "full-access")
    ? undefined
    : `Programs run only in Full access outside Plan mode; this thread is in ${modes.runtimeMode}/${modes.interactionMode}. Call the tool directly.`;

/** `tools.<name>(args)` as a program calls it. Types too long to help render as `unknown`. */
export const toolSignature = (tool: {
  readonly name: string;
  readonly inputSchema: unknown;
  readonly outputSchema?: unknown;
}): string => {
  const type = (schema: unknown, maxChars: number) =>
    Predicate.isObject(schema)
      ? schemaToType(schema as Record<string, unknown>, { maxChars })
      : "unknown";
  return `tools.${tool.name}(args: ${type(tool.inputSchema, 3_000)}): Promise<${type(tool.outputSchema, 2_000)}>`;
};

/** `unknown` is a change that was cut off, so it may or may not have happened. */
type CallStatus = "ok" | "failed" | "cancelled" | "unknown" | "replayed";

interface CallRecord {
  readonly tool: string;
  readonly key: string;
  readonly changes: boolean;
  status: CallStatus;
  error?: string;
  value?: unknown;
}

interface SavedRun {
  readonly threadId: ThreadId;
  readonly code: string;
  readonly changes: ReadonlyArray<CallRecord>;
}

export interface ProgramImage {
  readonly data: Uint8Array;
  readonly mimeType: string;
}

/** What one tool call gave the host: a value the program reads, or a failure it can catch. */
export type CallOutcome =
  | { readonly ok: true; readonly value: unknown; readonly images: ReadonlyArray<ProgramImage> }
  | { readonly ok: false; readonly message: string };

export interface ProgramTool {
  readonly name: string;
  readonly readOnly: boolean;
}

export interface ProgramInput {
  readonly threadId: ThreadId;
  readonly code: string;
  readonly timeoutMs: number;
  readonly resume: string | undefined;
  readonly tools: ReadonlyArray<ProgramTool>;
  /** Makes the call exactly as the agent would, after checking the thread may still run programs. */
  readonly call: (
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<CallOutcome>;
  readonly signal: AbortSignal;
}

export interface ProgramResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly logs?: ReadonlyArray<string>;
  readonly error?: string;
  /** One line per call, in the order the program made them. */
  readonly calls: ReadonlyArray<string>;
  readonly runId?: string;
  readonly next?: string;
}

const stableJson = (value: unknown): string =>
  JSON.stringify(value, (_key, nested: unknown) =>
    Predicate.isObject(nested) && !Array.isArray(nested)
      ? Object.fromEntries(Object.entries(nested).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : nested,
  ) ?? "";

const cut = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}…`);

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const callLine = (record: CallRecord, index: number) =>
  `${index + 1} ${record.tool} ${record.status}${record.changes ? " (change)" : ""}${
    record.error === undefined ? "" : `: ${cut(record.error, 200)}`
  }`;

/** Whether a change of this run happened, or may have. */
const maybeDone = (record: CallRecord) =>
  record.changes &&
  (record.status === "ok" || record.status === "replayed" || record.status === "unknown");

/**
 * Runs programs in a QuickJS VM on a worker thread. A program reaches nothing but the calls in
 * `ProgramInput.call`: the VM has no files, network, environment, timers or modules.
 */
export const make = (runIdPrefix: string) => {
  let running = 0;
  let started = 0;
  // Changes made by programs that did not finish, so a retry does not make them twice. A server
  // restart forgets them; `next` tells the agent to check before it repeats anything.
  const saved = new Map<string, SavedRun>();
  const active = new Map<ThreadId, string>();

  const save = (runId: string, run: SavedRun) => {
    saved.set(runId, run);
    for (const oldest of saved.keys()) {
      if (saved.size <= MAX_SAVED_RUNS) break;
      saved.delete(oldest);
    }
  };

  const refuse = (
    error: string,
  ): { result: ProgramResult; images: ReadonlyArray<ProgramImage> } => ({
    result: { ok: false, error, calls: [] },
    images: [],
  });

  const run = async (input: ProgramInput) => {
    if (active.has(input.threadId)) {
      return refuse("This thread is already running a program. Wait for it, then try again.");
    }
    const resumed = input.resume === undefined ? undefined : saved.get(input.resume);
    if (input.resume !== undefined && resumed?.threadId !== input.threadId) {
      return refuse(
        `No unfinished run ${input.resume} for this thread. Read the current state before you repeat a change.`,
      );
    }
    if (input.resume === undefined) {
      for (const [runId, previous] of saved) {
        if (previous.threadId === input.threadId && previous.code === input.code) {
          return refuse(
            `This program already ran and stopped after making changes. Pass resume: "${runId}" so they are not made again.`,
          );
        }
      }
    }

    started += 1;
    const runId = `${runIdPrefix}-${started}`;
    const records: Array<CallRecord> = [];
    const images: Array<ProgramImage> = [];
    const stop = new AbortController();
    const onAbort = () => stop.abort(input.signal.reason);
    if (input.signal.aborted) onAbort();
    else input.signal.addEventListener("abort", onAbort, { once: true });
    const unclaimed = [...(resumed?.changes ?? [])];

    let calling = 0;
    const waiting: Array<() => void> = [];
    const withSlot = async <A>(work: () => Promise<A>): Promise<A> => {
      if (calling >= MAX_CONCURRENT_CALLS) {
        await new Promise<void>((resolve) => waiting.push(resolve));
      } else calling += 1;
      try {
        return await work();
      } finally {
        const next = waiting.shift();
        if (next === undefined) calling -= 1;
        else next();
      }
    };

    const callTool = async (tool: ProgramTool, args: unknown, signal: AbortSignal) => {
      if (records.length >= MAX_CALLS) {
        const error = new Error(`A program can make ${MAX_CALLS} calls. Split the work.`);
        // Stops the VM too: a loop that catches the error would keep the server answering it.
        stop.abort(error);
        throw error;
      }
      const input_ = args ?? {};
      if (!Predicate.isObject(input_) || Array.isArray(input_)) {
        throw new Error(`tools.${tool.name} takes one object.`);
      }
      const record: CallRecord = {
        tool: tool.name,
        key: `${tool.name} ${stableJson(input_)}`,
        changes: !tool.readOnly,
        status: "cancelled",
      };
      records.push(record);
      const fail = (message: string): never => {
        record.status = "failed";
        record.error = cut(message, MAX_ERROR_CHARS);
        throw new Error(message);
      };
      if (DIRECT_ONLY_TOOLS.has(tool.name)) {
        return fail(`${tool.name} cannot run in a program. Call it directly.`);
      }
      const index = record.changes ? unclaimed.findIndex(({ key }) => key === record.key) : -1;
      const earlier = index === -1 ? undefined : unclaimed.splice(index, 1)[0];
      if (earlier !== undefined) {
        record.status = earlier.status === "unknown" ? "unknown" : "replayed";
        record.value = earlier.value;
        if (earlier.status === "unknown") {
          record.error = `Run ${input.resume} was cut off during this change, so it may have happened. Check, then continue without repeating it.`;
          throw new Error(record.error);
        }
        return earlier.value;
      }
      return withSlot(async () => {
        if (signal.aborted) throw new Error("The program ended.");
        if (record.changes) record.status = "unknown";
        const outcome = await input.call(tool.name, input_ as Record<string, unknown>, signal);
        // A cut-off change stays `unknown`: its outcome is the interruption, not the tool's answer.
        if (signal.aborted) throw new Error("The program ended.");
        if (!outcome.ok) return fail(outcome.message);
        const json = JSON.stringify(outcome.value) ?? "null";
        record.status = "ok";
        if (record.changes && json.length <= MAX_SAVED_RESULT_CHARS) record.value = outcome.value;
        images.push(...outcome.images.slice(0, MAX_IMAGES - images.length));
        if (json.length > MAX_CALL_RESULT_CHARS) {
          throw new Error(`${tool.name} returned too much for a program. Ask it for less.`);
        }
        return outcome.value;
      });
    };

    active.set(input.threadId, runId);
    try {
      const sandbox = new CodemodeSandbox({
        tools: input.tools.map((tool) => ({
          name: tool.name,
          execute: (args, { signal }) => callTool(tool, args, signal),
        })),
        timeoutMs: input.timeoutMs,
        memoryLimitBytes: MEMORY_LIMIT_BYTES,
        // A worker still exiting still costs a core, so it holds its slot until it is gone.
        acquireWorker: () => {
          if (running >= MAX_PROGRAMS) {
            throw new Error(
              "Too many programs are running here. Try again, or call tools directly.",
            );
          }
          running += 1;
          return () => {
            running -= 1;
          };
        },
      });
      const outcome = await sandbox.execute(input.code, { signal: stop.signal });
      const logs = outcome.output.flatMap((item) => (item.type === "text" ? [item.text] : []));
      const undecided = records.filter(
        ({ status, error }) => status === "unknown" && error === undefined,
      );
      const failed = !outcome.ok || undecided.length > 0;
      // What a resumed run did not reach still happened, so the next resume must know it too.
      const changes = [...records.filter(maybeDone), ...unclaimed];
      const resumable = failed && changes.length > 0;
      if (input.resume !== undefined) saved.delete(input.resume);
      if (resumable) save(runId, { threadId: input.threadId, code: input.code, changes });
      const result: ProgramResult = {
        ok: !failed,
        ...(outcome.ok && outcome.value !== undefined ? { result: outcome.value } : {}),
        ...(logs.length === 0 ? {} : { logs }),
        ...(outcome.ok
          ? undecided.length === 0
            ? {}
            : {
                error:
                  "The program ended before every change it started had an answer. Await each call.",
              }
          : { error: cut(`${outcome.error.kind}: ${outcome.error.message}`, MAX_ERROR_CHARS) }),
        calls: records.map(callLine),
        ...(resumable
          ? {
              runId,
              next: `Changes marked ok are done; unknown ones may be. To continue, send the fixed program with resume: "${runId}": the same calls return their earlier results instead of running again.`,
            }
          : {}),
      };
      return { result, images };
    } catch (error) {
      return refuse(`The program could not start: ${errorText(error)}`);
    } finally {
      input.signal.removeEventListener("abort", onAbort);
      active.delete(input.threadId);
    }
  };

  return { run };
};

/** Fits `result` in `maxBytes`, cutting what the program returned before the record of its calls. */
export const fitResult = (result: ProgramResult, maxBytes: number): ProgramResult => {
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  if (size(result) <= maxBytes) return result;
  const { result: returned, logs, ...rest } = result;
  const room = Math.max(500, maxBytes - size(rest) - 400);
  return {
    ...rest,
    result: cut(
      JSON.stringify({
        ...(returned === undefined ? {} : { returned }),
        ...(logs ? { logs } : {}),
      }),
      Math.floor(room / 2),
    ),
    next: `Output was cut. Return less.${rest.next === undefined ? "" : ` ${rest.next}`}`,
  };
};
