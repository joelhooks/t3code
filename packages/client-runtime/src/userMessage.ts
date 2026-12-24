import { ScheduledTaskId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment, ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  ComposerContextRecord,
  GuestMessageAttribution,
  OrchestrationMessageContext,
  ReviewCommentContextRecord,
} from "@t3tools/contracts/composerContext";
import type {
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2IdleCompaction,
  OrchestrationV2TurnItem,
  OrchestrationV2UserMessageInputIntent,
  OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  collectComposerContextReferences,
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { imageMimeType } from "@t3tools/shared/image";
import { isFileQuoteReviewComment } from "@t3tools/shared/reviewCommentFormat";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { videoMimeType } from "@t3tools/shared/video";
import { msg, type M } from "gt-i18n";
import {
  isMessageCopyForThread,
  isQuietMessageDelivery,
  type OrchestrationV2MessageDelivery,
  type OrchestrationV2MessageRecipient,
} from "@t3tools/contracts/forkOrchestration";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { truncate } from "@t3tools/shared/String";

/** The working row while T3 Code's own compaction runs. */
export const IDLE_COMPACTING_LABELS = {
  beforeCacheExpires: msg("Compacting before the cache expires…"),
  onReturn: msg("Compacting…"),
} satisfies Record<OrchestrationV2IdleCompaction, string>;

/** Leads the finished compaction's token counts, in place of "Context compacted". */
export const IDLE_COMPACTION_TITLES = {
  beforeCacheExpires: msg("Auto-compacted before cache expiry"),
  onReturn: msg("Context compacted before sending"),
} satisfies Record<OrchestrationV2IdleCompaction, string>;

const LEGACY_AUTOMATION_PREFIX = /^\[Triggered by schedule task: [^\r\n]+\]\r?\n\r?\n/;
const LEGACY_AUTOMATION_MESSAGE_ID = /^scheduled-task-message:(.+):\d+:(?:scheduled|manual)$/;

/** A pinned decision context rides along on the first side-chat turn; hide its inline reference. */
export function withoutDecisionReferences(
  text: string,
  context: { readonly records?: ReadonlyArray<ComposerContextRecord> | undefined } | undefined,
): string {
  const ids = context?.records?.flatMap((record) =>
    record.kind === "decision" ? [record.contextId] : [],
  );
  if (!ids?.length) return text;
  let result = "";
  let cursor = 0;
  for (const ref of collectComposerContextReferences(text)) {
    if (ref.kind !== "decision" || !ids.includes(ref.contextId)) continue;
    let start = ref.start;
    let end = ref.end;
    const before = text.slice(cursor, start);
    if (result.length === 0 && before.length === 0) {
      while (text[end] === "\r" || text[end] === "\n" || text[end] === " ") end++;
    } else if (before.endsWith("\n\n")) {
      start -= 2;
    } else if (before.endsWith("\r\n\r\n")) {
      start -= 4;
    } else if (before.endsWith("\n")) {
      start -= 1;
    } else if (before.endsWith(" ")) {
      start -= 1;
    } else if (text[end] === " ") {
      end += 1;
    }
    result += text.slice(cursor, start);
    cursor = end;
  }
  return result + text.slice(cursor);
}

/** A recording shown as a player already has a visible attachment. Hide its inline file reference. */
export function withoutVoiceReferences(
  text: string,
  context: OrchestrationMessageContext | undefined,
  attachments: readonly { readonly id: string }[],
): string {
  const ids = context?.records.flatMap((record) =>
    record.kind === "file" &&
    "attachmentId" in record &&
    voiceMessageDuration(record) !== null &&
    attachments.some((attachment) => attachment.id === record.attachmentId)
      ? [record.contextId]
      : [],
  );
  if (!ids?.length) return text;
  let result = "";
  let cursor = 0;
  for (const ref of collectComposerContextReferences(text)) {
    if (!ids.includes(ref.contextId)) continue;
    result += text.slice(cursor, ref.start);
    cursor = ref.end;
    if (text[cursor] === " " && (!result || result.endsWith(" "))) cursor++;
    if (cursor === text.length && result.endsWith(" ")) result = result.slice(0, -1);
  }
  return result + text.slice(cursor);
}

export function fileQuotePreview(record: ReviewCommentContextRecord) {
  // A selection within an excerpt can have a zero-based index relative to that excerpt.
  const firstLine = Number(/^L(\d+)/u.exec(record.rangeLabel)?.[1]) || record.startIndex + 1;
  const lines = record.diff.split(/\r?\n/, 2).map((text, offset) => ({
    number: firstLine + offset,
    text,
  }));
  return {
    lines,
    code: lines.some((line) => line.text.length > 1_000)
      ? null
      : lines.map((line) => line.text).join("\n"),
  };
}

export function splitUserMessageFileQuotes(
  source: string,
  records?: readonly ComposerContextRecord[],
) {
  const quotes: { record: ReviewCommentContextRecord; start: number }[] = [];
  if (!records?.some((record) => record.kind === "review-comment")) {
    return { text: source, quotes };
  }
  let text = "";
  let cursor = 0;
  for (const ref of collectComposerContextReferences(source)) {
    if (ref.kind !== "review-comment") continue;
    const record = records.find((item) => item.contextId === ref.contextId);
    if (
      record?.kind !== "review-comment" ||
      !("sectionId" in record) ||
      record.pullRequest ||
      !isFileQuoteReviewComment(record)
    ) {
      continue;
    }
    quotes.push({ record, start: ref.start });
    text += source.slice(cursor, ref.start);
    cursor = ref.end;
    if (source[cursor] === " " && (!text || text.endsWith(" "))) cursor++;
  }
  return { text: text + source.slice(cursor), quotes };
}

export function resolveUserMessageFileCards(message: {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
}): ReadonlyArray<ChatFileAttachment> | null {
  const files = message.attachments.filter(
    (attachment): attachment is ChatFileAttachment =>
      attachment.type === "file" &&
      imageMimeType(attachment) === null &&
      videoMimeType(attachment) === null &&
      filePreviewKind(attachment) !== "audio",
  );
  if (files.length === 0 || files.length !== message.attachments.length) return null;
  const fileIds = new Set(files.map((file) => file.id));
  const remaining = replaceComposerContextReferences(message.text, (reference) => {
    const record = message.context?.records.find((item) => item.contextId === reference.contextId);
    return reference.kind === "file" &&
      record?.kind === "file" &&
      "attachmentId" in record &&
      fileIds.has(record.attachmentId)
      ? ""
      : reference.label || reference.kind;
  });
  return remaining.trim() === "" ? files : null;
}

/** A user-role message that can start or steer a response. */
export function isUserPromptMessage(message: {
  readonly role: string;
  readonly delivery?: OrchestrationV2MessageDelivery | undefined;
}) {
  return message.role === "user" && !isQuietMessageDelivery(message.delivery);
}

export interface MessageDeliveryPresentation extends OrchestrationV2MessageDelivery {
  readonly senderLabel: string | undefined;
  readonly isQuiet: boolean;
  readonly isCopy: boolean;
  readonly badge: "cc" | "fyi" | "quiet" | null;
}

function presentDelivery(
  delivery: OrchestrationV2MessageDelivery,
  thread?: ScopedThreadRef | null,
): MessageDeliveryPresentation {
  // Unqualified addresses are local to the receiving environment. A copy can arrive
  // without a current thread ref, with just its own address in the envelope.
  const isCopy = thread
    ? isMessageCopyForThread(delivery, thread) ||
      isMessageCopyForThread(delivery, { threadId: thread.threadId })
    : !!delivery.cc?.length && !delivery.recipients?.length;
  return {
    ...delivery,
    senderLabel: delivery.sender?.label,
    isQuiet: isQuietMessageDelivery(delivery),
    isCopy,
    badge: isCopy
      ? "cc"
      : delivery.wake === "never"
        ? "fyi"
        : delivery.wake === "next"
          ? "quiet"
          : null,
  };
}

export const deliveryBadgeLabels = {
  quiet: msg({ context: "Message held for the next turn" })`Quiet`,
  fyi: msg({ context: "Informational message that will not start a turn" })`FYI`,
  cc: msg({ context: "Copy of a message sent to another thread" })`CC`,
};

export function formatReplyPreviewText(text: string, maxLength = 96): string {
  const preview = replaceComposerContextReferences(text, (ref) => ref.label || ref.kind)
    .replace(/\s+/gu, " ")
    .trim();
  return truncate(preview, maxLength);
}

function messageReplyPreview(
  rows: readonly OrchestrationV2ProjectedTurnItem[],
  id: string | undefined,
) {
  if (!id) return undefined;
  const item = rows.findLast(
    ({ item }) =>
      (item.type === "user_message" || item.type === "assistant_message") && item.messageId === id,
  )?.item;
  if (
    !item ||
    (item.type !== "user_message" && item.type !== "assistant_message") ||
    item.textOmitted
  )
    return undefined;
  const text =
    item.type === "user_message"
      ? resolveUserMessagePresentation({ ...item, role: "user" }).text
      : item.text;
  return formatReplyPreviewText(text);
}

export function messageDeliveryLines(
  delivery: MessageDeliveryPresentation,
  resolve: M,
  environmentId: EnvironmentId,
  readShell: (ref: ScopedThreadRef) => { readonly title: string } | null,
  rows: readonly OrchestrationV2ProjectedTurnItem[],
) {
  const preview = messageReplyPreview(rows, delivery.replyToMessageId);
  const names = (list: readonly OrchestrationV2MessageRecipient[]) =>
    list
      .map(
        (recipient) =>
          recipient.label ||
          readShell({
            environmentId: recipient.environmentId ?? environmentId,
            threadId: recipient.threadId,
          })?.title.trim() ||
          recipient.threadId.slice(0, 8),
      )
      .join(", ");
  const lines: string[] = [];
  if (delivery.recipients?.length)
    lines.push(resolve(msg`To: ${{ recipients: names(delivery.recipients) }}`));
  if (delivery.cc?.length) lines.push(resolve(msg`CC: ${{ recipients: names(delivery.cc) }}`));
  if (delivery.replyToMessageId)
    lines.push(
      preview ? resolve(msg`Reply to “${{ preview }}”`) : resolve(msg("Reply to message")),
    );
  return lines;
}

export function resolveUserMessagePresentation(
  message: {
    readonly delivery?: OrchestrationV2MessageDelivery | undefined;
    readonly id?: string;
    readonly role: string;
    readonly text: string;
    readonly createdBy?: OrchestrationV2Actor;
    readonly creationSource?: OrchestrationV2CreationSource;
    readonly scheduledTaskId?: ScheduledTaskId | undefined;
    readonly context?:
      | {
          readonly guest?: GuestMessageAttribution | undefined;
          readonly records?: ReadonlyArray<ComposerContextRecord> | undefined;
        }
      | undefined;
  },
  thread?: ScopedThreadRef | null,
): {
  readonly delivery?: MessageDeliveryPresentation;
  readonly text: string;
  readonly attribution: "automation" | "agent" | "t3code" | "guest" | null;
  readonly scheduledTaskId: ScheduledTaskId | undefined;
  /** Set when `attribution` is "guest". */
  readonly guestName?: string;
} {
  if (message.role !== "user") {
    return { text: message.text, attribution: null, scheduledTaskId: undefined };
  }
  // The stored text names the guest for the agent; people see the guest's own words.
  const guest = message.context?.guest;
  if (guest !== undefined) {
    return {
      text: guest.text,
      attribution: "guest",
      scheduledTaskId: undefined,
      guestName: guest.name,
    };
  }
  if (message.scheduledTaskId !== undefined) {
    return {
      text: message.text,
      attribution: "automation",
      scheduledTaskId: message.scheduledTaskId,
    };
  }
  if (message.createdBy === "agent" && message.delivery) {
    return {
      text: message.text,
      attribution: "agent",
      delivery: presentDelivery(message.delivery, thread),
      scheduledTaskId: undefined,
    };
  }
  const legacyPrefix = LEGACY_AUTOMATION_PREFIX.exec(message.text);
  const legacyTaskId = legacyPrefix
    ? LEGACY_AUTOMATION_MESSAGE_ID.exec(message.id ?? "")?.[1]
    : undefined;
  if (legacyPrefix !== null && (legacyTaskId !== undefined || message.createdBy === "agent")) {
    return {
      text: message.text.slice(legacyPrefix[0].length),
      attribution: "automation",
      scheduledTaskId: legacyTaskId === undefined ? undefined : ScheduledTaskId.make(legacyTaskId),
    };
  }
  const cleanText = withoutDecisionReferences(message.text, message.context);
  return {
    // The agent needs words to start a turn; people sent only the attachments.
    text: isAttachmentOnlyBootstrapPrompt(cleanText) ? "" : cleanText,
    attribution:
      message.createdBy !== "agent"
        ? null
        : message.creationSource === "server"
          ? "t3code"
          : "agent",
    ...(message.delivery ? { delivery: presentDelivery(message.delivery, thread) } : {}),
    scheduledTaskId: undefined,
  };
}

type GroupableUserMessage = Parameters<typeof resolveUserMessagePresentation>[0] & {
  readonly inputIntent?: OrchestrationV2UserMessageInputIntent;
};

function isSteerIntent(intent: OrchestrationV2UserMessageInputIntent | undefined) {
  return intent === "steer" || intent === "promoted_queued_to_steer";
}

/** What the label on a user message says about its delivery, or null for no label. */
export function resolveUserMessageDelivery(input: {
  readonly intent: OrchestrationV2UserMessageInputIntent | undefined;
  readonly status: OrchestrationV2TurnItem["status"] | undefined;
  readonly continuesSteer: boolean;
}): {
  readonly isSteer: boolean;
  readonly state: "unread" | "cancelled" | "failed" | "delivered";
} | null {
  const isSteer = isSteerIntent(input.intent);
  // A queued message whose turn could not start is failed.
  if (input.status === "failed") return { isSteer, state: "failed" };
  if (!isSteer) return null;
  if (input.status === "cancelled") return { isSteer, state: "cancelled" };
  if (input.continuesSteer) return null;
  return { isSteer, state: input.status === "pending" ? "unread" : "delivered" };
}

export function resolveUserMessageGrouping(
  message: GroupableUserMessage | undefined,
  previous: GroupableUserMessage | undefined,
  next: GroupableUserMessage | undefined,
) {
  const isOwnMessage = (value: GroupableUserMessage | undefined) =>
    value?.role === "user" && resolveUserMessagePresentation(value).attribution === null;
  const isSteer = (value: GroupableUserMessage | undefined) => isSteerIntent(value?.inputIntent);
  const groupedWithPrevious = isOwnMessage(message) && isOwnMessage(previous);
  return {
    groupedWithPrevious,
    groupedWithNext: isOwnMessage(message) && isOwnMessage(next),
    continuesSteer: groupedWithPrevious && isSteer(message) && isSteer(previous),
  };
}
