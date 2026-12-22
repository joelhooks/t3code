import {
  buildDecisionSideChatNotePayload,
  buildDecisionSideChatOpeningPayload,
  decisionItemKey,
  formatAskHomeDecisionPrompt,
  formatDecisionSideChatTitle,
  isDecisionSideChatShellLive,
  resolveDecisionSideChatLink,
  shouldAttachDecisionSideChatContext,
  type DecisionSideChatLink,
} from "@t3tools/client-runtime/cartridges";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isAtomCommandOutcomeUnknown } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  makeUnconfirmedSideChatForks,
  sideChatHasStarted,
} from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import {
  canonicalJsonDigest,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  ThreadId,
  type DecisionInboxItem,
  type EnvironmentId,
} from "@t3tools/contracts";
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
import * as SecureStore from "expo-secure-store";
import { useRef, useState } from "react";

import { dismissKeyboard } from "../../lib/dismissKeyboard";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  clearComposerDraftContent,
  getComposerDraftSnapshot,
  setComposerDraftText,
  updateComposerDraftSettings,
} from "../../state/use-composer-drafts";
import { useAdaptiveWorkspaceLayout } from "../layout/AdaptiveWorkspaceLayout";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { useSelectWorkspaceTab } from "../layout/workspace/useSelectWorkspaceTab";
import { waitForThreadShell } from "../threads/threadForkNavigation";
import { setDecisionOpenItemKey, setDecisionWaitingExpanded } from "./decisionInboxStore";
import {
  awaitDecisionSideChatsHydrated,
  clearDecisionSideChatLink,
  getDecisionSideChatLinkForItem,
  markDecisionSideChatContextInjected,
  setDecisionSideChatLink,
} from "./decisionSideChatStore";

const deviceOnly = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const secureKey = (key: string) => key.replace(/[^\w.-]/g, "_");
const unconfirmedTicketForks = makeUnconfirmedSideChatForks(() => ({
  getItem: (key) => SecureStore.getItem(secureKey(key), deviceOnly),
  setItem: (key, value) => SecureStore.setItem(secureKey(key), value, deviceOnly),
  removeItem: (key) => SecureStore.deleteItemAsync(secureKey(key), deviceOnly),
}));

function ticketForkScope(
  homeParent: Pick<EnvironmentThreadShell, "environmentId" | "id">,
  itemKey: string,
) {
  return scopeThreadRef(
    homeParent.environmentId,
    ThreadId.make(`decision.${canonicalJsonDigest([homeParent.id, itemKey])}`),
  );
}

function resolveServerSideChatLink(
  environmentId: EnvironmentId,
  item: DecisionInboxItem,
): { readonly link: DecisionSideChatLink; readonly shell: EnvironmentThreadShell } | null {
  const ref = item.sideChatRef;
  if (ref === undefined || ref.environmentId !== environmentId) return null;
  const trimmedThreadId = ref.threadId.trim();
  if (trimmedThreadId.length === 0) return null;
  const threadId = ThreadId.make(trimmedThreadId);
  const shell = appAtomRegistry.get(
    environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, threadId)),
  );
  if (!isDecisionSideChatShellLive(shell) || shell === null) return null;
  return {
    shell,
    link: {
      environmentId,
      decisionKey: decisionItemKey(item),
      threadId,
      item,
      contextInjected: sideChatHasStarted(shell),
      lastNoteSentAt: null,
      createdAt: shell.createdAt || new Date().toISOString(),
    },
  };
}

function canForkFromHomeThread(homeParent: EnvironmentThreadShell | null): boolean {
  if (homeParent === null) return false;
  if (homeParent.lineage.sideChat === true) return false;
  if (homeParent.lineage.relationshipToParent === "subagent") return false;
  const serverConfig = appAtomRegistry.get(
    serverEnvironment.configValueAtom(homeParent.environmentId),
  );
  if (serverConfig?.environment.capabilities.sideChats !== true) return false;
  const detail = appAtomRegistry.get(
    environmentThreadDetails.quietThreadAtom(
      scopeThreadRef(homeParent.environmentId, homeParent.id),
    ),
  );
  if (
    orchestrationV2WorktreePending(homeParent.worktreePath ?? null, detail?.projection.runs ?? [])
  ) {
    return false;
  }
  return true;
}

export type DecisionSideChatNoteResult =
  | { readonly ok: true; readonly threadId: ThreadId }
  | { readonly ok: false; readonly reason: "empty" | "busy" | "unavailable" | "send-failed" };

export function useDecisionSideChat(input: {
  readonly environmentId: EnvironmentId | null;
  readonly homeParent: EnvironmentThreadShell | null;
}) {
  const { environmentId, homeParent } = input;
  const selectDetail = useSelectWorkspaceDetail();
  const { startNewTask } = useAdaptiveWorkspaceLayout();
  const forkSideChat = useAtomCommand(threadEnvironment.forkSideChat, { reportFailure: false });
  const setRuntimeMode = useAtomCommand(threadEnvironment.setRuntimeMode, { reportFailure: false });
  const pendingKeyRef = useRef<string | null>(null);
  const [startingItemKey, setStartingItemKey] = useState<string | null>(null);
  const [sendingNoteItemKey, setSendingNoteItemKey] = useState<string | null>(null);

  const forkTicketSideChat = async (item: DecisionInboxItem) => {
    if (homeParent === null || !canForkFromHomeThread(homeParent)) return null;
    const itemKey = decisionItemKey(item);
    const forkScope = ticketForkScope(homeParent, itemKey);
    const readShell = (id: ThreadId) =>
      appAtomRegistry.get(
        environmentThreadShells.threadShellAtom(scopeThreadRef(homeParent.environmentId, id)),
      );
    // Keep the same commandId + targetThreadId across disconnects or server restarts so retrying
    // never leaves a duplicate empty side chat for the same ticket.
    const reused = unconfirmedTicketForks.readReusable(forkScope, () => null);
    const targetThreadId = reused?.targetThreadId ?? ThreadId.make(uuidv4());
    const commandId = reused?.commandId ?? CommandId.make(uuidv4());
    const targetRef = scopeThreadRef(homeParent.environmentId, targetThreadId);

    const existingLive = reused ? readShell(targetThreadId) : null;
    if (reused === null || !isDecisionSideChatShellLive(existingLive)) {
      unconfirmedTicketForks.write(forkScope, { targetThreadId, commandId });
      const fork = await forkSideChat({
        environmentId: homeParent.environmentId,
        input: {
          commandId,
          sourceThreadId: homeParent.id,
          targetThreadId,
          title: formatDecisionSideChatTitle(item),
          creationSource: "mobile",
        },
      });
      if (fork._tag === "Failure") {
        if (!isAtomCommandOutcomeUnknown(fork)) {
          unconfirmedTicketForks.clear(forkScope, commandId);
        }
        return null;
      }
      if (!(await waitForThreadShell(targetRef))) {
        return null;
      }
    }

    const sideChat = readShell(targetThreadId);
    if (!isDecisionSideChatShellLive(sideChat) || sideChat === null) {
      unconfirmedTicketForks.clear(forkScope, commandId);
      return null;
    }

    const homeDraft = getComposerDraftSnapshot(
      scopedThreadKey(homeParent.environmentId, homeParent.id),
    );
    const targetDraftKey = scopedThreadKey(homeParent.environmentId, targetThreadId);
    const inheritedRuntimeMode = homeDraft.runtimeMode ?? homeParent.runtimeMode;
    if (inheritedRuntimeMode !== sideChat.runtimeMode) {
      void setRuntimeMode({
        environmentId: homeParent.environmentId,
        input: {
          threadId: targetThreadId,
          runtimeMode: inheritedRuntimeMode,
          createdAt: new Date().toISOString(),
        },
      });
    }
    const inheritedModelSelection = homeDraft.modelSelection ?? homeParent.modelSelection;
    updateComposerDraftSettings(targetDraftKey, {
      runtimeMode: inheritedRuntimeMode,
      modelSelection: inheritedModelSelection,
    });
    clearComposerDraftContent(targetDraftKey);

    return {
      environmentId: homeParent.environmentId,
      threadId: targetThreadId,
      runtimeMode: inheritedRuntimeMode,
      modelSelection: inheritedModelSelection,
      alreadyStarted: sideChatHasStarted(sideChat),
      clearUnconfirmedFork: () => unconfirmedTicketForks.clear(forkScope, commandId),
    };
  };

  const openFallbackDraft = (item: DecisionInboxItem) => {
    const prompt = formatAskHomeDecisionPrompt(item);
    if (environmentId !== null) {
      selectDetail({
        name: "Thread",
        params: {
          draft: {
            requestId: uuidv4(),
            environmentId: String(environmentId),
            ...(homeParent !== null ? { projectId: String(homeParent.projectId) } : {}),
          },
          prompt,
        },
      });
      return;
    }
    if (homeParent !== null) {
      const draftKey = scopedThreadKey(homeParent.environmentId, homeParent.id);
      const current = getComposerDraftSnapshot(draftKey).text;
      const nextDraft = current.trim() ? `${current.trimEnd()}\n\n${prompt}` : prompt;
      setComposerDraftText(draftKey, nextDraft);
      selectDetail({
        name: "Thread",
        params: {
          environmentId: String(homeParent.environmentId),
          threadId: String(homeParent.id),
        },
      });
      return;
    }
    startNewTask();
  };

  const openOrAsk = async (item: DecisionInboxItem) => {
    dismissKeyboard();
    const itemKey = decisionItemKey(item);
    if (pendingKeyRef.current !== null) return;

    if (environmentId !== null) {
      pendingKeyRef.current = itemKey;
      await awaitDecisionSideChatsHydrated(environmentId).finally(() => {
        pendingKeyRef.current = null;
      });
      const existing = getDecisionSideChatLinkForItem(environmentId, item);
      if (existing !== null) {
        const existingShell = appAtomRegistry.get(
          environmentThreadShells.threadShellAtom(
            scopeThreadRef(existing.environmentId, existing.threadId),
          ),
        );
        if (isDecisionSideChatShellLive(existingShell)) {
          // Keep the stored card snapshot fresh when reopening an existing side chat; never resend.
          setDecisionSideChatLink({ ...existing, item, lastNoteSentAt: null });
          selectDetail({
            name: "Thread",
            params: {
              environmentId: String(existing.environmentId),
              threadId: String(existing.threadId),
            },
          });
          return;
        }
        clearDecisionSideChatLink(existing.environmentId, existing.decisionKey);
      }

      const serverSideChat = resolveServerSideChatLink(environmentId, item);
      if (serverSideChat !== null) {
        setDecisionSideChatLink(serverSideChat.link);
        selectDetail({
          name: "Thread",
          params: {
            environmentId: String(serverSideChat.link.environmentId),
            threadId: String(serverSideChat.link.threadId),
          },
        });
        return;
      }
    }

    if (homeParent === null || !canForkFromHomeThread(homeParent)) {
      openFallbackDraft(item);
      return;
    }

    pendingKeyRef.current = itemKey;
    setStartingItemKey(itemKey);
    const run = async () => {
      const forked = await forkTicketSideChat(item);
      if (forked === null) {
        openFallbackDraft(item);
        return;
      }

      setDecisionSideChatLink({
        environmentId: forked.environmentId,
        decisionKey: itemKey,
        threadId: forked.threadId,
        item,
        contextInjected: true,
        lastNoteSentAt: null,
        createdAt: new Date().toISOString(),
      });
      forked.clearUnconfirmedFork();

      selectDetail({
        name: "Thread",
        params: {
          environmentId: String(forked.environmentId),
          threadId: String(forked.threadId),
        },
      });

      if (forked.alreadyStarted) return;

      const openingPayload = buildDecisionSideChatOpeningPayload(item);
      void enqueueThreadOutboxMessage({
        environmentId: forked.environmentId,
        threadId: forked.threadId,
        messageId: MessageId.make(uuidv4()),
        commandId: CommandId.make(uuidv4()),
        text: openingPayload.text,
        context: openingPayload.context,
        attachments: [],
        restoreToDraft: false,
        modelSelection: forked.modelSelection,
        runtimeMode: forked.runtimeMode,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: new Date().toISOString(),
      }).catch(() => {
        markDecisionSideChatContextInjected(forked.environmentId, forked.threadId, false);
      });
    };
    await run().finally(() => {
      pendingKeyRef.current = null;
      setStartingItemKey(null);
    });
  };

  const sendNote = async (
    item: DecisionInboxItem,
    note: string,
  ): Promise<DecisionSideChatNoteResult> => {
    const trimmed = note.trim();
    if (trimmed.length === 0) return { ok: false, reason: "empty" };
    const itemKey = decisionItemKey(item);
    if (pendingKeyRef.current !== null) return { ok: false, reason: "busy" };

    pendingKeyRef.current = itemKey;
    setSendingNoteItemKey(itemKey);
    const run = async (): Promise<DecisionSideChatNoteResult> => {
      if (environmentId !== null) {
        await awaitDecisionSideChatsHydrated(environmentId);
        let existing = getDecisionSideChatLinkForItem(environmentId, item);
        let existingShell =
          existing !== null
            ? appAtomRegistry.get(
                environmentThreadShells.threadShellAtom(
                  scopeThreadRef(existing.environmentId, existing.threadId),
                ),
              )
            : null;
        if (existing !== null && !isDecisionSideChatShellLive(existingShell)) {
          clearDecisionSideChatLink(existing.environmentId, existing.decisionKey);
          existing = null;
          existingShell = null;
        }
        if (existing === null) {
          const serverSideChat = resolveServerSideChatLink(environmentId, item);
          if (serverSideChat !== null) {
            existing = serverSideChat.link;
            existingShell = serverSideChat.shell;
          }
        }
        if (
          existing !== null &&
          isDecisionSideChatShellLive(existingShell) &&
          existingShell !== null
        ) {
          const hasStarted = sideChatHasStarted(existingShell);
          const resolvedExisting = resolveDecisionSideChatLink(existing, item);
          const attachContext = shouldAttachDecisionSideChatContext({
            link: resolvedExisting,
            text: trimmed,
            hasStarted,
          });
          const sentAt = new Date().toISOString();
          setDecisionSideChatLink({
            ...existing,
            item,
            contextInjected: existing.contextInjected || attachContext,
            lastNoteSentAt: sentAt,
          });
          const targetDraft = getComposerDraftSnapshot(
            scopedThreadKey(existing.environmentId, existing.threadId),
          );
          const payload = attachContext
            ? buildDecisionSideChatNotePayload(item, trimmed)
            : { text: trimmed, context: undefined };
          const queued = await enqueueThreadOutboxMessage({
            environmentId: existing.environmentId,
            threadId: existing.threadId,
            messageId: MessageId.make(uuidv4()),
            commandId: CommandId.make(uuidv4()),
            text: payload.text,
            ...(payload.context ? { context: payload.context } : {}),
            attachments: [],
            restoreToDraft: false,
            modelSelection: targetDraft.modelSelection ?? existingShell.modelSelection,
            runtimeMode: targetDraft.runtimeMode ?? existingShell.runtimeMode,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            createdAt: sentAt,
          }).then(
            () => true,
            () => false,
          );
          if (!queued) {
            if (attachContext) {
              markDecisionSideChatContextInjected(existing.environmentId, existing.threadId, false);
            }
            return { ok: false, reason: "send-failed" };
          }
          return { ok: true, threadId: existing.threadId };
        }
      }

      const forked = await forkTicketSideChat(item);
      if (forked === null) {
        return { ok: false, reason: "unavailable" };
      }

      const sentAt = new Date().toISOString();
      setDecisionSideChatLink({
        environmentId: forked.environmentId,
        decisionKey: itemKey,
        threadId: forked.threadId,
        item,
        contextInjected: true,
        lastNoteSentAt: sentAt,
        createdAt: sentAt,
      });
      forked.clearUnconfirmedFork();

      const notePayload = forked.alreadyStarted
        ? { text: trimmed, context: undefined }
        : buildDecisionSideChatNotePayload(item, trimmed);
      const queued = await enqueueThreadOutboxMessage({
        environmentId: forked.environmentId,
        threadId: forked.threadId,
        messageId: MessageId.make(uuidv4()),
        commandId: CommandId.make(uuidv4()),
        text: notePayload.text,
        ...(notePayload.context ? { context: notePayload.context } : {}),
        attachments: [],
        restoreToDraft: false,
        modelSelection: forked.modelSelection,
        runtimeMode: forked.runtimeMode,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: sentAt,
      }).then(
        () => true,
        () => false,
      );
      if (!queued) {
        markDecisionSideChatContextInjected(forked.environmentId, forked.threadId, false);
        return { ok: false, reason: "send-failed" };
      }
      return { ok: true, threadId: forked.threadId };
    };
    return await run().finally(() => {
      pendingKeyRef.current = null;
      setSendingNoteItemKey(null);
    });
  };

  return {
    startingItemKey,
    sendingNoteItemKey,
    openOrAsk,
    sendNote,
  };
}

export function useDecisionSideChatActions() {
  const selectWorkspaceTab = useSelectWorkspaceTab();
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const archiveThread = useAtomCommand(threadEnvironment.archive, { reportFailure: false });

  const backToInbox = (link: DecisionSideChatLink) => {
    dismissKeyboard();
    if (link.item.urgency !== "now" || link.item.status === "deferred") {
      setDecisionWaitingExpanded(true);
    }
    setDecisionOpenItemKey(link.decisionKey);
    selectWorkspaceTab("inbox");
  };

  const closeSideChat = (link: DecisionSideChatLink) => {
    dismissKeyboard();
    const targetRef = scopeThreadRef(link.environmentId, link.threadId);
    const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(targetRef));
    clearDecisionSideChatLink(link.environmentId, link.decisionKey);
    clearComposerDraftContent(scopedThreadKey(link.environmentId, link.threadId));
    if (shell === null || !sideChatHasStarted(shell)) {
      void deleteThread({
        environmentId: link.environmentId,
        input: { threadId: link.threadId, onlyIfUnused: true },
      });
    } else if (shell.archivedAt === null) {
      void archiveThread({
        environmentId: link.environmentId,
        input: { threadId: link.threadId },
      });
    }
    backToInbox(link);
  };

  return {
    backToInbox,
    closeSideChat,
  };
}
