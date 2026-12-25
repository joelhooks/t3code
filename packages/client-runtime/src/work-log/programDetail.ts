import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  resolveT3McpToolDefinition,
  resolveT3McpToolId,
} from "@t3tools/shared/t3McpToolPresentation";
import { mSource, msg, part, plural, select } from "gt-i18n";
import type { M } from "gt-i18n";

import { textFromBlocks } from "./itemDetail.ts";
import { t3ToolSentence } from "./t3ToolSentences.ts";

export interface ProgramStep {
  readonly text: string;
  readonly failed: boolean;
}

/** What an opened program row shows first. The code and the raw result stay behind a fold. */
export interface ProgramDetail {
  readonly steps: ReadonlyArray<ProgramStep>;
  readonly error: string | null;
}

const CALL = /^\d+ (\S+) (?:(\S+) )?(ok|failed|unfinished)(?:: ([\s\S]*))?$/;
const CUT_CALLS = /^… (\d+) calls in all$/;

type CallStatus = "completed" | "failed" | "stopped";
const CALL_STATUS: Readonly<Record<string, CallStatus>> = {
  ok: "completed",
  failed: "failed",
  unfinished: "stopped",
};

/** The tool table names these tools only as "Organize a thread" and "Update T3 thread metadata". */
function threadActionSentence(action: string | undefined, status: CallStatus) {
  switch (action) {
    case "rename":
      return msg`${select({ status }, { completed: "Renamed a thread", failed: "Failed to rename a thread", other: "Stopped renaming a thread" })}`;
    case "group":
      return msg`${select({ status }, { completed: "Grouped a thread", failed: "Failed to group a thread", other: "Stopped grouping a thread" })}`;
    case "ungroup":
      return msg`${select({ status }, { completed: "Ungrouped a thread", failed: "Failed to ungroup a thread", other: "Stopped ungrouping a thread" })}`;
    case "pin":
      return msg`${select({ status }, { completed: "Pinned a thread", failed: "Failed to pin a thread", other: "Stopped pinning a thread" })}`;
    case "unpin":
      return msg`${select({ status }, { completed: "Unpinned a thread", failed: "Failed to unpin a thread", other: "Stopped unpinning a thread" })}`;
    case "snooze":
      return msg`${select({ status }, { completed: "Snoozed a thread", failed: "Failed to snooze a thread", other: "Stopped snoozing a thread" })}`;
    case "unsnooze":
      return msg`${select({ status }, { completed: "Unsnoozed a thread", failed: "Failed to unsnooze a thread", other: "Stopped unsnoozing a thread" })}`;
    case "unsettle":
      return msg`${select({ status }, { completed: "Unsettled a thread", failed: "Failed to unsettle a thread", other: "Stopped unsettling a thread" })}`;
    case "unarchive":
      return msg`${select({ status }, { completed: "Unarchived a thread", failed: "Failed to unarchive a thread", other: "Stopped unarchiving a thread" })}`;
    case "mark_unread":
      return msg`${select({ status }, { completed: "Marked a thread unread", failed: "Failed to mark a thread unread", other: "Stopped marking a thread unread" })}`;
    default:
      return undefined;
  }
}

function callText(tool: string, action: string | undefined, status: CallStatus, resolve: M) {
  const threadAction = threadActionSentence(action, status);
  if (threadAction !== undefined) return resolve(threadAction);
  const definition = resolveT3McpToolDefinition(tool, { action });
  const sentence = definition === null ? undefined : t3ToolSentence(definition.labels);
  return sentence === undefined ? tool : resolve(sentence.detail({ status }));
}

/** The first sentence, without the runtime's `script: ` prefix or the schema a bad call quotes. */
function errorSentence(error: string): string {
  const line = error
    .replace(/^[a-z]+: /, "")
    .split("\n", 1)[0]!
    .trim();
  return /^.+?[.!?](?=\s)/.exec(line)?.[0] ?? line;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function programResult(output: unknown): Record<string, unknown> | undefined {
  if (isRecord(output) && isRecord(output.structuredContent)) return output.structuredContent;
  const text = textFromBlocks(output, 0, []);
  if (text === null) return isRecord(output) ? output : undefined;
  try {
    // Claude Code prefixes a failed result.
    const parsed: unknown = JSON.parse(text.replace(/^Error: /, ""));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function isProgramItem(item: OrchestrationV2TurnItem): boolean {
  return item.type === "dynamic_tool" && resolveT3McpToolId(item.toolName) === "tool_execute";
}

/** Null while a result is missing or has another shape; the row then shows its call and result. */
export function programDetail(
  item: OrchestrationV2TurnItem,
  resolve: M = mSource,
): ProgramDetail | null {
  if (item.type !== "dynamic_tool" || !isProgramItem(item) || item.outputOmitted === true) {
    return null;
  }
  const result = programResult(item.output);
  if (!Array.isArray(result?.calls)) return null;
  const error =
    typeof result.error === "string" && result.error.trim() ? errorSentence(result.error) : null;

  const steps: Array<ProgramStep & { readonly times: number }> = [];
  for (const line of result.calls) {
    if (typeof line !== "string") return null;
    const cut = CUT_CALLS.exec(line);
    if (cut !== null) {
      const count = Number(cut[1]) - (result.calls.length - 1);
      const text = resolve(
        msg`${plural({ count }, { one: part`${{ count }} more call`, other: part`${{ count }} more calls` })}`,
      );
      steps.push({ text, failed: false, times: 1 });
      continue;
    }
    const [, tool, action, state, message] = CALL.exec(line) ?? [];
    if (tool === undefined || state === undefined) return null;
    const status = CALL_STATUS[state]!;
    const what = callText(tool, action, status, resolve);
    const why = message === undefined ? "" : errorSentence(message);
    // The call that ended the program has the program's own error, which stands below the list.
    const text = why === "" || error?.startsWith(why.replace(/…$/, "")) ? what : `${what}: ${why}`;
    const last = steps.at(-1);
    if (last?.text === text) steps[steps.length - 1] = { ...last, times: last.times + 1 };
    else steps.push({ text, failed: status === "failed", times: 1 });
  }
  if (steps.length === 0 && error === null) return null;
  return {
    steps: steps.map(({ text, failed, times }) => ({
      text: times === 1 ? text : `${text} ×${times}`,
      failed,
    })),
    error,
  };
}
