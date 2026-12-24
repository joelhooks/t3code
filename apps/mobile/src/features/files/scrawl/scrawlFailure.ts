import { wasMessageIdTaken } from "@t3tools/client-runtime/errors";
import { shouldRetryThreadOutboxDelivery } from "@t3tools/client-runtime/state/thread-outbox";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2DispatchCommandError } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";

/** What a page's markup sends. It goes out unseen, so it never says that a person typed it. */
export const scrawlMessage = <Attachment>(
  payload: { readonly id: string; readonly text: string },
  attachments: ReadonlyArray<Attachment>,
) => ({
  role: "user" as const,
  messageId: MessageId.make(payload.id),
  text: payload.text,
  attachments,
});

const isDispatchError = Schema.is(OrchestrationV2DispatchCommandError);

/** What a refused or lost send means for the markup, which keeps its message id when retried. */
export function scrawlFailure(
  error: unknown,
  outcomeUnknown: boolean,
): "already-sent" | "unconfirmed" | "failed" {
  if (wasMessageIdTaken(error)) return "already-sent";
  return outcomeUnknown ||
    shouldRetryThreadOutboxDelivery(error) ||
    (isDispatchError(error) &&
      error.cause instanceof Error &&
      error.cause.name === "OrchestratorDispatchError")
    ? "unconfirmed"
    : "failed";
}
