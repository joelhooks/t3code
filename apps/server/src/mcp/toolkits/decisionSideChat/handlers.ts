import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as DecisionInbox from "../../../decisionInbox.ts";
import type { DecisionInboxSideChatError } from "../../../decisionInbox.ts";
import { permanentAnswerGuidance } from "../../../decisionInboxSource.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DecisionSideChatToolkit } from "./tools.ts";

const toMcpFailure = (error: DecisionInboxSideChatError): OrchestratorMcpFailure => {
  switch (error.code) {
    case "unbound_thread":
    case "decision_mismatch":
    case "edit_unauthorized":
    case "close_unauthorized":
      return new OrchestratorMcpFailure({ code: "capability_denied", message: error.message });
    case "not_found":
    case "answered":
    case "closed":
    case "answer_changed":
    case "close_disabled":
    case "edit_conflict":
    case "close_conflict":
    case "stale_read":
    case "unclear_close":
    case "invalid_request":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    case "not_configured":
    case "outcome_unknown":
    case "unavailable":
      return new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });
  }
};

const decisionState = (error: DecisionInboxSideChatError) =>
  error.code === "unavailable"
    ? error.message + " The card's current state is unknown."
    : error.message;

export const answerFailure = (error: DecisionInboxSideChatError) => {
  const failure = toMcpFailure(error);
  if (error.code === "invalid_request" && error.refusal === "not_undoable") return failure;
  if (error.code === "invalid_request" && error.refusal === "permanent")
    return new OrchestratorMcpFailure({ code: failure.code, message: permanentAnswerGuidance });
  return new OrchestratorMcpFailure({
    code: failure.code,
    message:
      error.code === "outcome_unknown" || error.code === "unavailable"
        ? decisionState(error) + " Say the result is unknown and call decision_show."
        : (error.code === "answered" || error.code === "closed" ? "" : "Nothing was recorded. ") +
          error.message +
          " Tell the person that first, including why. Then show the card with decision_show." +
          (error.refusal === "guarded" ? " Point to its Inbox button." : ""),
  });
};

const editFailure = (error: DecisionInboxSideChatError) => {
  const message =
    error.code === "answered"
      ? "This card already has an answer and cannot be edited."
      : error.code === "closed"
        ? "This card is already closed and cannot be edited."
        : error.code === "outcome_unknown" || error.code === "unavailable"
          ? decisionState(error) + " Say the outcome is unknown."
          : "Nothing was changed. " + error.message;
  return new OrchestratorMcpFailure({
    code: toMcpFailure(error).code,
    message: message + " Tell the person why and call decision_show now.",
  });
};

const callingScope = (operation: string) =>
  McpInvocationContext.McpInvocationContext.pipe(
    Effect.flatMap((scope) => McpInvocationContext.requireThreadScope(scope, operation)),
    Effect.map(({ thread, environmentId }) => ({ threadId: thread.threadId, environmentId })),
  );

export const layer = McpToolAccess.toLayer(DecisionSideChatToolkit, {
  decision_GetDecision_ask: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* callingScope("decision_GetDecision_ask");
      const inbox = yield* DecisionInbox.DecisionInbox;
      return yield* inbox
        .sideChatGetDecision({ ...input, ...scope })
        .pipe(Effect.mapError(toMcpFailure));
    }),
  ),
  decision_AnswerDecision_send: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* callingScope("decision_AnswerDecision_send");
      const inbox = yield* DecisionInbox.DecisionInbox;
      return yield* inbox
        .sideChatAnswer({ ...input, ...scope })
        .pipe(Effect.mapError(answerFailure));
    }),
  ),
  decision_EditDecision_send: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* callingScope("decision_EditDecision_send");
      const inbox = yield* DecisionInbox.DecisionInbox;
      return yield* inbox.sideChatEdit({ ...input, ...scope }).pipe(Effect.mapError(editFailure));
    }),
  ),
  decision_TakeBackEdit_send: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* callingScope("decision_TakeBackEdit_send");
      const inbox = yield* DecisionInbox.DecisionInbox;
      return yield* inbox
        .sideChatTakeBackEdit({ ...input, ...scope })
        .pipe(Effect.mapError(editFailure));
    }),
  ),
  decision_CloseDecision_send: McpToolAccess.actsAsCaller(({ messageId, contentDigest }) =>
    Effect.gen(function* () {
      const scope = yield* callingScope("decision_CloseDecision_send");
      const inbox = yield* DecisionInbox.DecisionInbox;
      return yield* inbox.sideChatClose({ ...scope, messageId, contentDigest }).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: toMcpFailure(error).code,
              message:
                decisionState(error) +
                " Show the card now with decision_show. Do not claim you closed it.",
            }),
        ),
      );
    }),
  ),
  decision_UndoDecision_send: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* callingScope("decision_UndoDecision_send");
      const inbox = yield* DecisionInbox.DecisionInbox;
      return yield* inbox.sideChatUndo({ ...input, ...scope }).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: toMcpFailure(error).code,
              message:
                (error.code === "unavailable"
                  ? "The service could not confirm the undo. The result is unknown."
                  : "Could not undo. " + error.message) + " Show the card now with decision_show.",
            }),
        ),
      );
    }),
  ),
  decision_AnnotateDecision_send: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { threadId } = yield* callingScope("decision_AnnotateDecision_send");
      const inbox = yield* DecisionInbox.DecisionInbox;
      return yield* inbox
        .sideChatAnnotateDecision({
          threadId,
          body: input.body,
          ...(input.wake === undefined ? {} : { wake: input.wake }),
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
          ...(input.decisionId === undefined ? {} : { decisionId: input.decisionId }),
        })
        .pipe(Effect.mapError(toMcpFailure));
    }),
  ),
  decision_WakeDecision_send: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* callingScope("decision_WakeDecision_send");
      const inbox = yield* DecisionInbox.DecisionInbox;
      return yield* inbox
        .sideChatWakeDecision({
          ...scope,
          ...(input.summary === undefined ? {} : { summary: input.summary }),
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
          ...(input.decisionId === undefined ? {} : { decisionId: input.decisionId }),
        })
        .pipe(Effect.mapError(toMcpFailure));
    }),
  ),
});
