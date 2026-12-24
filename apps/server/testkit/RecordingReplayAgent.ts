#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- A bare stdio relay the server launches as an agent.
/** The dev replay agent behind a relay that a test reads and steers through files in one folder. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

interface Frame {
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: {
    readonly sessionId?: string;
    readonly mcpServers?: ReadonlyArray<{
      readonly name: string;
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    }>;
  };
}

const folder = process.argv[2] ?? "";
/** One T3 Code tool call for the agent to make during its next turn. */
const callPath = NodePath.join(folder, "call-tool.json");
/** While this exists the agent only thinks about a prompt, which keeps its turn open. */
const holdPath = NodePath.join(folder, "hold-prompts");
/** The next prompt asks for an approval, and goes on once it has one. */
const approvalPath = NodePath.join(folder, "ask-approval");
/** While this exists the agent exits, and does not start again. */
const downPath = NodePath.join(folder, "agent-down");
const APPROVAL_ID = "relay-approval";
/** Frames count the prompts that reached the agent, whatever the server says of them. */
const record = (entry: unknown) =>
  NodeFS.appendFileSync(NodePath.join(folder, "frames.ndjson"), `${JSON.stringify(entry)}\n`);

if (NodeFS.existsSync(downPath)) {
  record({ refusedStart: true });
  process.exit(1);
}

const agent = NodeChildProcess.spawn(
  process.execPath,
  [NodeURL.fileURLToPath(new URL("../scripts/dev-replay-agent.ts", import.meta.url))],
  {
    stdio: ["pipe", "inherit", "inherit"],
    env: { ...process.env, T3_DEV_REPLAY_MAX_DELAY_MS: "5" },
  },
);
// To find what a killed server left behind.
record({ pids: [process.pid, agent.pid] });
agent.on("exit", (code) => process.exit(code ?? 1));

let t3: NonNullable<NonNullable<Frame["params"]>["mcpServers"]>[number] | undefined;

const callTool = () => {
  if (t3 === undefined || !NodeFS.existsSync(callPath)) return;
  const { tool, input } = JSON.parse(NodeFS.readFileSync(callPath, "utf8")) as {
    readonly tool: string;
    readonly input: unknown;
  };
  NodeFS.rmSync(callPath);
  // The same command T3 Code names for its stdio bridge, asked for one call instead.
  const { stdout, stderr } = NodeChildProcess.spawnSync(
    t3.command,
    [...t3.args.slice(0, -1), "acp-mcp-call", tool, JSON.stringify(input)],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        ...Object.fromEntries(t3.env.map(({ name, value }) => [name, value])),
      },
    },
  );
  record({ answer: `${stdout}${stderr}` });
};

/** The prompt whose turn stays open, and what it waits for. */
let open:
  | { readonly frame: Frame; readonly line: string; readonly on: "hold" | "approval" }
  | undefined;

const send = (message: object) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const letOpenGoOn = () => {
  if (open !== undefined) agent.stdin.write(`${open.line}\n`);
  open = undefined;
};

setInterval(() => {
  if (NodeFS.existsSync(downPath)) {
    agent.kill("SIGKILL");
    process.exit(1);
  }
  if (open?.on === "hold" && !NodeFS.existsSync(holdPath)) letOpenGoOn();
}, 20);

const input = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  const frame = JSON.parse(line) as Frame;
  record({ frame });
  t3 = frame.params?.mcpServers?.find(({ name }) => name === "t3-code") ?? t3;
  if (frame.method === "session/prompt") {
    callTool();
    if (NodeFS.existsSync(approvalPath)) {
      NodeFS.rmSync(approvalPath);
      open = { frame, line, on: "approval" };
      send({
        id: APPROVAL_ID,
        method: "session/request_permission",
        params: {
          sessionId: frame.params?.sessionId,
          toolCall: { toolCallId: APPROVAL_ID, title: "Run a command", kind: "execute" },
          options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        },
      });
      return;
    }
    if (NodeFS.existsSync(holdPath)) {
      open = { frame, line, on: "hold" };
      send({
        method: "session/update",
        params: {
          sessionId: frame.params?.sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Thinking." },
          },
        },
      });
      return;
    }
  }
  if (frame.method === undefined && frame.id === APPROVAL_ID) return letOpenGoOn();
  if (frame.method === "session/cancel" && open !== undefined) {
    send({ id: open.frame.id, result: { stopReason: "cancelled" } });
    open = undefined;
    return;
  }
  agent.stdin.write(`${line}\n`);
});
// A killed server closes this pipe; nothing else tells the agent to leave.
input.on("close", () => agent.kill("SIGKILL"));
