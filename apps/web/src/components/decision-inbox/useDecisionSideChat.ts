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
  type DecisionInboxItem,
  type EnvironmentId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { orchestrationV2WorktreePending } from "@t3tools/shared/orchestrationV2ThreadError";
import { useRef, useState } from "react";

import { useClosedViewStore } from "~/closedViewStore";
import { useComposerDraftStore } from "~/composerDraftStore";
import { releaseComposerDraftUploads } from "~/lib/composerDraftUploads";
import { newMessageId, newThreadId, randomUUID } from "~/lib/utils";
import { useRightPanelStore, type ThreadSurface } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadShell, waitForThreadShell } from "~/state/entities";
import { environmentServerConfigsAtom } from "~/state/server";
import { environmentThreadDetails, threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { isThreadPoppedOut } from "~/threadPopoutStore";
import {
  clearDecisionSideChatLink,
  getDecisionSideChatLinkForItem,
  markDecisionSideChatContextInjected,
  openDecisionInboxPanel,
  selectDecisionItem,
  setDecisionSideChatLink,
} from "./decisionInboxStore";

const unconfirmedTicketForks = makeUnconfirmedSideChatForks(() => localStorage);

function ticketForkScope(homeThreadRef: ScopedThreadRef, itemKey: string): ScopedThreadRef {
  return scopeThreadRef(
    homeThreadRef.environmentId,
    ThreadId.make(`decision.${canonicalJsonDigest([homeThreadRef.threadId, itemKey])}`),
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
  const shell = readThreadShell(scopeThreadRef(environmentId, threadId));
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

export type DecisionSideChatNoteResult =
  | { readonly ok: true; readonly threadId: ThreadId }
  | { readonly ok: false; readonly reason: "empty" | "busy" | "unavailable" | "send-failed" };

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
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const pendingKeyRef = useRef<string | null>(null);
  const [startingItemKey, setStartingItemKey] = useState<string | null>(null);
  const [sendingNoteItemKey, setSendingNoteItemKey] = useState<string | null>(null);

  const forkTicketSideChat = async (item: DecisionInboxItem) => {
    if (homeThreadRef === null || !canForkFromHomeThread(homeThreadRef)) return null;
    const homeShell = readThreadShell(homeThreadRef);
    if (homeShell === null) return null;

    const itemKey = decisionItemKey(item);
    const forkScope = ticketForkScope(homeThreadRef, itemKey);
    const reused = unconfirmedTicketForks.readReusable(forkScope, () => null);
    const targetThreadId = reused?.targetThreadId ?? newThreadId();
    const commandId = reused?.commandId ?? CommandId.make(randomUUID());
    const targetRef = scopeThreadRef(homeThreadRef.environmentId, targetThreadId);

    const existingLive = reused ? readThreadShell(targetRef) : null;
    if (reused === null || !isDecisionSideChatShellLive(existingLive)) {
      unconfirmedTicketForks.write(forkScope, { targetThreadId, commandId });
      const fork = await forkSideChat({
        environmentId: homeThreadRef.environmentId,
        input: {
          commandId,
          sourceThreadId: homeThreadRef.threadId,
          targetThreadId,
          title: formatDecisionSideChatTitle(item),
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

    const sideChat = readThreadShell(targetRef);
    if (!isDecisionSideChatShellLive(sideChat) || sideChat === null) {
      unconfirmedTicketForks.clear(forkScope, commandId);
      return null;
    }

    const drafts = useComposerDraftStore.getState();
    const homeDraft = drafts.getComposerDraft(homeThreadRef);
    const inheritedRuntimeMode = homeDraft?.runtimeMode ?? homeShell.runtimeMode;
    const inheritedModelSelection =
      (homeDraft?.activeProvider
        ? homeDraft.modelSelectionByProvider[homeDraft.activeProvider]
        : undefined) ?? homeShell.modelSelection;

    if (inheritedRuntimeMode !== sideChat.runtimeMode) {
      await setThreadRuntimeMode({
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
    drafts.setPrompt(targetRef, "");

    return {
      environmentId: homeThreadRef.environmentId,
      threadId: targetThreadId,
      runtimeMode: inheritedRuntimeMode,
      modelSelection: inheritedModelSelection,
      alreadyStarted: sideChatHasStarted(sideChat),
      clearUnconfirmedFork: () => unconfirmedTicketForks.clear(forkScope, commandId),
    };
  };

  const openOrAsk = async (item: DecisionInboxItem) => {
    const itemKey = decisionItemKey(item);
    if (pendingKeyRef.current !== null) return;

    const existing = getDecisionSideChatLinkForItem(environmentId, item);
    if (existing !== null && homeThreadRef !== null) {
      const existingShell = readThreadShell(
        scopeThreadRef(existing.environmentId, existing.threadId),
      );
      if (isDecisionSideChatShellLive(existingShell)) {
        setDecisionSideChatLink({ ...existing, item, lastNoteSentAt: null });
        useRightPanelStore.getState().openThread(homeThreadRef, existing.threadId);
        return;
      }
      clearDecisionSideChatLink(existing.environmentId, existing.decisionKey);
    }

    if (homeThreadRef !== null) {
      const serverSideChat = resolveServerSideChatLink(environmentId, item);
      if (serverSideChat !== null) {
        setDecisionSideChatLink(serverSideChat.link);
        useRightPanelStore.getState().openThread(homeThreadRef, serverSideChat.link.threadId);
        return;
      }
    }

    if (homeThreadRef === null || !canForkFromHomeThread(homeThreadRef)) {
      onFallbackPullIntoChat(formatAskHomeDecisionPrompt(item));
      return;
    }

    pendingKeyRef.current = itemKey;
    setStartingItemKey(itemKey);
    const run = async () => {
      const forked = await forkTicketSideChat(item);
      if (forked === null) {
        onFallbackPullIntoChat(formatAskHomeDecisionPrompt(item));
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

      useRightPanelStore.getState().openThread(homeThreadRef, forked.threadId);

      if (forked.alreadyStarted) return;

      const openingPayload = buildDecisionSideChatOpeningPayload(item);
      void startThreadTurn({
        environmentId: forked.environmentId,
        input: {
          commandId: CommandId.make(randomUUID()),
          threadId: forked.threadId,
          message: {
            messageId: newMessageId(),
            role: "user",
            attachments: [],
            text: openingPayload.text,
            context: openingPayload.context,
          },
          modelSelection: forked.modelSelection,
          titleSeed: formatDecisionSideChatTitle(item),
          runtimeMode: forked.runtimeMode,
          interactionMode: "default",
          createdAt: new Date().toISOString(),
          resendAfterSocketLoss: false,
        },
      }).then((turn) => {
        if (turn._tag === "Failure") {
          markDecisionSideChatContextInjected(forked.environmentId, forked.threadId, false);
        }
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
      let existing = getDecisionSideChatLinkForItem(environmentId, item);
      let existingShell =
        existing !== null
          ? readThreadShell(scopeThreadRef(existing.environmentId, existing.threadId))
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
        const existingRef = scopeThreadRef(existing.environmentId, existing.threadId);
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
        const drafts = useComposerDraftStore.getState();
        const targetDraft = drafts.getComposerDraft(existingRef);
        const modelSelection =
          (targetDraft?.activeProvider
            ? targetDraft.modelSelectionByProvider[targetDraft.activeProvider]
            : undefined) ?? existingShell.modelSelection;
        const runtimeMode = targetDraft?.runtimeMode ?? existingShell.runtimeMode;
        const payload = attachContext
          ? buildDecisionSideChatNotePayload(item, trimmed)
          : { text: trimmed, context: undefined };
        const turn = await startThreadTurn({
          environmentId: existing.environmentId,
          input: {
            commandId: CommandId.make(randomUUID()),
            threadId: existing.threadId,
            message: {
              messageId: newMessageId(),
              role: "user",
              attachments: [],
              text: payload.text,
              ...(payload.context ? { context: payload.context } : {}),
            },
            modelSelection,
            titleSeed: formatDecisionSideChatTitle(item),
            runtimeMode,
            interactionMode: "default",
            createdAt: sentAt,
            resendAfterSocketLoss: false,
          },
        });
        if (turn._tag === "Failure") {
          if (attachContext) {
            markDecisionSideChatContextInjected(existing.environmentId, existing.threadId, false);
          }
          return { ok: false, reason: "send-failed" };
        }
        return { ok: true, threadId: existing.threadId };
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
      const turn = await startThreadTurn({
        environmentId: forked.environmentId,
        input: {
          commandId: CommandId.make(randomUUID()),
          threadId: forked.threadId,
          message: {
            messageId: newMessageId(),
            role: "user",
            attachments: [],
            text: notePayload.text,
            ...(notePayload.context ? { context: notePayload.context } : {}),
          },
          modelSelection: forked.modelSelection,
          titleSeed: formatDecisionSideChatTitle(item),
          runtimeMode: forked.runtimeMode,
          interactionMode: "default",
          createdAt: sentAt,
          resendAfterSocketLoss: false,
        },
      });
      if (turn._tag === "Failure") {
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
