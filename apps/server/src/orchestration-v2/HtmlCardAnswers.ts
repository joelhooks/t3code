import type { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isMovedThreadId,
  type OrchestrationV2AnsweredHtmlCard,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2HtmlCardAction,
  OrchestrationV2TurnItemJson,
} from "@t3tools/contracts/orchestrationV2";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  parseAttachmentUuid,
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import { senderOf } from "./messageSender.ts";

const decodeItem = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2TurnItemJson));
type Selection = Pick<OrchestrationV2HtmlCardAction, "attachmentId" | "actionIndex">;

export const resolve = Effect.fn("HtmlCardAnswers.resolve")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  selection: Selection,
) {
  const { attachmentId, actionIndex } = selection;
  const cardRef = parseAttachmentUuid(attachmentId)?.slice(0, 8);
  if (
    isMovedThreadId(threadId) ||
    !cardRef ||
    !attachmentId.endsWith("-html") ||
    parseThreadSegmentFromAttachmentId(attachmentId) !== toSafeThreadAttachmentSegment(threadId)
  ) {
    return "This HTML card cannot be answered in this thread.";
  }
  // Inherited rows live under their source thread. Never consult the joined visible timeline.
  const rows = yield* sql<{ payload_json: string }>`
    SELECT item.payload_json FROM orchestration_v2_projection_turn_items item
    JOIN orchestration_v2_projection_runs run ON run.thread_id = item.thread_id AND run.run_id = item.run_id
    WHERE item.thread_id = ${threadId} AND item.type = 'dynamic_tool' AND item.status = 'completed'
      AND run.status <> 'rolled_back' AND item.inline_work_output = 1
      AND instr(item.payload_json, ${attachmentId}) > 0
  `;
  for (const row of rows) {
    const item = yield* decodeItem(row.payload_json);
    if (item.type !== "dynamic_tool" || item.threadId !== threadId || item.status !== "completed")
      continue;
    const page = htmlRenderFromToolItem(item);
    if (page?.attachmentId !== attachmentId) continue;
    const label = page.actions?.[actionIndex - 1];
    if (!label || page.cardRef !== cardRef) return "This HTML card does not have that action.";
    return { attachmentId, cardRef, actionIndex, label };
  }
  return "This HTML card is no longer available in this thread.";
});

// Called only inside the receipt and event transaction, after receipt replay has been ruled out.
export const reserve = Effect.fn("HtmlCardAnswers.reserve")(function* (
  sql: SqlClient.SqlClient,
  commandId: CommandId,
  message: OrchestrationV2ConversationMessage,
) {
  const action = message.htmlCardAction;
  const sender = senderOf(message)?.sentBy;
  if (!action || !sender) return "Missing HTML card answer or sender.";
  const current = yield* resolve(sql, message.threadId, action);
  if (typeof current === "string") return current;
  if (current.label !== action.label || current.cardRef !== action.cardRef)
    return "This HTML card changed. Reload the thread.";
  const inserted = yield* sql`
    INSERT INTO orchestration_v2_html_card_answers
    (attachment_id,thread_id,card_ref,action_index,label,command_id,message_id,answered_by_session_id,
      answered_by_subject,answered_by_method,answered_by_proof_key_thumbprint,answered_at)
    VALUES (${action.attachmentId},${message.threadId},${action.cardRef},${action.actionIndex},${action.label},
      ${commandId},${message.id},${sender.sessionId},${sender.subject},${sender.method},${sender.proofKeyThumbprint ?? null},${DateTime.formatIso(message.createdAt)})
    ON CONFLICT(attachment_id) DO NOTHING RETURNING attachment_id
  `;
  return inserted.length === 0
    ? "already_answered: This HTML card has already been answered."
    : undefined;
});

export const read = Effect.fn("HtmlCardAnswers.read")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const answeredHtmlCards = yield* sql<OrchestrationV2AnsweredHtmlCard>`
    SELECT attachment_id AS attachmentId, card_ref AS cardRef, action_index AS actionIndex,
      label, answered_at AS answeredAt FROM orchestration_v2_html_card_answers
    WHERE thread_id = ${threadId} ORDER BY answered_at
  `;
  return answeredHtmlCards.length ? { answeredHtmlCards } : {};
});
