import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  MessageId,
  NonBlankString,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const OrchestrationV2MessageWake = Schema.Literals(["now", "next", "never"]);
export type OrchestrationV2MessageWake = typeof OrchestrationV2MessageWake.Type;

const isOneLine = (value: string) => /^[^\p{Cc}\p{Zl}\p{Zp}]+$/u.test(value);
// A filter, not `isPattern`: MCP tools would advertise the pattern, and OpenAI refuses `\p`.
const messageLabel = Schema.String.check(
  Schema.makeFilter(isOneLine, {
    expected: "one line of text, without control characters or line breaks",
  }),
)
  .pipe(Schema.decodeTo(TrimmedNonEmptyString))
  .check(Schema.isMaxLength(120));
export const OrchestrationV2MessageSender = Schema.Struct({ label: messageLabel });
export type OrchestrationV2MessageSender = typeof OrchestrationV2MessageSender.Type;

export const OrchestrationV2MessageRecipient = Schema.Struct({
  threadId: ThreadId,
  environmentId: Schema.optional(EnvironmentId),
  label: Schema.optional(messageLabel),
});
export type OrchestrationV2MessageRecipient = typeof OrchestrationV2MessageRecipient.Type;

export const OrchestrationV2MessageDelivery = Schema.Struct({
  wake: OrchestrationV2MessageWake,
  sender: Schema.optional(OrchestrationV2MessageSender),
  recipients: Schema.optional(Schema.Array(OrchestrationV2MessageRecipient)),
  cc: Schema.optional(Schema.Array(OrchestrationV2MessageRecipient)),
  replyToMessageId: Schema.optional(MessageId),
});
export type OrchestrationV2MessageDelivery = typeof OrchestrationV2MessageDelivery.Type;

export function isQuietMessageDelivery(delivery: OrchestrationV2MessageDelivery | undefined) {
  return delivery?.wake === "next" || delivery?.wake === "never";
}

export function isMessageCopyForThread(
  delivery: OrchestrationV2MessageDelivery | undefined,
  target: OrchestrationV2MessageRecipient,
) {
  return (
    delivery?.cc?.some(
      (recipient) =>
        recipient.threadId === target.threadId && recipient.environmentId === target.environmentId,
    ) ?? false
  );
}

/**
 * Why a queued run waits. `stop` and `restart_limit` wait for a person, as does a hold with no
 * reason, which an older server saved. `joined` marks a message that only arrived behind one.
 */
export const OrchestrationV2QueueHoldReason = Schema.Literals([
  "stop",
  "restart_limit",
  "restart",
  "provider_failure",
  "provider_disabled",
  "workspace",
  "background_work",
  "joined",
]);
export type OrchestrationV2QueueHoldReason = typeof OrchestrationV2QueueHoldReason.Type;

const WakeStopAgent = Schema.Struct({
  threadId: ThreadId,
  /** Absent for a thread of this environment. */
  environmentId: Schema.optional(EnvironmentId),
});
export type OrchestrationV2WakeStopAgent = typeof WakeStopAgent.Type;

/** The last Stop. Every wake waits, also one raised later, until the thread is resumed. */
export const OrchestrationV2WakeStop = Schema.Struct({
  stoppedAt: IsoDateTime,
  /**
   * The agents whose Stops still stand, or a person, whose Stop no agent lifts. A Stop saved before
   * this was recorded has neither and counts as a person's.
   */
  stoppedBy: Schema.optional(Schema.Union([Schema.Literal("person"), Schema.Array(WakeStopAgent)])),
  resumedAt: Schema.optional(IsoDateTime),
  /** The agent whose message lifted its own Stop, for wakes only. Absent when a person resumed. */
  resumedBy: Schema.optional(WakeStopAgent),
});
export type OrchestrationV2WakeStop = typeof OrchestrationV2WakeStop.Type;

/** A failed turn after which a waiting message went on by itself, so a later turn cannot hide it. */
export const OrchestrationV2UnattendedFailure = Schema.Struct({
  runId: RunId,
  failedAt: IsoDateTime,
});
export type OrchestrationV2UnattendedFailure = typeof OrchestrationV2UnattendedFailure.Type;

export const RelayMail = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.optional(RunId),
  messageId: Schema.optional(MessageId),
  mailId: NonBlankString,
  sender: NonBlankString,
  senderLabel: Schema.optional(Schema.String),
  role: Schema.optional(Schema.Literals(["to", "copy"])),
  quiet: Schema.optional(Schema.Boolean),
  verdict: Schema.Literals(["Now", "Next", "Later", "Never"]),
  reason: Schema.optional(Schema.String),
  digestDueAt: Schema.optional(Schema.String),
  summary: Schema.optional(Schema.String),
  replyScope: Schema.optional(Schema.String),
  askState: Schema.optional(Schema.Literals(["open", "expired", "answered"])),
  acceptedAt: Schema.optional(Schema.String),
});
export type RelayMail = typeof RelayMail.Type;
