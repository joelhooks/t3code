#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- A bare stdio program the server launches as Claude.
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
  readonly request?: { readonly subtype?: string };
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

let opened = false;
const answer = (prompt: Input) => {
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
  if (frame.type === "user") return answer(frame);
  if (frame.type !== "control_request") return;
  send({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: frame.request_id,
      response: answers[frame.request?.subtype ?? ""] ?? {},
    },
  });
});
// A killed server closes this pipe; nothing else tells the program to leave.
input.on("close", () => process.exit(0));
