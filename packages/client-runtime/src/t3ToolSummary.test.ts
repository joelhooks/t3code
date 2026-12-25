import { describe, expect, it } from "vite-plus/test";

import { summarizeT3ToolCalls, type T3ToolSummaryCall } from "./t3ToolSummary.ts";

function completed(input: unknown, output?: unknown): T3ToolSummaryCall {
  return { input, output, outcome: "completed" };
}

describe("summarizeT3ToolCalls", () => {
  it("counts recipients across broadcasts and reports partial failures", () => {
    const sent = completed({}, { structuredContent: { results: [{ ok: true }, { ok: true }] } });
    const partial = completed({}, [
      { type: "text", text: JSON.stringify({ results: [{ ok: true }, { ok: false }] }) },
    ]);
    expect(summarizeT3ToolCalls("thread-broadcast", [sent])).toEqual({
      label: "Broadcast to 2 threads",
      failedCount: 0,
    });
    expect(summarizeT3ToolCalls("thread-broadcast", [sent, partial])).toEqual({
      label: "Broadcast · 3 delivered, 1 failed",
      failedCount: 1,
    });
  });

  it("excludes failed and unfinished sends even if the provider reports completed", () => {
    const calls: T3ToolSummaryCall[] = [
      completed({ threadId: "success" }, { messageId: "ok", threadId: "success" }),
      completed(
        { threadId: "failed" },
        { isError: true, structuredContent: { threadId: "failed" } },
      ),
      completed({ threadId: "failed" }, [
        { type: "text", text: JSON.stringify({ _tag: "OrchestratorMcpFailure" }) },
      ]),
      { input: { threadId: "cancelled" }, output: undefined, outcome: "unfinished" },
    ];
    expect(summarizeT3ToolCalls("thread-send", calls)).toEqual({
      label: "Sent 1 message to 1 thread",
      failedCount: 2,
    });
    expect(summarizeT3ToolCalls("thread-send", [calls[1]!])).toEqual({
      label: "Tried to send 1 message to 1 thread",
      failedCount: 1,
    });
  });

  it("counts failed programs next to the ones that ran", () => {
    const ran = completed({ code: "return 1;" }, { structuredContent: { ok: true, calls: [] } });
    const failed = completed(
      { code: "throw 1;" },
      'Error: {"ok":false,"error":"script: 1","calls":[]}',
    );
    const calls: T3ToolSummaryCall[] = [
      ran,
      { ...failed, outcome: "failed" },
      { input: {}, output: undefined, outcome: "unfinished" },
    ];
    expect(summarizeT3ToolCalls("tool-execute", calls)).toEqual({
      label: "Ran 1 T3 program, 1 failed",
      failedCount: 1,
    });
    expect(summarizeT3ToolCalls("tool-execute", [ran, ran]).label).toBe("Ran 2 T3 programs");
    expect(summarizeT3ToolCalls("tool-execute", [calls[1]!]).label).toBe(
      "Tried to run 1 T3 program",
    );
  });

  it("names a program's most important change, and what a failed one had already done", () => {
    const program = (tally: Record<string, number>, isError = false) =>
      completed({ code: "" }, { _meta: { "t3/programTally": tally }, isError });
    const label = (...calls: T3ToolSummaryCall[]) =>
      summarizeT3ToolCalls("tool-execute", calls).label;
    expect(label(program({ read: 5, rename: 1 }))).toBe(
      "Ran a T3 program: renamed 1 thread, read 5 threads",
    );
    expect(label(program({ read: 5, pin: 2, linkIssue: 3, rename: 4 }))).toBe(
      "Ran a T3 program: renamed 4 threads, 5 more",
    );
    expect(label(program({ read: 5, rename: 1 }, true))).toBe(
      "T3 program failed, but renamed 1 thread",
    );
    expect(label(program({ read: 5 }, true))).toBe("Tried to run 1 T3 program");
    expect(label(program({ rename: 1, read: 5 }), program({ rename: 2 }, true))).toBe(
      "Ran 1 T3 program, 1 failed: renamed 3 threads",
    );
  });

  it("does not confuse a child's failure or wait timeout with failure of the orchestration call", () => {
    const failedChild = { taskId: "task-1", status: "failed", summary: "command not found" };
    expect(
      summarizeT3ToolCalls("delegate", [completed({}, failedChild), completed({}, failedChild)]),
    ).toEqual({
      label: "Delegated 1 task",
      failedCount: 0,
    });
    expect(
      summarizeT3ToolCalls(
        "task-status",
        Array.from({ length: 4 }, () => completed({ taskId: "task-1" }, failedChild)),
      ).label,
    ).toBe("Checked task status 4 times");
    expect(
      summarizeT3ToolCalls("thread-wait", [
        completed({ threadId: "thread-1" }, { threadId: "thread-1", timedOut: true }),
      ]),
    ).toEqual({
      label: "Waited on 1 thread",
      failedCount: 0,
    });
  });
});
