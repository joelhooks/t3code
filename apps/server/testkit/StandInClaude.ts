#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- A bare stdio program the server launches as Claude.
/**
 * Stands in for the Claude program under the real SDK and adapter: no model, account or network. It
 * writes down every prompt it reads, then answers it as the program does, naming the prompt it answers.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

const [folder = "", ...args] = process.argv.slice(2);

if (args.includes("--version")) {
  process.stdout.write("2.1.300 (Claude Code)\n");
  process.exit(0);
}

interface Input {
  readonly type: string;
  readonly uuid?: string;
  readonly message?: { readonly content?: unknown };
  readonly request_id?: string;
  readonly request?: {
    readonly subtype?: string;
    readonly hooks?: Record<
      string,
      ReadonlyArray<{
        readonly matcher?: string;
        readonly hookCallbackIds: ReadonlyArray<string>;
      }>
    >;
    readonly servers?: Record<
      string,
      { readonly url: string; readonly headers?: Record<string, string> }
    >;
    readonly settings?: { readonly permissions?: { readonly deny?: ReadonlyArray<string> } };
  };
  readonly response?: { readonly request_id?: string; readonly response?: HookAnswer };
}

interface HookAnswer {
  readonly hookSpecificOutput?: {
    readonly permissionDecision?: string;
    readonly permissionDecisionReason?: string;
  };
}

/** The same lines as `RecordingReplayAgent`, so a test reads either agent alike. */
const record = (entry: unknown) =>
  NodeFS.appendFileSync(NodePath.join(folder, "frames.ndjson"), `${JSON.stringify(entry)}\n`);
const flag = (name: string) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const sessionId = flag("--resume") ?? flag("--session-id") ?? NodeCrypto.randomUUID();
const model = flag("--model") ?? "claude-haiku-4-5";
const usage = {
  input_tokens: 1,
  output_tokens: 1,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
};
const send = (frame: object) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const say = (frame: object) =>
  send({ ...frame, uuid: NodeCrypto.randomUUID(), session_id: sessionId });

const answers: Record<string, object> = {
  initialize: {
    commands: [],
    agents: [],
    models: [],
    output_style: "default",
    available_output_styles: ["default"],
    account: { tokenSource: "stand-in", apiProvider: "firstParty" },
  },
  get_settings: { effective: {}, sources: [] },
  mcp_set_servers: { added: [], removed: [], errors: {} },
};

/** The rules T3 Code last set, which the program holds itself. */
let denied: ReadonlyArray<string> = [];
const permissionRules = () => ({
  state: { rules: denied.map((rule) => ({ behavior: "deny", rule })), errors: [] },
});

/** One T3 Code tool call to make during the next turn, by the agent or by a subagent it runs. */
const callPath = NodePath.join(folder, "call-tool.json");
let hooks: NonNullable<NonNullable<Input["request"]>["hooks"]> = {};
let t3: { readonly url: string; readonly headers?: Record<string, string> } | undefined;
const hookAnswers = new Map<string, (answer: HookAnswer) => void>();

/** Asks the hooks that match, as the program does before each tool runs. */
const askHooks = async (
  tool: string,
  input: unknown,
  toolUseId: string,
  agentId: string | undefined,
) => {
  for (const { matcher, hookCallbackIds } of hooks.PreToolUse ?? []) {
    if (matcher !== undefined && matcher !== tool) continue;
    for (const callbackId of hookCallbackIds) {
      const requestId = NodeCrypto.randomUUID();
      const answered = new Promise<HookAnswer>((resolve) => hookAnswers.set(requestId, resolve));
      send({
        type: "control_request",
        request_id: requestId,
        request: {
          subtype: "hook_callback",
          callback_id: callbackId,
          input: {
            hook_event_name: "PreToolUse",
            session_id: sessionId,
            transcript_path: "",
            cwd: process.cwd(),
            tool_name: tool,
            tool_input: input,
            tool_use_id: toolUseId,
            ...(agentId === undefined ? {} : { agent_id: agentId, agent_type: "general-purpose" }),
          },
        },
      });
      const { hookSpecificOutput: decision } = await answered;
      if (decision?.permissionDecision === "deny") return decision.permissionDecisionReason;
    }
  }
  return undefined;
};

/** A subagent's calls go out over its parent's own connection. */
const callMcp = async (name: string, input: unknown, toolUseId: string) => {
  if (t3 === undefined) return "no T3 Code tools";
  const { headers, url } = t3;
  let session: string | null = null;
  const post = async (body: object) => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(session === null ? {} : { "mcp-session-id": session }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    });
    session = response.headers.get("mcp-session-id") ?? session;
    return await response.text();
  };
  const clientInfo = { name: "claude-code", version: "2.1.300" };
  const params = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo };
  await post({ id: 1, method: "initialize", params });
  await post({ method: "notifications/initialized" });
  const _meta = { "claudecode/toolUseId": toolUseId, progressToken: 2 };
  return await post({ id: 2, method: "tools/call", params: { name, arguments: input, _meta } });
};

const callTool = async () => {
  if (!NodeFS.existsSync(callPath)) return;
  const { agentId, bare, input, tool } = JSON.parse(NodeFS.readFileSync(callPath, "utf8")) as {
    readonly agentId?: string;
    /** As with `--bare`, where the program asks no hooks at all. */
    readonly bare?: boolean;
    readonly input: unknown;
    readonly tool: string;
  };
  NodeFS.rmSync(callPath);
  const toolUseId = `toolu_${NodeCrypto.randomUUID()}`;
  const refusal =
    bare === true ? undefined : await askHooks(`mcp__t3-code__${tool}`, input, toolUseId, agentId);
  record({ answer: refusal ?? (await callMcp(tool, input, toolUseId)) });
};

/** A command that runs on after the turn, until the file `end-work` appears, which it takes away. */
const startBackgroundWork = () => {
  const task = { task_id: "stand-in-build", task_type: "local_bash", description: "Build" };
  say({
    type: "system",
    subtype: "task_started",
    ...task,
    tool_use_id: "toolu_stand_in_build",
    is_backgrounded: true,
  });
  say({ type: "system", subtype: "background_tasks_changed", tasks: [task] });
  const watcher = NodeFS.watch(folder, () => {
    const endPath = NodePath.join(folder, "end-work");
    if (!NodeFS.existsSync(endPath)) return;
    watcher.close();
    say({
      type: "system",
      subtype: "task_updated",
      task_id: task.task_id,
      patch: { status: "completed" },
    });
    say({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    NodeFS.rmSync(endPath);
  });
};

let opened = false;
const answer = async (prompt: Input) => {
  record({ pids: [process.pid], frame: { method: "session/prompt", params: prompt.message } });
  if (!opened) {
    opened = true;
    say({
      type: "system",
      subtype: "init",
      model,
      tools: [],
      mcp_servers: [],
      permissionMode: "bypassPermissions",
      slash_commands: [],
      apiKeySource: "none",
      cwd: process.cwd(),
    });
  }
  say({ type: "command_lifecycle", command_uuid: prompt.uuid, state: "started" });
  await callTool();
  if (JSON.stringify(prompt.message).includes("in the background")) startBackgroundWork();
  // Keeps working until something kills it.
  if (NodeFS.existsSync(NodePath.join(folder, "hold-answers"))) return;
  say({
    type: "assistant",
    parent_tool_use_id: null,
    user_message_uuids: [prompt.uuid],
    message: {
      id: `msg_${NodeCrypto.randomUUID()}`,
      type: "message",
      role: "assistant",
      model,
      content: [{ type: "text", text: "Done." }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage,
    },
  });
  say({
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    result: "Done.",
    stop_reason: "end_turn",
    terminal_reason: "completed",
    total_cost_usd: 0,
    usage,
    modelUsage: {},
    permission_denials: [],
    user_message_uuids: [prompt.uuid],
  });
};

record({ pids: [process.pid] });
const input = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  const frame = JSON.parse(line) as Input;
  if (frame.type === "user") return void answer(frame);
  if (frame.type === "control_response") {
    const { request_id: id = "", response = {} } = frame.response ?? {};
    return hookAnswers.get(id)?.(response);
  }
  if (frame.type !== "control_request") return;
  hooks = frame.request?.hooks ?? hooks;
  const servers = frame.request?.servers;
  if (servers?.["t3-code"] !== undefined) {
    t3 = servers["t3-code"];
    record({ pids: [process.pid], servers });
  }
  denied = frame.request?.settings?.permissions?.deny ?? denied;
  send({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: frame.request_id,
      response:
        frame.request?.subtype === "list_permission_rules"
          ? permissionRules()
          : (answers[frame.request?.subtype ?? ""] ?? {}),
    },
  });
});
// A killed server closes this pipe; nothing else tells the program to leave.
input.on("close", () => process.exit(0));
