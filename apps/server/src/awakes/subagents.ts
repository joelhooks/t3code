import type { HookCallback, HookCallbackMatcher } from "@anthropic-ai/claude-agent-sdk";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";

import { isAwakesAllowedForThread, isAwakesEnabled } from "./gate.ts";

const INSTEAD =
  "Report what you wait for and end your turn, so that the agent that gave you this work can arm the watch.";

/**
 * Why a thread that works for another may not arm a watch, if it does. It would end its turn to
 * wait, which its parent takes for the end of its work.
 */
export const delegatedRefusal = ({
  delegatedFrom,
  lineage,
  workflowRun,
}: Pick<OrchestrationV2ThreadShell, "delegatedFrom" | "lineage" | "workflowRun">):
  | string
  | undefined =>
  lineage.relationshipToParent === "subagent" ||
  delegatedFrom !== undefined ||
  workflowRun !== undefined
    ? `A delegated task cannot arm a watch, since ending its turn to wait looks finished. ${INSTEAD}`
    : undefined;

/** For a thread `mayArmWatches` allows. The rest have no `awakes_watch`, or are refused one. */
export const WATCH_INSTRUCTIONS =
  "To wait for something you didn't start, other than a pull request or a reply, or that must survive a restart, arm `awakes_watch`; Monitor is for what you started that ends soon.";

/** Whether a thread's session lists `awakes_watch` and T3 takes the watches it arms. */
export const mayArmWatches = (
  thread: Pick<OrchestrationV2ThreadShell, "delegatedFrom" | "id" | "lineage" | "workflowRun">,
  session: { readonly subagent?: boolean } | undefined,
): boolean =>
  session !== undefined &&
  session.subagent !== true &&
  isAwakesAllowedForThread(thread.id) &&
  delegatedRefusal(thread) === undefined;

const ARMS: ReadonlySet<unknown> = new Set(["start", "repeat", "machine"]);

/**
 * Claude runs its own subagents inside the parent's session, where they share its credential, so
 * T3 Code's tools cannot tell them apart. Claude can: only a subagent's call names an agent.
 */
const refuseFromSubagent: HookCallback = (input) => {
  if (
    input.hook_event_name !== "PreToolUse" ||
    input.agent_id === undefined ||
    typeof input.tool_input !== "object" ||
    input.tool_input === null ||
    !ARMS.has(Reflect.get(input.tool_input, "action"))
  ) {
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

/** For a Claude session that has T3 Code's tools under `serverName`. */
export const claudeWatchHooks = (
  serverName: string,
): { readonly PreToolUse?: Array<HookCallbackMatcher> } =>
  isAwakesEnabled()
    ? { PreToolUse: [{ matcher: `mcp__${serverName}__awakes_watch`, hooks: [refuseFromSubagent] }] }
    : {};
