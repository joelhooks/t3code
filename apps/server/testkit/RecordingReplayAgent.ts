#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- A bare stdio relay the server launches as an agent.
/** The dev replay agent behind a relay that a test reads and steers through files in one folder. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

interface Frame {
  readonly method?: string;
  readonly params?: {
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
/** While this exists a prompt is recorded but never answered, which keeps its turn open. */
const holdPath = NodePath.join(folder, "hold-prompts");
/** Frames count the prompts that reached the agent, whatever the server says of them. */
const record = (entry: unknown) =>
  NodeFS.appendFileSync(NodePath.join(folder, "frames.ndjson"), `${JSON.stringify(entry)}\n`);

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

const input = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  const frame = JSON.parse(line) as Frame;
  record({ frame });
  t3 = frame.params?.mcpServers?.find(({ name }) => name === "t3-code") ?? t3;
  if (frame.method === "session/prompt") {
    callTool();
    if (NodeFS.existsSync(holdPath)) return;
  }
  agent.stdin.write(`${line}\n`);
});
// A killed server closes this pipe; nothing else tells the agent to leave.
input.on("close", () => agent.kill("SIGKILL"));
