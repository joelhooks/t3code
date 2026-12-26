import {
  MessageId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { handoffByteCap, handoffTotalByteCap } from "@t3tools/provider-core/server/handoffBudget";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  stillRunningContext,
  withInlineContext,
} from "../../apps/server/src/orchestration-v2/ContextHandoffDelivery.ts";
import {
  handoffCoverage,
  handoffMessages,
  renderHandoff,
  runRanges,
  selectHandoffHistory,
} from "../../apps/server/src/orchestration-v2/handoffHistory.ts";
import type { Case } from "./cases.ts";

const threadId = ThreadId.make("thread:acme-app");
const providerThreadId = ProviderThreadId.make("provider-thread:previous");
const selection = { instanceId: ProviderInstanceId.make("previous"), model: "previous-model" };
const TOKEN_CAP = 16_000;

/** The stored turns of a case, as the server would read them at the switch. */
export function storedThread(entry: Pick<Case, "turns">) {
  const at = (index: number) =>
    DateTime.add(DateTime.makeUnsafe("2026-01-05T09:00:00.000Z"), { minutes: index * 20 });
  const runs = entry.turns.map((turn, index): OrchestrationV2Run => ({
    id: RunId.make(`run:${index + 1}`),
    threadId,
    ordinal: index + 1,
    providerInstanceId: selection.instanceId,
    modelSelection: selection,
    providerThreadId,
    userMessageId: MessageId.make(`message:user:${index + 1}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: turn.status === "waiting" ? "running" : (turn.status ?? "completed"),
    requestedAt: at(index),
    startedAt: at(index),
    completedAt: at(index),
    checkpointId: null,
    contextHandoffId: null,
  }));
  const items = entry.turns.flatMap((turn, index): ReadonlyArray<OrchestrationV2TurnItem> => {
    const base = {
      threadId,
      runId: runs[index]!.id,
      nodeId: null,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      status: "completed" as const,
      title: null,
      startedAt: at(index),
      completedAt: at(index),
      updatedAt: at(index),
    };
    return [
      {
        ...base,
        id: TurnItemId.make(`turn-item:user:${index + 1}`),
        ordinal: index * 2,
        type: "user_message",
        messageId: runs[index]!.userMessageId,
        inputIntent: "turn_start",
        text: turn.text,
        attachments: [],
        ...(turn.from === "agent"
          ? {
              createdBy: "agent",
              creationSource: "mcp",
              senderThreadId: ThreadId.make("thread:docs-worker"),
            }
          : {
              createdBy: "user",
              creationSource:
                turn.from === "card"
                  ? "html_card"
                  : turn.from === "unsigned-answer"
                    ? "server"
                    : "web",
            }),
        ...(turn.from === "unsigned-answer"
          ? { messageId: MessageId.make(`async-answer:question-${index + 1}`) }
          : {}),
      },
      ...(turn.answer === undefined
        ? []
        : [
            {
              ...base,
              id: TurnItemId.make(`turn-item:assistant:${index + 1}`),
              ordinal: index * 2 + 1,
              type: "assistant_message" as const,
              messageId: MessageId.make(`message:assistant:${index + 1}`),
              text: turn.answer,
              streaming: false,
            },
          ]),
    ];
  });
  return { runs, items };
}

/** The first prompt after the switch, built by the server's own code. */
export const switchPrompt = Effect.fn("evaluateModelSwitch.prompt")(function* (
  entry: Pick<Case, "turns" | "prompt" | "own" | "running">,
  messageFirst = false,
) {
  const { runs, items: stored } = storedThread(entry);
  const missed = runs.filter((run) => !entry.own?.includes(run.ordinal));
  // T3 leaves a message that still waits out of the handoff and sends it after the turn.
  const waits = runs.filter((_run, index) => entry.turns[index]?.status === "waiting");
  const items = stored.filter(
    (item) =>
      missed.some((run) => run.id === item.runId) && !waits.some((run) => run.id === item.runId),
  );
  const messages = yield* handoffMessages({
    items,
    runs,
    director: null,
    secretFilesDir: "/home/user/.t3/secrets/files",
  });
  const selected = selectHandoffHistory({
    messages,
    coverage: handoffCoverage({
      threadId,
      coveredRunOrdinals: { from: missed[0]!.ordinal, to: missed.at(-1)!.ordinal },
      coveredRuns: runRanges(missed.map((run) => run.ordinal)),
      messages,
      returning: entry.own !== undefined,
    }),
    budget: handoffTotalByteCap(TOKEN_CAP),
    fill: handoffByteCap(TOKEN_CAP),
    messageFirst,
  });
  const history = renderHandoff(selected);
  const { running } = entry;
  const still = running === undefined ? [] : [stillRunningContext(running.from, running.names)];
  return messageFirst
    ? withInlineContext(still.join(""), entry.prompt, false, history)
    : withInlineContext([history, ...still].join("\n\n"), entry.prompt);
});
