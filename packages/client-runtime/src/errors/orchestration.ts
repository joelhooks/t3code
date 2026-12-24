import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import {
  OrchestrationV2DispatchCommandError,
  OrchestrationV2ThreadLaunchError,
} from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";

const isOrchestrationDispatchCommandError = Schema.is(OrchestrationDispatchCommandError);
const isOrchestrationV2DispatchCommandError = Schema.is(OrchestrationV2DispatchCommandError);
const isOrchestrationV2ThreadLaunchError = Schema.is(OrchestrationV2ThreadLaunchError);

export function wasBootstrapThreadDeleted(error: unknown): boolean {
  return (
    isOrchestrationDispatchCommandError(error) && error.bootstrapThreadDisposition === "deleted"
  );
}

export function wasBootstrapThreadNotCreated(error: unknown): boolean {
  return (
    isOrchestrationDispatchCommandError(error) && error.bootstrapThreadDisposition === "not-created"
  );
}

/** On a retry that kept its message id, the first send arrived. Servers before the check say nothing. */
export function wasMessageIdTaken(error: unknown): boolean {
  return isOrchestrationV2DispatchCommandError(error) && error.messageIdTaken === true;
}

export function wasLaunchThreadIdTaken(error: unknown): boolean {
  return isOrchestrationV2ThreadLaunchError(error) && error.threadIdTaken === true;
}
