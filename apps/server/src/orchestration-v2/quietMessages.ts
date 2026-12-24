import type { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isQuietMessageDelivery } from "@t3tools/contracts/forkOrchestration";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2InternalCommand,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Ref from "effect/Ref";

import type { ProjectionStoreV2 } from "./ProjectionStore.ts";

export interface QuietMessageHandlerDeps<
  EmitError,
  DispatchError,
  RejectError,
  RefuseSubagentError,
  RefuseMovedError,
  TurnInputLimitError,
  OrdinalError,
> {
  readonly projectionStore: Pick<ProjectionStoreV2["Service"], "hasVisibleMessage">;
  readonly idAllocator: Pick<IdAllocator.IdAllocatorV2["Service"], "derive">;
  readonly emit: (
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    command: OrchestrationV2ServerCommand,
  ) => <Event extends OrchestrationV2DomainEvent>(
    event: Omit<Event, "id">,
  ) => Effect.Effect<Event, EmitError>;
  readonly mapDispatchError: (
    command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, DispatchError, R>;
  readonly rejectCommand: (
    command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
    cause: string,
  ) => RejectError;
  readonly refuseNativeSubagentMessage: (command: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<OrchestrationV2AppThread, RefuseSubagentError>;
  readonly refuseMovedThread: (
    command: { readonly commandId: CommandId; readonly threadId: ThreadId },
    handoff: OrchestrationV2ThreadProjection["thread"]["handoff"],
  ) => Effect.Effect<void, RefuseMovedError>;
  readonly ensureWithinTurnInputLimit: (
    command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "message.record" | "message.dispatch" | "queued-message.promote-to-steer" }
    >,
    text: string,
  ) => Effect.Effect<void, TurnInputLimitError>;
  readonly nextTurnItemOrdinal: (
    projection: Pick<OrchestrationV2ThreadProjection, "thread"> &
      Partial<Pick<OrchestrationV2ThreadProjection, "turnItems">>,
    placement?: "thread_tail",
  ) => Effect.Effect<number, OrdinalError>;
}

export function makeQuietMessageHandlers<
  EmitError,
  DispatchError,
  RejectError,
  RefuseSubagentError,
  RefuseMovedError,
  TurnInputLimitError,
  OrdinalError,
>(
  deps: QuietMessageHandlerDeps<
    EmitError,
    DispatchError,
    RejectError,
    RefuseSubagentError,
    RefuseMovedError,
    TurnInputLimitError,
    OrdinalError
  >,
) {
  const validateReply = Effect.fn("Orchestrator.validateReply")(function* (
    command: Extract<OrchestrationV2ServerCommand, { type: "message.record" | "message.dispatch" }>,
  ) {
    const reply = command.delivery?.replyToMessageId;
    if (
      reply !== undefined &&
      !(yield* deps.projectionStore
        .hasVisibleMessage(command.threadId, reply)
        .pipe(deps.mapDispatchError(command)))
    ) {
      return yield* Effect.fail(
        deps.rejectCommand(command, "The reply must reference a visible message in this thread."),
      );
    }
  });

  const validateMessageDispatchDelivery = Effect.fn("Orchestrator.validateMessageDispatchDelivery")(
    function* (command: Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>) {
      if (command.delivery === undefined) return;
      if (isQuietMessageDelivery(command.delivery)) {
        return yield* Effect.fail(
          deps.rejectCommand(command, "Quiet messages cannot start or steer a run."),
        );
      }
      if (command.createdBy !== "user") {
        yield* validateReply(command);
      }
    },
  );

  const recordMessage = Effect.fn("Orchestrator.recordMessage")(function* (
    command: Extract<OrchestrationV2InternalCommand, { type: "message.record" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const thread = yield* deps.refuseNativeSubagentMessage(command);
    yield* deps.refuseMovedThread(command, thread.handoff);
    if (
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      !command.text.trim() ||
      !isQuietMessageDelivery(command.delivery)
    ) {
      return yield* Effect.fail(
        deps.rejectCommand(
          command,
          "Recording a note requires an active thread, nonempty text and quiet delivery.",
        ),
      );
    }
    yield* deps.ensureWithinTurnInputLimit(command, command.text);
    yield* validateReply(command);
    const { threadId, messageId, senderThreadId, linkedSender, delivery, text } = command;
    const now = yield* DateTime.now;
    const fields = {
      threadId,
      runId: null,
      nodeId: null,
      createdBy: "agent",
      creationSource: "mcp",
      senderThreadId,
      linkedSender,
      delivery,
      text,
      attachments: [],
      updatedAt: now,
    } as const;
    const emitEvent = deps.emit(events, command);
    yield* emitEvent({
      type: "message.updated",
      threadId,
      occurredAt: now,
      payload: { ...fields, id: messageId, role: "user", streaming: false, createdAt: now },
    });
    yield* emitEvent({
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...fields,
        type: "user_message",
        messageId,
        id: deps.idAllocator.derive.userTurnItem({ messageId }),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* deps.nextTurnItemOrdinal({ thread }, "thread_tail"),
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        inputIntent: "turn_start",
      },
    });
  });

  return {
    recordMessage,
    validateMessageDispatchDelivery,
  };
}
