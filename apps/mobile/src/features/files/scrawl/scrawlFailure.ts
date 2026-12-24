import { wasMessageIdTaken } from "@t3tools/client-runtime/errors";
import { shouldRetryThreadOutboxDelivery } from "@t3tools/client-runtime/state/thread-outbox";
import { OrchestrationV2DispatchCommandError } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";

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
