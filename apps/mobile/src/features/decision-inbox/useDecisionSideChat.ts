import {
  buildDecisionSideChatOpeningPayload,
  decisionItemKey,
  formatAskHomeDecisionPrompt,
  formatDecisionSideChatTitle,
  isDecisionSideChatShellLive,
  type DecisionSideChatLink,
} from "@t3tools/client-runtime/cartridges";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { sideChatHasStarted } from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  ThreadId,
  type DecisionInboxItem,
  type EnvironmentId,
} from "@t3tools/contracts";
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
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
          setDecisionSideChatLink({ ...existing, item });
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
    }

    if (homeParent === null || !canForkFromHomeThread(homeParent)) {
      openFallbackDraft(item);
      return;
    }

    pendingKeyRef.current = itemKey;
    setStartingItemKey(itemKey);
    const run = async () => {
      const targetThreadId = ThreadId.make(uuidv4());
      const targetRef = scopeThreadRef(homeParent.environmentId, targetThreadId);
      const fork = await forkSideChat({
        environmentId: homeParent.environmentId,
        input: {
          commandId: CommandId.make(uuidv4()),
          sourceThreadId: homeParent.id,
          targetThreadId,
          title: formatDecisionSideChatTitle(item),
          creationSource: "mobile",
        },
      });
      if (fork._tag === "Failure" || !(await waitForThreadShell(targetRef))) {
        openFallbackDraft(item);
        return;
      }

      const sideChat = appAtomRegistry.get(environmentThreadShells.threadShellAtom(targetRef));
      if (!isDecisionSideChatShellLive(sideChat) || sideChat === null) {
        openFallbackDraft(item);
        return;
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

      setDecisionSideChatLink({
        environmentId: homeParent.environmentId,
        decisionKey: itemKey,
        threadId: targetThreadId,
        item,
        contextInjected: true,
        createdAt: new Date().toISOString(),
      });

      selectDetail({
        name: "Thread",
        params: {
          environmentId: String(homeParent.environmentId),
          threadId: String(targetThreadId),
        },
      });

      const openingPayload = buildDecisionSideChatOpeningPayload(item);
      void enqueueThreadOutboxMessage({
        environmentId: homeParent.environmentId,
        threadId: targetThreadId,
        messageId: MessageId.make(uuidv4()),
        commandId: CommandId.make(uuidv4()),
        text: openingPayload.text,
        context: openingPayload.context,
        attachments: [],
        restoreToDraft: false,
        modelSelection: inheritedModelSelection,
        runtimeMode: inheritedRuntimeMode,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: new Date().toISOString(),
      }).catch(() => {
        markDecisionSideChatContextInjected(homeParent.environmentId, targetThreadId, false);
      });
    };
    await run().finally(() => {
      pendingKeyRef.current = null;
      setStartingItemKey(null);
    });
  };

  return {
    startingItemKey,
    openOrAsk,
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
