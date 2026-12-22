import {
  formatAskHomeDecisionPrompt,
  formatDecisionSideChatTitle,
  isDecisionSideChatShellLive,
  type DecisionSideChatLink,
} from "@t3tools/client-runtime/cartridges";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { sideChatHasStarted } from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import {
  CommandId,
  type DecisionInboxItem,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
import { useRef, useState } from "react";

import { useClosedViewStore } from "~/closedViewStore";
import { useComposerDraftStore } from "~/composerDraftStore";
import { releaseComposerDraftUploads } from "~/lib/composerDraftUploads";
import { newThreadId, randomUUID } from "~/lib/utils";
import { useRightPanelStore, type ThreadSurface } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadShell, waitForThreadShell } from "~/state/entities";
import { environmentServerConfigsAtom } from "~/state/server";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { isThreadPoppedOut } from "~/threadPopoutStore";
import { decisionKey } from "./decisionInbox.logic";
import {
  clearDecisionSideChatLink,
  getDecisionSideChatLinkForItem,
  openDecisionInboxPanel,
  selectDecisionItem,
  setDecisionSideChatLink,
} from "./decisionInboxStore";

function canForkFromHomeThread(homeThreadRef: ScopedThreadRef | null): boolean {
  if (homeThreadRef === null || isThreadPoppedOut(homeThreadRef)) return false;
  const serverConfig =
    appAtomRegistry.get(environmentServerConfigsAtom).get(homeThreadRef.environmentId) ?? null;
  if (serverConfig?.environment.capabilities.sideChats !== true) return false;
  const homeShell = readThreadShell(homeThreadRef);
  if (homeShell === null || homeShell.archivedAt !== null || homeShell.deletedAt !== null) {
    return false;
  }
  if (homeShell.lineage.sideChat === true) return false;
  if (homeShell.lineage.relationshipToParent === "subagent") return false;
  const projection = appAtomRegistry.get(
    environmentThreadDetails.quietThreadAtom(homeThreadRef),
  )?.projection;
  if (orchestrationV2WorktreePending(homeShell.worktreePath ?? null, projection?.runs ?? [])) {
    return false;
  }
  return true;
}

export function useDecisionSideChat(input: {
  readonly environmentId: EnvironmentId;
  readonly homeThreadRef: ScopedThreadRef | null;
  readonly onFallbackPullIntoChat: (text: string) => void;
}) {
  const { environmentId, homeThreadRef, onFallbackPullIntoChat } = input;
  const forkSideChat = useAtomCommand(threadEnvironment.forkSideChat, { reportFailure: false });
  const setThreadRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  const pendingKeyRef = useRef<string | null>(null);
  const [startingItemKey, setStartingItemKey] = useState<string | null>(null);

  const openOrAsk = async (item: DecisionInboxItem) => {
    const itemKey = decisionKey(item);
    if (pendingKeyRef.current !== null) return;

    const existing = getDecisionSideChatLinkForItem(environmentId, item);
    if (existing !== null && homeThreadRef !== null) {
      const existingShell = readThreadShell(
        scopeThreadRef(existing.environmentId, existing.threadId),
      );
      if (isDecisionSideChatShellLive(existingShell)) {
        setDecisionSideChatLink({ ...existing, item });
        useRightPanelStore.getState().openThread(homeThreadRef, existing.threadId);
        return;
      }
      clearDecisionSideChatLink(existing.environmentId, existing.decisionKey);
    }

    if (homeThreadRef === null || !canForkFromHomeThread(homeThreadRef)) {
      onFallbackPullIntoChat(formatAskHomeDecisionPrompt(item));
      return;
    }

    const homeShell = readThreadShell(homeThreadRef);
    if (homeShell === null) {
      onFallbackPullIntoChat(formatAskHomeDecisionPrompt(item));
      return;
    }

    pendingKeyRef.current = itemKey;
    setStartingItemKey(itemKey);
    const run = async () => {
      const targetThreadId = newThreadId();
      const targetRef = scopeThreadRef(homeThreadRef.environmentId, targetThreadId);
      const fork = await forkSideChat({
        environmentId: homeThreadRef.environmentId,
        input: {
          commandId: CommandId.make(randomUUID()),
          sourceThreadId: homeThreadRef.threadId,
          targetThreadId,
          title: formatDecisionSideChatTitle(item),
        },
      });
      if (fork._tag === "Failure" || !(await waitForThreadShell(targetRef))) {
        onFallbackPullIntoChat(formatAskHomeDecisionPrompt(item));
        return;
      }

      const sideChat = readThreadShell(targetRef);
      if (!isDecisionSideChatShellLive(sideChat) || sideChat === null) {
        onFallbackPullIntoChat(formatAskHomeDecisionPrompt(item));
        return;
      }

      const drafts = useComposerDraftStore.getState();
      const homeDraft = drafts.getComposerDraft(homeThreadRef);
      const inheritedRuntimeMode = homeDraft?.runtimeMode ?? homeShell.runtimeMode;
      const inheritedModelSelection =
        (homeDraft?.activeProvider
          ? homeDraft.modelSelectionByProvider[homeDraft.activeProvider]
          : undefined) ?? homeShell.modelSelection;

      if (inheritedRuntimeMode !== sideChat.runtimeMode) {
        void setThreadRuntimeMode({
          environmentId: homeThreadRef.environmentId,
          input: {
            threadId: targetThreadId,
            runtimeMode: inheritedRuntimeMode,
            createdAt: new Date().toISOString(),
          },
        });
      }
      drafts.setRuntimeMode(targetRef, inheritedRuntimeMode);
      drafts.setModelSelection(targetRef, inheritedModelSelection);
      // Option 1: open with empty composer ready for the user's question.
      drafts.setPrompt(targetRef, "");

      setDecisionSideChatLink({
        environmentId: homeThreadRef.environmentId,
        decisionKey: itemKey,
        threadId: targetThreadId,
        item,
        contextInjected: false,
        createdAt: new Date().toISOString(),
      });

      useRightPanelStore.getState().openThread(homeThreadRef, targetThreadId);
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

export function useDecisionSideChatActions(parentRef: ScopedThreadRef) {
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const archiveThread = useAtomCommand(threadEnvironment.archive, { reportFailure: false });

  const backToInbox = (link: DecisionSideChatLink) => {
    selectDecisionItem(link.environmentId, link.item);
    openDecisionInboxPanel(parentRef);
  };

  const closeSideChat = (link: DecisionSideChatLink, surface: ThreadSurface) => {
    const targetRef = scopeThreadRef(link.environmentId, link.threadId);
    const shell = readThreadShell(targetRef);
    clearDecisionSideChatLink(link.environmentId, link.decisionKey);
    releaseComposerDraftUploads(targetRef);
    useComposerDraftStore.getState().clearDraftThread(targetRef);
    useRightPanelStore.getState().closeSurface(parentRef, surface.id);
    useClosedViewStore.getState().forget({ kind: "panel-tab", threadRef: parentRef, surface });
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
