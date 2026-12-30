import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import { getMessages, msg } from "gt-react-native";

import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import {
  confirmThreadOutboxMessageQueued,
  threadOutboxRevision,
  type QueuedThreadMessage,
} from "./thread-outbox";
import { recoverFailedThreadDraft } from "./recover-failed-thread-draft";
import { restoredNewTaskDraftKey } from "./new-task-draft-key";
import { queuedMessageOrigin, queuedWorkspaceSettings } from "./thread-outbox-model";
import { removeThreadOutboxMessage } from "./thread-outbox-removal";
import {
  flushComposerDrafts,
  getComposerDraftSnapshot,
  mergeComposerDraftContent,
  undoComposerDraftMerge,
  updateComposerDraftSettings,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";
import {
  dispatchingQueuedMessageIdsAtom,
  editingQueuedMessageIdsAtom,
  holdEditingQueuedMessage,
  isQueuedMessageDispatching,
  releaseEditingQueuedMessage,
} from "./use-thread-outbox";

/** Take delivery ownership before any await; the durable draft then takes ownership of the files. */
export async function editPendingThreadMessage(message: QueuedThreadMessage): Promise<boolean> {
  if (
    message.htmlCardAction ||
    (message.creation && !message.holdReason) ||
    appAtomRegistry.get(dispatchingQueuedMessageIdsAtom)[message.messageId] ||
    appAtomRegistry.get(editingQueuedMessageIdsAtom)[message.messageId]
  ) {
    return false;
  }
  holdEditingQueuedMessage(message.messageId);
  const draftKey = message.creation
    ? restoredNewTaskDraftKey(message.messageId)
    : scopedThreadKey(message.environmentId, message.threadId);
  let rollback: {
    snapshot: ReturnType<typeof getComposerDraftSnapshot>;
    merged: ReturnType<typeof getComposerDraftSnapshot>;
  } | null = null;
  try {
    if (!(await confirmThreadOutboxMessageQueued(message))) return false;
    const revision = threadOutboxRevision(message.messageId);
    await waitForComposerDraftsLoaded();
    const snapshot = getComposerDraftSnapshot(draftKey);
    const attachmentIds = new Set(snapshot.attachments.map((attachment) => attachment.id));
    for (const attachment of message.attachments) attachmentIds.add(attachment.id);
    if (attachmentIds.size > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      throw new Error(
        (await getMessages())(
          msg("Remove attachments from the composer before editing this message."),
        ),
      );
    }
    try {
      await mergeComposerDraftContent(draftKey, { ...message, ...queuedMessageOrigin(message) });
    } finally {
      rollback = { snapshot, merged: getComposerDraftSnapshot(draftKey) };
    }
    updateComposerDraftSettings(draftKey, {
      ...queuedWorkspaceSettings(message),
      ...(message.creation
        ? {
            project: {
              environmentId: message.environmentId,
              projectId: message.creation.projectId,
              createdAt: message.createdAt,
            },
          }
        : {}),
      ...(message.modelSelection ? { modelSelection: message.modelSelection } : {}),
      ...(message.runtimeMode ? { runtimeMode: message.runtimeMode } : {}),
      ...(message.interactionMode ? { interactionMode: message.interactionMode } : {}),
      ...(message.freshContext ? { freshContext: true } : {}),
    });
    rollback = { snapshot, merged: getComposerDraftSnapshot(draftKey) };
    await flushComposerDrafts();
    if (!(await removeThreadOutboxMessage(message, revision))) return false;
    rollback = null;
    return true;
  } finally {
    try {
      if (rollback) await undoComposerDraftMerge(draftKey, rollback.snapshot, rollback.merged);
    } finally {
      releaseEditingQueuedMessage(message.messageId);
    }
  }
}

export async function removeHeldThreadMessage(message: QueuedThreadMessage): Promise<boolean> {
  if (
    (!message.holdReason && !message.htmlCardAction) ||
    isQueuedMessageDispatching(message.messageId) ||
    appAtomRegistry.get(editingQueuedMessageIdsAtom)[message.messageId]
  )
    return false;
  holdEditingQueuedMessage(message.messageId);
  try {
    if (!(await confirmThreadOutboxMessageQueued(message))) return false;
    const revision = threadOutboxRevision(message.messageId);
    if (message.creation) {
      // A follow-up typed while the first message waited belongs to a draft of its own.
      await waitForComposerDraftsLoaded();
      const draftKey = restoredNewTaskDraftKey(message.messageId);
      const followUp = getComposerDraftSnapshot(
        scopedThreadKey(message.environmentId, message.threadId),
      );
      if (followUp.text || followUp.attachments.length) {
        updateComposerDraftSettings(draftKey, {
          ...queuedWorkspaceSettings(message),
          project: {
            environmentId: message.environmentId,
            projectId: message.creation.projectId,
            createdAt: message.createdAt,
          },
        });
        await recoverFailedThreadDraft(message);
        await flushComposerDrafts();
      }
    }
    return await removeThreadOutboxMessage(
      message,
      revision,
      () => !isQueuedMessageDispatching(message.messageId),
    );
  } finally {
    releaseEditingQueuedMessage(message.messageId);
  }
}
