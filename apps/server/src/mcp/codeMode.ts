import * as NodeModule from "node:module";

import type * as Codemode from "@earendil-works/pi-codemode";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ProgramChange, ProgramTally } from "@t3tools/shared/programTally";
import * as Predicate from "effect/Predicate";

let loaded: typeof Codemode | undefined;

/**
 * The sandbox starts a worker file and reads WebAssembly beside its own module, so it loads from
 * disk. The shipped server is one executable, which cannot import such a package by name.
 */
const sandbox = () => {
  if (loaded !== undefined) return loaded;
  const manifest = NodeModule.findPackageJSON("@earendil-works/pi-codemode", import.meta.url);
  if (manifest === undefined) throw new Error("The code mode sandbox is not installed.");
  loaded = NodeModule.createRequire(manifest)("./dist/index.js") as typeof Codemode;
  return loaded;
};

/** Runs a program over T3's own tools. Registered only while the `code_mode` feature flag is on. */
export const TOOL_EXECUTE = "tool_execute";

export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_TIMEOUT_MS = 120_000;
export const MAX_CODE_CHARS = 32_000;
export const MAX_RESULT_BYTES = 24_000;
const MAX_CALLS = 50;
const MAX_CONCURRENT_CALLS = 8;
const MAX_PROGRAMS = 4;
const MEMORY_LIMIT_BYTES = 32 * 1024 * 1024;
const MAX_ERROR_CHARS = 1_000;
const MAX_OUTLINE_CHARS = 1_300;

/**
 * What a program may call: `true` for every call, or the `action` values it may pass. Each reads, or
 * sets a named value, so running a program again after a failure or a lost reply changes nothing
 * more. A tool missing here, such as one that asks the person or starts agents, is called directly.
 */
const PROGRAM_TOOLS: Readonly<Record<string, true | ReadonlyArray<string>>> = {
  ci_logs: true,
  device_list: true,
  list_issues: true,
  list_scheduled_tasks: true,
  list_thread_issues: true,
  list_thread_pull_requests: true,
  preview_status: true,
  pull_request_list: true,
  pull_request_read: true,
  read_issue: true,
  read_pull_request_guide: true,
  t3_environment_links: true,
  t3_environment_read: true,
  t3_mcp_servers_read: true,
  t3_preview_list: true,
  t3_project_list: true,
  t3_project_read: true,
  t3_theme_read: true,
  t3_thread_list: true,
  t3_thread_read: true,
  t3_thread_search: true,
  t3_worktree_list: true,
  t3_worktree_status: true,

  link_issue: true,
  link_pull_request: true,
  link_pull_requests: true,
  t3_queue: ["list", "read"],
  t3_thread_group: ["group", "ungroup"],
  // Settling and archiving can run the project's scripts and stop work.
  t3_thread_organize: [
    "pin",
    "unpin",
    "snooze",
    "unsnooze",
    "unsettle",
    "unarchive",
    "mark_unread",
  ],
  // Regenerating a title starts a model.
  t3_thread_update: ["rename"],
  unlink_issue: true,
};

/** Why `tool` cannot be called with `args` from a program, if it cannot. */
const callRefusal = (tool: string, args: Record<string, unknown>): string | undefined => {
  const allowed = Object.hasOwn(PROGRAM_TOOLS, tool) ? PROGRAM_TOOLS[tool] : undefined;
  if (allowed === true) return undefined;
  if (allowed === undefined) return `${tool} cannot run in a program. Call it directly.`;
  return typeof args.action === "string" && allowed.includes(args.action)
    ? undefined
    : `In a program, ${tool} takes only action ${allowed.join(", ")}. Call it directly for the rest.`;
};

export interface CallerModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly runtimeModeCeiling: RuntimeMode | undefined;
}

/**
 * One approved program would stand in for every approval its calls need, so programs run only
 * where no call is approved one by one.
 */
export const modeRefusal = (modes: CallerModes): string | undefined =>
  modes.runtimeMode === "full-access" &&
  modes.interactionMode === "default" &&
  (modes.runtimeModeCeiling === undefined || modes.runtimeModeCeiling === "full-access")
    ? undefined
    : `Programs run only in Full access outside Plan mode; this thread is in ${modes.runtimeMode}/${modes.interactionMode}. Call the tool directly.`;

/**
 * A result's field names, such as `{ threads: [{ threadId, title }], total }`. `depth` counts nested
 * objects; `steps` ends a schema that only nests lists or unions. A `$ref` shows its name alone.
 */
const outline = (schema: unknown, depth: number, steps = 24): string => {
  if (!Predicate.isObject(schema) || steps === 0) return "";
  const { anyOf, oneOf, properties, items } = schema as Record<string, unknown>;
  const variants = anyOf ?? oneOf;
  if (Array.isArray(variants)) {
    const shapes = variants.map((variant) => outline(variant, depth, steps - 1)).filter(Boolean);
    return [...new Set(shapes)].slice(0, 3).join(" | ");
  }
  if (Predicate.isObject(properties)) {
    if (depth === 0) return "{ … }";
    const fields = Object.entries(properties).map(([name, field]) => {
      const nested = outline(field, depth - 1, steps - 1);
      return nested === "" ? name : `${name}: ${nested}`;
    });
    return `{ ${fields.join(", ")} }`;
  }
  const item = outline(items, depth, steps - 1);
  return item === "" ? "" : `[${item}]`;
};

/**
 * A tool's description, ending with how a program calls it or that it cannot. The agent's own tool
 * search loads this text, so finding a tool is all it takes to use it from a program.
 */
export const programDescription = (tool: {
  readonly name: string;
  readonly description?: string | undefined;
  readonly outputSchema?: unknown;
}): string => {
  const hint = () => {
    const allowed = Object.hasOwn(PROGRAM_TOOLS, tool.name) ? PROGRAM_TOOLS[tool.name] : undefined;
    if (allowed === undefined) return "Direct call only: a tool_execute program cannot call it.";
    const returns =
      [3, 2, 1]
        .map((depth) => outline(tool.outputSchema, depth))
        .find((shape) => shape.length <= MAX_OUTLINE_CHARS) ?? "";
    const actions = allowed === true ? "" : ` (only action ${allowed.join(", ")})`;
    return `For several calls, use one tool_execute program: \`await tools.${tool.name}(args)\`${actions} resolves to ${returns || "a value to inspect first"}.`;
  };
  return `${tool.description ?? ""}\n${hint()}`.trim();
};

/** What one tool call gave the host: a value the program reads, or a failure it can catch. */
export type CallOutcome =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly message: string };

export interface ProgramInput {
  readonly code: string;
  readonly timeoutMs: number;
  /** The names of the tools this caller may use now; a program sees those in `PROGRAM_TOOLS`. */
  readonly tools: ReadonlyArray<string>;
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
  /** One line per call, in the order the program made them, so the thread shows what ran. */
  readonly calls: ReadonlyArray<string>;
  readonly next?: string;
}

export interface ProgramRun {
  readonly result: ProgramResult;
  /** For the timeline row only. The model never reads it. */
  readonly tally: ProgramTally;
}

const cut = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}…`);

/** `unfinished`: the program ended first, so the call may or may not have gone through. */
interface CallRecord {
  readonly tool: string;
  action?: string;
  status: "ok" | "failed" | "unfinished";
  error?: string;
}

const THREAD_CHANGES: Readonly<Record<string, ProgramChange>> = {
  group: "group",
  mark_unread: "markUnread",
  pin: "pin",
  rename: "rename",
  snooze: "snooze",
  unarchive: "unarchive",
  ungroup: "ungroup",
  unpin: "unpin",
  unsettle: "unsettle",
  unsnooze: "unsnooze",
};

/** The things one successful call changed or read, so a program that touches one twice counts it once. */
const callTargets = (
  tool: string,
  args: Record<string, unknown>,
  value: unknown,
): readonly [ProgramChange | "read", ReadonlyArray<string>] | undefined => {
  const result = Predicate.isObject(value) ? value : {};
  const target = (...fields: ReadonlyArray<unknown>) => JSON.stringify(fields);
  const thread = target(args.environmentId, args.threadId);
  switch (tool) {
    case "t3_thread_read":
      return ["read", [thread]];
    case "link_issue":
      return ["linkIssue", result.alreadyLinked === true ? [] : [target(result.url ?? args)]];
    case "unlink_issue":
      return ["unlinkIssue", result.wasLinked === false ? [] : [target(result.url ?? args)]];
    case "link_pull_request": {
      const { host, repository, number } = result;
      return [
        "linkPullRequest",
        result.alreadyLinked === true ? [] : [target(host, repository, number)],
      ];
    }
    case "link_pull_requests":
      return [
        "linkPullRequest",
        (Array.isArray(result.linked) ? result.linked : []).flatMap((entry) =>
          Predicate.isObject(entry) && Array.isArray(entry.numbers)
            ? entry.numbers.map((number) => target(entry.host, entry.repository, number))
            : [],
        ),
      ];
    case "t3_thread_group":
    case "t3_thread_organize":
    case "t3_thread_update": {
      const change = typeof args.action === "string" ? THREAD_CHANGES[args.action] : undefined;
      return change === undefined ? undefined : [change, [thread]];
    }
    default:
      return undefined;
  }
};

/**
 * Runs programs in a QuickJS VM on a worker thread. A program reaches nothing but the calls in
 * `ProgramInput.call`: the VM has no files, network, environment, timers or modules.
 */
export const make = () => {
  let running = 0;

  const acquireWorker = () => {
    if (running >= MAX_PROGRAMS) {
      throw new Error("Too many programs are running here. Try again, or call the tools directly.");
    }
    running += 1;
    // Released when the worker is gone, since one still exiting still costs a core.
    return () => {
      running -= 1;
    };
  };

  const run = async (input: ProgramInput): Promise<ProgramRun> => {
    const records: Array<CallRecord> = [];
    const touched = new Map<ProgramChange | "read", Set<string>>();
    const ended = (result: ProgramResult): ProgramRun => ({
      result,
      tally: Object.fromEntries([...touched].map(([kind, targets]) => [kind, targets.size])),
    });
    const stop = new AbortController();
    const onAbort = () => stop.abort(input.signal.reason);
    if (input.signal.aborted) onAbort();
    else input.signal.addEventListener("abort", onAbort, { once: true });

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

    const callTool = async (tool: string, args: unknown, signal: AbortSignal) => {
      if (records.length >= MAX_CALLS) {
        const error = new Error(`A program can make ${MAX_CALLS} calls. Split the work.`);
        // Stops the VM too: a loop that catches the error would keep the server answering it.
        stop.abort(error);
        throw error;
      }
      const record: CallRecord = { tool, status: "unfinished" };
      records.push(record);
      const fail = (message: string): never => {
        record.status = "failed";
        record.error = cut(message, 120);
        throw new Error(message);
      };
      const fields = args ?? {};
      if (!Predicate.isObject(fields) || Array.isArray(fields)) {
        return fail(`tools.${tool} takes one object.`);
      }
      const refusal = callRefusal(tool, fields as Record<string, unknown>);
      if (refusal !== undefined) return fail(refusal);
      if (typeof fields.action === "string" && PROGRAM_TOOLS[tool] !== true) {
        record.action = fields.action;
      }
      return withSlot(async () => {
        if (signal.aborted) throw new Error("The program ended.");
        const outcome = await input.call(tool, fields as Record<string, unknown>, signal);
        if (signal.aborted) throw new Error("The program ended.");
        if (!outcome.ok) return fail(outcome.message);
        record.status = "ok";
        const [kind, targets] = callTargets(tool, fields, outcome.value) ?? [];
        if (kind !== undefined && targets !== undefined && targets.length > 0) {
          touched.set(kind, new Set([...(touched.get(kind) ?? []), ...targets]));
        }
        return outcome.value;
      });
    };

    const available = input.tools.filter((name) => Object.hasOwn(PROGRAM_TOOLS, name));
    try {
      const outcome = await new (sandbox().CodemodeSandbox)({
        tools: available.map((name) => ({
          name,
          execute: (args, { signal }) => callTool(name, args, signal),
        })),
        timeoutMs: input.timeoutMs,
        memoryLimitBytes: MEMORY_LIMIT_BYTES,
        acquireWorker,
      }).execute(input.code, { signal: stop.signal });
      const logs = outcome.output.flatMap((item) => (item.type === "text" ? [item.text] : []));
      const calls = records.map(
        ({ tool, action, status, error }, index) =>
          `${index + 1} ${tool} ${action === undefined ? "" : `${action} `}${status}${error === undefined ? "" : `: ${error}`}`,
      );
      const shared = { ...(logs.length === 0 ? {} : { logs }), calls };
      if (!outcome.ok) {
        return ended({
          ok: false,
          error: cut(`${outcome.error.kind}: ${outcome.error.message}`, MAX_ERROR_CHARS),
          ...shared,
          ...(records.some(({ status }) => status !== "failed")
            ? {
                next: "Calls marked ok stay done. Every call here is safe to repeat: fix the program and send it again.",
              }
            : {}),
        });
      }
      const unfinished = records.some(({ status }) => status === "unfinished");
      return ended({
        ok: !unfinished,
        ...(outcome.value === undefined ? {} : { result: outcome.value }),
        ...(unfinished
          ? {
              error:
                "The program returned before every call it started had finished. Await each call.",
            }
          : {}),
        ...shared,
      });
    } catch (error) {
      return ended({
        ok: false,
        error: `Programs cannot run here. Call the tools directly. ${cut(String(error), MAX_ERROR_CHARS)}`,
        calls: [],
      });
    } finally {
      input.signal.removeEventListener("abort", onAbort);
    }
  };

  return { run };
};

/** Fits the encoded `result` in `maxBytes`, cutting what the program returned before its calls. */
export const fitResult = (result: ProgramResult, maxBytes: number): ProgramResult => {
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  if (size(result) <= maxBytes) return result;
  const { result: returned, logs, calls, ...rest } = result;
  const output = JSON.stringify({
    ...(returned === undefined ? {} : { returned }),
    ...(logs === undefined ? {} : { logs }),
  });
  const next = `Output was cut. Return less.${rest.next === undefined ? "" : ` ${rest.next}`}`;
  for (
    let chars = Math.min(output.length, maxBytes);
    chars > 100;
    chars = Math.floor(chars / 1.5)
  ) {
    const fitted = { ...rest, result: cut(output, chars), calls, next };
    if (size(fitted) <= maxBytes) return fitted;
  }
  return {
    ...rest,
    calls: [...calls.slice(0, 10), `… ${calls.length} calls in all`],
    next,
  };
};
