import type { PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  callingSession,
  claudeWatchHooks,
  delegatedRefusal,
  mayArmWatches,
  subagentRefusal,
} from "./subagents.ts";

const id = ThreadId.make("thread:own");
const parent = ThreadId.make("thread:parent");
const environmentId = EnvironmentId.make("elsewhere");
const own = {
  id,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
} as const;
const CLAUDE = { identifiesSubagentCalls: true };

beforeEach(() => {
  vi.stubEnv("T3CODE_AWAKES_ENABLED", "1");
  vi.stubEnv("T3CODE_AWAKES_ALLOWED_THREADS", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("which threads may arm a watch", () => {
  const delegated = [
    { ...own, delegatedFrom: { environmentId, threadId: parent, title: "Parent" } },
    { ...own, workflowRun: { environmentId, runId: "1", workflow: "release", step: "build" } },
    {
      ...own,
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
    },
  ] as const;

  it("goes by whether T3 Code can refuse the provider's own subagents, unless it is named", () => {
    expect(mayArmWatches(own, CLAUDE)).toBe(true);
    // A provider that says nothing, as every new one does, is not let in.
    expect(mayArmWatches(own, {})).toBe(false);
    expect(mayArmWatches(own, { identifiesSubagentCalls: false })).toBe(false);

    vi.stubEnv("T3CODE_AWAKES_ALLOWED_THREADS", `${id},thread:another`);
    expect(mayArmWatches(own, {})).toBe(true);
    vi.stubEnv("T3CODE_AWAKES_ALLOWED_THREADS", "thread:another");
    expect(mayArmWatches(own, CLAUDE)).toBe(false);
    vi.stubEnv("T3CODE_AWAKES_ENABLED", "0");
    expect(mayArmWatches(own, CLAUDE)).toBe(false);
  });

  it("leaves out delegated threads, but not one that only T3 Code's tools launched", () => {
    vi.stubEnv("T3CODE_AWAKES_ALLOWED_THREADS", id);
    for (const thread of delegated) {
      expect(delegatedRefusal(thread)).toContain("A delegated task cannot arm a watch");
      expect(mayArmWatches(thread, CLAUDE)).toBe(false);
    }
    // Such a thread holds nulls at runtime, which its type does not show.
    const launched = { ...own, delegatedFrom: null, workflowRun: null } as unknown as typeof own;
    expect(delegatedRefusal(launched)).toBeUndefined();
    expect(mayArmWatches(launched, CLAUDE)).toBe(true);
  });
});

describe("whose call arms a watch", () => {
  const ask = async (callId: string, change: Partial<PreToolUseHookInput> = {}) => {
    const hook = claudeWatchHooks("t3-code").PreToolUse?.[0]?.hooks[0];
    const input = {
      hook_event_name: "PreToolUse",
      session_id: "session",
      transcript_path: "",
      cwd: "/work",
      tool_name: "mcp__t3-code__awakes_watch",
      tool_input: { action: "start" },
      tool_use_id: callId,
      ...change,
    } satisfies PreToolUseHookInput;
    return hook?.(input, callId, { signal: new AbortController().signal });
  };
  const refusalOf = (callId: string) =>
    subagentRefusal(id, { "claudecode/toolUseId": callId, progressToken: 2 });

  it("takes only a call that Claude's hook saw the main agent make", async () => {
    await expect(ask("main", { session_id: "job" })).resolves.toEqual({});
    expect(refusalOf("main")).toBeUndefined();
    expect(callingSession({ "claudecode/toolUseId": "main" })).toBe("job");
    expect(callingSession(undefined)).toBeUndefined();

    await expect(ask("helper", { agent_id: "agent-1" })).resolves.toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
    expect(refusalOf("helper")).toContain("a subagent of yours");
    // What a call that arms nothing leaves behind must not count for one that does.
    await ask("listing", { tool_input: { action: "list" } });
    expect(refusalOf("listing")).toContain("a subagent of yours");
  });

  it("knows who watches a pull request, also without awakes", async () => {
    vi.stubEnv("T3CODE_AWAKES_ENABLED", undefined);
    const { PreToolUse } = claudeWatchHooks("t3-code");
    expect(PreToolUse?.map(({ matcher }) => matcher)).toEqual(["mcp__t3-code__watch_pull_request"]);
    const input = {
      hook_event_name: "PreToolUse",
      session_id: "job",
      transcript_path: "",
      cwd: "/work",
      tool_name: "mcp__t3-code__watch_pull_request",
      tool_input: {},
      tool_use_id: "watching",
    } satisfies PreToolUseHookInput;
    const { signal } = new AbortController();
    await expect(PreToolUse?.[0]?.hooks[0]?.(input, "watching", { signal })).resolves.toEqual({});
    expect(callingSession({ "claudecode/toolUseId": "watching" })).toBe("job");
  });

  it("refuses when no hook ran, for a named thread too, and without any proof", () => {
    vi.stubEnv("T3CODE_AWAKES_ALLOWED_THREADS", id);
    expect(refusalOf("bare")).toContain("bare mode turns them off");
    // A named thread on a provider that proves nothing works as it did before providers counted.
    expect(subagentRefusal(id, undefined)).toBeUndefined();
    vi.stubEnv("T3CODE_AWAKES_ALLOWED_THREADS", undefined);
    expect(subagentRefusal(id, undefined)).toContain("T3 Code armed no watch");
    expect(subagentRefusal(id, { threadId: "native" })).toContain("T3 Code armed no watch");
  });
});
