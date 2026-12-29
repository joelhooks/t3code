/**
 * Answers `t3_thread_read` for the made-up threads in a case's `world.threads`. Cases hold only
 * what happened. The shape an agent gets, such as which fields are left out, is the checkout's.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpThreadReadResult } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { threadReadPageFor } from "../../apps/server/src/mcp/OrchestratorMcpService.ts";

export const WorldThread = Schema.Struct({
  threadId: Schema.String,
  title: Schema.String,
  status: Schema.Literals(["running", "completed"]),
  /** In order. A step is a message or a command; it completed unless `status` says otherwise. */
  steps: Schema.Array(
    Schema.Union([
      Schema.Struct({ user: Schema.String }),
      Schema.Struct({ agent: Schema.String }),
      Schema.Struct({
        command: Schema.String,
        output: Schema.String,
        status: Schema.optional(Schema.Literals(["running", "failed"])),
      }),
    ]),
  ),
});
type WorldThread = typeof WorldThread.Type;

const decodeRead = Schema.decodeUnknownSync(OrchestratorMcpThreadReadResult);
const START = DateTime.makeUnsafe("2026-10-24T11:20:00.000Z");
const at = (step: number) =>
  DateTime.formatIso(DateTime.addDuration(START, `${step * 47} seconds`));

const itemOf = (thread: WorldThread, runId: string, position: number) => {
  const step = thread.steps[position]!;
  const key = `${thread.threadId.slice(0, 8)}:${position}`;
  const common = {
    position,
    visibility: "local",
    sourceThreadId: thread.threadId,
    itemId: `turn-item:${key}`,
    runId,
    title: null,
    textTruncated: false,
    updatedAt: at(position + 1),
  };
  if ("command" in step) {
    return {
      ...common,
      messageId: null,
      createdBy: null,
      creationSource: null,
      type: "command_execution",
      status: step.status ?? "completed",
      text: `$ ${step.command}\n${step.output}`,
      commandInput: step.command,
      commandOutput: step.output,
    };
  }
  const user = "user" in step;
  return {
    ...common,
    messageId: `message:${key}`,
    createdBy: user ? "user" : "agent",
    creationSource: user ? "web" : "provider",
    type: user ? "user_message" : "assistant_message",
    status: "completed",
    text: user ? step.user : step.agent,
  };
};

const count = (value: unknown, fallback: number, max: number) =>
  typeof value === "number" ? Math.min(value, max) : fallback;

/** What T3 returns to a thread's agent for this read. Texts are short, so none is cut. */
export const readWorldThread = (
  thread: WorldThread,
  input: Readonly<Record<string, unknown>>,
  environmentId: EnvironmentId,
) => {
  const runId = `run:thread:${thread.threadId}:ordinal:1`;
  const running = thread.status === "running";
  const all = thread.steps.map((_, position) => itemOf(thread, runId, position));
  const view = all.filter((item) => input.view === "activity" || item.messageId !== null);
  const after = typeof input.afterPosition === "number" ? input.afterPosition : undefined;
  const before = typeof input.beforePosition === "number" ? input.beforePosition : undefined;
  const limit = count(input.limit, 10, 100);
  const newestFirst = before !== undefined || after === undefined;
  const matching = view.filter(
    ({ position }) => position > (after ?? -1) && position < (before ?? all.length),
  );
  const items =
    input.itemId !== undefined
      ? all.filter((item) => item.itemId === input.itemId)
      : newestFirst
        ? matching.slice(-limit)
        : matching.slice(0, limit);
  const first = items[0]?.position;
  const last = items.at(-1)?.position;
  const paged = input.itemId === undefined;
  const firstPage = after === undefined && paged && (before ?? all.length) >= all.length;
  const read = decodeRead({
    thread: {
      threadId: thread.threadId,
      projectId: "project-acme-app",
      title: thread.title,
      link: formatThreadLink(
        { environmentId, threadId: ThreadId.make(thread.threadId) },
        thread.title,
      ),
      createdBy: "user",
      creationSource: "web",
      status: thread.status,
      latestRunId: runId,
      activeRunId: running ? runId : null,
      providerInstanceId: "codex",
      model: "gpt-6.1-sol",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      titleRegeneration: null,
      branch: null,
      worktreePath: null,
      parentThreadId: null,
      relationshipToParent: null,
      runCount: 1,
      itemCount: all.length,
      pendingRequestCount: 0,
      archived: false,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      createdAt: at(0),
      updatedAt: at(all.length),
    },
    recentRuns:
      count(input.runLimit, firstPage ? 1 : 0, 50) === 0
        ? []
        : [
            {
              runId,
              ordinal: 1,
              status: thread.status,
              providerInstanceId: "codex",
              model: "gpt-6.1-sol",
              requestedAt: at(0),
              startedAt: at(0),
              completedAt: running ? null : at(all.length),
            },
          ],
    items,
    nextPosition: last ?? null,
    hasMore: paged && view.some(({ position }) => position > Math.max(last ?? -1, after ?? -1)),
    ...(paged && first !== undefined && view.some(({ position }) => position < first)
      ? { earlierPosition: first }
      : {}),
  });
  return threadReadPageFor(
    {
      thread: {
        threadId: ThreadId.make("mcp-tool-use-eval"),
        providerSessionId: "mcp-tool-use-eval",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      },
    },
    input,
    read,
  );
};
