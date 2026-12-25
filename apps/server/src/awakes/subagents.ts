import type { HookCallback, HookCallbackMatcher } from "@anthropic-ai/claude-agent-sdk";
import {
  isDelegatedAppThread,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ToolCapabilities,
} from "@t3tools/contracts/orchestrationV2";

import { isAwakesAllowedForThread, isAwakesEnabled, isAwakesThreadNamed } from "./gate.ts";
import { WORKS_INSTEAD } from "./refusal.ts";

const INSTEAD =
  "Report what you wait for and end your turn, so that the agent that gave you this work can arm the watch.";

type Thread = Pick<OrchestrationV2ThreadShell, "delegatedFrom" | "id" | "lineage" | "workflowRun">;

/**
 * Why a thread that works for another may not arm a watch, if it does. It would end its turn to
 * wait, which its parent takes for the end of its work.
 */
export const delegatedRefusal = (thread: Omit<Thread, "id">): string | undefined =>
  isDelegatedAppThread(thread) || thread.workflowRun != null
    ? `A delegated task cannot arm a watch, since ending its turn to wait looks finished. ${INSTEAD}`
    : undefined;

/**
 * The one rule for which threads may arm a watch. It is read once, for the session's `watches`
 * capability, and the instructions, the tool and its refusals all go by that.
 *
 * A provider joins by declaring `identifiesSubagentCalls`, once `subagentRefusal` can tell its
 * subagents' calls apart. Until then only the threads that this server's settings name get in.
 */
export const mayArmWatches = (
  thread: Thread,
  tools: Pick<OrchestrationV2ToolCapabilities, "identifiesSubagentCalls">,
): boolean =>
  isAwakesAllowedForThread(thread.id) &&
  delegatedRefusal(thread) === undefined &&
  (tools.identifiesSubagentCalls === true || isAwakesThreadNamed(thread.id));

/** For a thread `mayArmWatches` allows. The rest have no `awakes_watch`, or are refused one. */
export const WATCH_INSTRUCTIONS =
  "To wait for something you didn't start, other than a pull request or a reply, or that must survive a restart, arm `awakes_watch`; Monitor is for what you started that ends soon.";

/** For the subagents of a thread that may arm a watch. They can't, and would poll instead. */
export const HELPER_WAIT_INSTRUCTIONS =
  "Don't wait for something you didn't start. Tell your parent what to check, its value now and the value to wait for.";

/** For a thread that has the tool only for the watches it armed on another provider. */
export const PROVIDER_REFUSAL = `T3 Code can't tell this provider's subagents from the agent that started them, so this thread can't arm new watches. Those it has go on, and \`list\`, \`status\`, \`complete\` and \`cancel\` work. ${WORKS_INSTEAD}`;

const ARMS: ReadonlySet<unknown> = new Set(["start", "repeat", "machine"]);

/** Claude Code names a call the same way to its hooks and, under this key, to the MCP server. */
const CLAUDE_CALL_ID = "claudecode/toolUseId";
const MAX_VOUCHED = 256;
/** Arming calls that Claude's hook saw its main agent make, newest last, with Claude's own session. */
const vouched = new Map<string, string>();

const vouchFor = (callId: string, sessionId: string) => {
  vouched.set(callId, sessionId);
  for (const oldest of vouched.keys()) {
    if (vouched.size <= MAX_VOUCHED) return;
    vouched.delete(oldest);
  }
};

/**
 * Why a call to arm a watch is refused as a subagent's, going by the MCP request's `_meta`. Anything
 * short of proof is refused: Claude Code can run without its hooks, and then nothing vouches.
 */
export const subagentRefusal = (
  threadId: string,
  metadata: Readonly<Record<string, unknown>> | undefined,
): string | undefined => {
  const callId = metadata?.[CLAUDE_CALL_ID];
  const isOwn = typeof callId === "string" ? vouched.has(callId) : isAwakesThreadNamed(threadId);
  return isOwn
    ? undefined
    : `T3 Code armed no watch, since it can't tell whether you or a subagent of yours made this call. Claude Code's hooks tell it, and they don't run in this session: bare mode turns them off. ${WORKS_INSTEAD}`;
};

/**
 * Claude's own session that made an arming call. Two sessions of one thread share its credential, and
 * Claude can go on by itself while another session's turn runs, so nothing else tells them apart.
 */
export const callingSession = (
  metadata: Readonly<Record<string, unknown>> | undefined,
): string | undefined => {
  const callId = metadata?.[CLAUDE_CALL_ID];
  return typeof callId === "string" ? vouched.get(callId) : undefined;
};

/**
 * Claude runs its own subagents inside the parent's session, where they share its credential, so
 * T3 Code's tools cannot tell them apart. Claude can: only a subagent's call names an agent.
 */
const checkCaller: HookCallback = (input) => {
  if (
    input.hook_event_name !== "PreToolUse" ||
    typeof input.tool_input !== "object" ||
    input.tool_input === null ||
    !ARMS.has(Reflect.get(input.tool_input, "action"))
  ) {
    return Promise.resolve({});
  }
  if (input.agent_id === undefined) {
    vouchFor(input.tool_use_id, input.session_id);
    return Promise.resolve({});
  }
  return Promise.resolve({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `A watch wakes the agent that started you, never a subagent. ${INSTEAD}`,
    },
  });
};

/** A pull request watch is open to subagents too, and wakes the session they work in. */
const noteCaller: HookCallback = (input) => {
  if (input.hook_event_name === "PreToolUse") vouchFor(input.tool_use_id, input.session_id);
  return Promise.resolve({});
};

/** For a Claude session that has T3 Code's tools under `serverName`. */
export const claudeWatchHooks = (
  serverName: string,
): { readonly PreToolUse?: Array<HookCallbackMatcher> } => ({
  PreToolUse: [
    ...(isAwakesEnabled()
      ? [{ matcher: `mcp__${serverName}__awakes_watch`, hooks: [checkCaller] }]
      : []),
    { matcher: `mcp__${serverName}__watch_pull_request`, hooks: [noteCaller] },
  ],
});
