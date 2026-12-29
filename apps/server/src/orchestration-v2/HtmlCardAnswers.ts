import { CommandId, type ThreadId, type TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  isMovedThreadId,
  type HtmlCardSelection,
  OrchestrationV2OfferedHtmlCard,
  type OrchestrationV2AnsweredHtmlCard,
  type OrchestrationV2ConversationMessage,
  OrchestrationV2TurnItemJson,
} from "@t3tools/contracts/orchestrationV2";
import { htmlRenderFromToolItem, isHtmlRenderTool } from "@t3tools/shared/toolOutput";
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
const decodeActions = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2OfferedHtmlCard.fields.actions),
);
type OfferRow = { attachmentId: string; cardRef: string; actions_json: string };
const decodeOffer = Effect.fnUntraced(function* (row: OfferRow) {
  return {
    attachmentId: row.attachmentId,
    cardRef: row.cardRef,
    actions: yield* decodeActions(row.actions_json),
  };
});

export const offerQuery = (sql: SqlClient.SqlClient, threadId: ThreadId, attachmentId: string) =>
  sql<OfferRow>`SELECT attachment_id AS attachmentId, card_ref AS cardRef, actions_json
    FROM orchestration_v2_html_card_offers
    WHERE attachment_id = ${attachmentId} AND thread_id = ${threadId}`;

export const offer = Effect.fn("HtmlCardAnswers.offer")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  attachmentId: string,
) {
  const [row] = yield* offerQuery(sql, threadId, attachmentId);
  return row && (yield* decodeOffer(row));
});

export const itemQuery = (sql: SqlClient.SqlClient, threadId: ThreadId, turnItemId: TurnItemId) =>
  sql<{ payload_json: string }>`
    SELECT item.payload_json FROM orchestration_v2_projection_turn_items item
    JOIN orchestration_v2_projection_runs run ON run.thread_id = item.thread_id AND run.run_id = item.run_id
    WHERE item.thread_id = ${threadId} AND item.turn_item_id = ${turnItemId}
      AND item.type = 'dynamic_tool' AND item.status = 'completed'
      AND run.status <> 'rolled_back' AND item.inline_work_output = 1
  `;

export const priorAnswer = Effect.fn("HtmlCardAnswers.priorAnswer")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  messageId: string,
  selection: HtmlCardSelection,
) {
  const [row] = yield* sql<{
    command_id: string;
    message_id: string;
    action_index: number;
    label: string;
  }>`
    SELECT command_id, message_id, action_index, label FROM orchestration_v2_html_card_answers
    WHERE thread_id = ${threadId} AND attachment_id = ${selection.attachmentId}`;
  if (!row) return;
  if (row.message_id === messageId && row.action_index === selection.actionIndex)
    return { commandId: CommandId.make(row.command_id) };
  return `This card was already answered: ${row.label}`;
});

export const resolve = Effect.fn("HtmlCardAnswers.resolve")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  selection: HtmlCardSelection,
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
  const [row] = yield* itemQuery(sql, threadId, selection.turnItemId);
  const item = row && (yield* decodeItem(row.payload_json));
  if (
    !item ||
    item.type !== "dynamic_tool" ||
    item.id !== selection.turnItemId ||
    item.threadId !== threadId ||
    item.status !== "completed" ||
    !isHtmlRenderTool(item.toolName) ||
    htmlRenderFromToolItem(item)?.attachmentId !== attachmentId
  )
    return "This HTML card is no longer available in this thread.";
  const page = yield* offer(sql, threadId, attachmentId);
  const label = page?.actions[actionIndex - 1];
  if (!label || page?.cardRef !== cardRef) return "This HTML card does not have that action.";
  if (selection.expectedLabel !== label) return "This HTML card changed. Reload the thread.";
  return { attachmentId, cardRef, actionIndex, label };
});

// Called only inside the receipt and event transaction, after receipt replay has been ruled out.
export const reserve = Effect.fn("HtmlCardAnswers.reserve")(function* (
  sql: SqlClient.SqlClient,
  commandId: CommandId,
  message: OrchestrationV2ConversationMessage,
  selection: HtmlCardSelection,
) {
  const action = message.htmlCardAction;
  const sender = senderOf(message)?.sentBy;
  if (!action || !sender) return "Missing HTML card answer or sender.";
  const current = yield* resolve(sql, message.threadId, selection);
  if (typeof current === "string") return current;
  if (
    current.attachmentId !== action.attachmentId ||
    current.actionIndex !== action.actionIndex ||
    current.label !== action.label ||
    current.cardRef !== action.cardRef
  )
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
    ? "This HTML card is no longer available in this thread."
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
  const offers = yield* sql<OfferRow>`
    SELECT attachment_id AS attachmentId, card_ref AS cardRef, actions_json
    FROM orchestration_v2_html_card_offers WHERE thread_id = ${threadId} ORDER BY created_at
  `;
  return {
    ...(answeredHtmlCards.length ? { answeredHtmlCards } : {}),
    ...(offers.length ? { offeredHtmlCards: yield* Effect.forEach(offers, decodeOffer) } : {}),
  };
});
