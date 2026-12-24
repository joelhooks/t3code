import type { MessageId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestrationV2MessageDelivery } from "@t3tools/contracts/forkOrchestration";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";

import { isSlashCommandMessage, quoteSlashCommands } from "./ContextHandoffDelivery.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const LEADING_COMMAND = /^\s*(?:\/|\p{Sc}[a-zA-Z0-9:_-]*[a-zA-Z])/u;
const MAX_REPLY_EXCERPT_CHARS = 400;
const MAX_FORK_ANCESTORS = 8;

function extractReplyExcerpt(
  target: Pick<OrchestrationV2ConversationMessage, "role" | "text" | "context">,
): string {
  const rawText =
    target.role === "user" ? (target.context?.guest?.text ?? target.text) : target.text;
  const cleaned = (
    target.role === "user"
      ? replaceComposerContextReferences(rawText, (ref) => ref.label || ref.kind)
      : rawText
  )
    .replace(/\s+/gu, " ")
    .trim();
  if (cleaned === "") return "";
  const safe = quoteSlashCommands(cleaned);
  return safe.length > MAX_REPLY_EXCERPT_CHARS
    ? `${safe
        .slice(0, MAX_REPLY_EXCERPT_CHARS - 1)
        .toWellFormed()
        .trimEnd()}…`
    : safe;
}

export function formatReplyContextBlock(
  target: Pick<OrchestrationV2ConversationMessage, "role" | "text" | "context">,
): string | null {
  if (target.role !== "user" && target.role !== "assistant") return null;
  const excerpt = extractReplyExcerpt(target);
  if (excerpt === "") return null;
  return `[Replying to earlier ${target.role} message: ${JSON.stringify(excerpt)}]`;
}

const findVisibleReplyTarget = Effect.fn("orchestrationV2.findVisibleReplyTarget")(function* (
  threadId: ThreadId,
  replyToMessageId: MessageId,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  let currentThreadId: ThreadId | null = threadId;
  const visited = new Set<ThreadId>();
  for (let depth = 0; depth <= MAX_FORK_ANCESTORS && currentThreadId !== null; depth += 1) {
    if (visited.has(currentThreadId)) break;
    visited.add(currentThreadId);
    const visible = yield* store
      .hasVisibleMessage(currentThreadId, replyToMessageId)
      .pipe(Effect.orElseSucceed(() => false));
    if (visible) {
      const messages = yield* store
        .getMessagesById(currentThreadId, [replyToMessageId])
        .pipe(Effect.orElseSucceed(() => new Map<MessageId, OrchestrationV2ConversationMessage>()));
      const found = messages.get(replyToMessageId);
      if (found !== undefined) return found;
    }
    const thread: OrchestrationV2AppThread | null = yield* store
      .getThread(currentThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    currentThreadId =
      thread?.forkedFrom?.type === "run" && thread.lineage.sideChat !== true
        ? thread.forkedFrom.threadId
        : null;
  }
  return undefined;
});

/**
 * Prepends a bounded quoted-reply block to the provider prompt when a message targets an earlier
 * visible message in the thread (or its inherited fork chain). Stored timeline text stays untouched.
 */
export const withReplyContext = Effect.fn("orchestrationV2.withReplyContext")(function* (input: {
  readonly threadId: ThreadId;
  readonly message: {
    readonly id?: MessageId | TurnItemId;
    readonly messageId?: MessageId;
    readonly createdBy?: OrchestrationV2ConversationMessage["createdBy"];
    readonly text: string;
    readonly context?: OrchestrationV2ConversationMessage["context"];
    readonly delivery?: OrchestrationV2MessageDelivery | undefined;
  };
  readonly text: string;
}) {
  if (input.message.createdBy !== undefined && input.message.createdBy !== "user") {
    return input.text;
  }
  const replyToMessageId = input.message.delivery?.replyToMessageId;
  if (replyToMessageId === undefined) return input.text;
  const selfId = input.message.messageId ?? input.message.id;
  if (selfId !== undefined && String(replyToMessageId) === String(selfId)) return input.text;
  if (
    LEADING_COMMAND.test(input.text) ||
    isSlashCommandMessage({ role: "user", text: input.message.text }) ||
    input.message.context?.records.some((record) => record.kind === "response") === true
  ) {
    return input.text;
  }
  const target = yield* findVisibleReplyTarget(input.threadId, replyToMessageId);
  if (target === undefined) return input.text;
  const block = formatReplyContextBlock(target);
  if (block === null) return input.text;
  return input.text === "" ? block : `${block}\n\n${input.text}`;
});
