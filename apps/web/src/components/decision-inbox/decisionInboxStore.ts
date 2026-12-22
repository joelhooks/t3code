import {
  buildDecisionInboxQueue,
  classifyDecisionInboxFailure,
  decisionItemKey,
  decisionSideChatKeyForItem,
  findDecisionQueueItemById,
  findDecisionSideChatForThread,
  isDecisionSideChatShellLive,
  removeDecisionSideChatByThreadFromMap,
  removeDecisionSideChatLinkFromMap,
  resolveDecisionInboxLiveState,
  setDecisionSideChatLinkInMap,
  updateDecisionSideChatContextInjectedInMap,
  withDecisionStatus,
  type DecisionAnswerDraft,
  type DecisionInboxFailure,
  type DecisionInboxLiveState,
  type DecisionQueueSelectionTarget,
  type DecisionSideChatLink,
} from "@t3tools/client-runtime/cartridges";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  environmentSessionGenerationAtom,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { sideChatHasStarted } from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import type {
  DecisionInboxItem,
  DecisionInboxListResponse,
  DecisionInboxSettlement,
  EnvironmentId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect } from "react";
import { create } from "zustand";

import { connectionAtomRuntime } from "~/connection/runtime";
import { randomUUID } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadShell, useQuietThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { decisionInboxAvailability, type DecisionInboxSnapshot } from "./decisionInbox.logic";

type DecisionSubmission =
  | { readonly tag: "submitting"; readonly action: "answer" | "defer" }
  | { readonly tag: "accepted"; readonly settlement: DecisionInboxSettlement }
  | { readonly tag: "failed"; readonly failure: DecisionInboxFailure };

interface PendingDecisionItemTarget {
  readonly id: number;
  readonly itemId: string;
}

interface DecisionInboxStoreState {
  readonly byEnvironment: Readonly<Record<string, DecisionInboxSnapshot>>;
  readonly drafts: Readonly<Record<string, DecisionAnswerDraft>>;
  readonly submissionKeys: Readonly<Record<string, string>>;
  readonly selectedByEnvironment: Readonly<Record<string, DecisionQueueSelectionTarget | null>>;
  readonly pendingItemByEnvironment: Readonly<Record<string, PendingDecisionItemTarget | null>>;
  readonly missingItemNoticeByEnvironment: Readonly<Record<string, number | null>>;
  readonly waitingExpandedByEnvironment: Readonly<Record<string, boolean>>;
  readonly submissions: Readonly<Record<string, DecisionSubmission>>;
  readonly sideChatsByKey: Readonly<Record<string, DecisionSideChatLink>>;
}

let pendingDecisionItemSequence = 0;

/** Never persisted: guard specifics can name money and signatures. */
export const useDecisionInboxStore = create<DecisionInboxStoreState>()(() => ({
  byEnvironment: {},
  drafts: {},
  submissionKeys: {},
  selectedByEnvironment: {},
  pendingItemByEnvironment: {},
  missingItemNoticeByEnvironment: {},
  waitingExpandedByEnvironment: {},
  submissions: {},
  sideChatsByKey: {},
}));

export const decisionDraftStoreKey = (environmentId: EnvironmentId, item: DecisionInboxItem) =>
  `${environmentId}:${decisionItemKey(item)}`;

export function getOrCreateDecisionSubmissionKey(key: string): string {
  const existing = useDecisionInboxStore.getState().submissionKeys[key];
  if (existing !== undefined) return existing;
  const created = randomUUID();
  useDecisionInboxStore.setState((state) => ({
    submissionKeys: { ...state.submissionKeys, [key]: created },
  }));
  return created;
}

export function saveDecisionDraft(key: string, draft: DecisionAnswerDraft | null): void {
  useDecisionInboxStore.setState((state) => {
    const { [key]: _previous, ...drafts } = state.drafts;
    const { [key]: _previousKey, ...submissionKeys } = state.submissionKeys;
    return {
      drafts: draft === null ? drafts : { ...drafts, [key]: draft },
      submissionKeys,
    };
  });
}

export function setDecisionSelection(
  environmentId: EnvironmentId,
  selection: DecisionQueueSelectionTarget | null,
): void {
  useDecisionInboxStore.setState((state) => ({
    selectedByEnvironment: { ...state.selectedByEnvironment, [environmentId]: selection },
  }));
}

export function setDecisionWaitingExpanded(environmentId: EnvironmentId, expanded: boolean): void {
  useDecisionInboxStore.setState((state) => ({
    waitingExpandedByEnvironment: {
      ...state.waitingExpandedByEnvironment,
      [environmentId]: expanded,
    },
  }));
}

export function setDecisionSubmission(key: string, submission: DecisionSubmission | null): void {
  useDecisionInboxStore.setState((state) => {
    const { [key]: _previous, ...submissions } = state.submissions;
    return {
      submissions: submission === null ? submissions : { ...submissions, [key]: submission },
    };
  });
}

export function requestPendingDecisionInboxItem(
  environmentId: EnvironmentId,
  itemId: string | null,
): void {
  const trimmed = itemId?.trim() ?? "";
  if (trimmed.length === 0) {
    useDecisionInboxStore.setState((state) => ({
      pendingItemByEnvironment: { ...state.pendingItemByEnvironment, [environmentId]: null },
    }));
    return;
  }

  const existingResponse = useDecisionInboxStore.getState().byEnvironment[environmentId]?.response;
  if (existingResponse != null) {
    const match = findDecisionQueueItemById(
      buildDecisionInboxQueue(existingResponse.items),
      trimmed,
    );
    if (match !== null) {
      useDecisionInboxStore.setState((state) => ({
        selectedByEnvironment: {
          ...state.selectedByEnvironment,
          [environmentId]: {
            section: match.section,
            key: decisionItemKey(match.item),
            index: match.index,
          },
        },
        waitingExpandedByEnvironment:
          match.section === "waiting"
            ? { ...state.waitingExpandedByEnvironment, [environmentId]: true }
            : state.waitingExpandedByEnvironment,
        pendingItemByEnvironment: { ...state.pendingItemByEnvironment, [environmentId]: null },
      }));
      return;
    }
  }

  pendingDecisionItemSequence += 1;
  const id = pendingDecisionItemSequence;
  useDecisionInboxStore.setState((state) => ({
    pendingItemByEnvironment: {
      ...state.pendingItemByEnvironment,
      [environmentId]: { id, itemId: trimmed },
    },
  }));
}

export function clearMissingDecisionInboxNotice(environmentId: EnvironmentId, id: number): void {
  useDecisionInboxStore.setState((state) => {
    if (state.missingItemNoticeByEnvironment[environmentId] !== id) return state;
    return {
      missingItemNoticeByEnvironment: {
        ...state.missingItemNoticeByEnvironment,
        [environmentId]: null,
      },
    };
  });
}

export function applyDecisionInboxResponse(
  environmentId: EnvironmentId,
  response: DecisionInboxListResponse,
): void {
  useDecisionInboxStore.setState((state) => {
    const pending = state.pendingItemByEnvironment[environmentId] ?? null;
    if (pending === null) {
      return {
        byEnvironment: { ...state.byEnvironment, [environmentId]: { response, failure: null } },
      };
    }
    const match = findDecisionQueueItemById(
      buildDecisionInboxQueue(response.items),
      pending.itemId,
    );
    if (match !== null) {
      return {
        byEnvironment: { ...state.byEnvironment, [environmentId]: { response, failure: null } },
        selectedByEnvironment: {
          ...state.selectedByEnvironment,
          [environmentId]: {
            section: match.section,
            key: decisionItemKey(match.item),
            index: match.index,
          },
        },
        waitingExpandedByEnvironment:
          match.section === "waiting"
            ? { ...state.waitingExpandedByEnvironment, [environmentId]: true }
            : state.waitingExpandedByEnvironment,
        pendingItemByEnvironment: { ...state.pendingItemByEnvironment, [environmentId]: null },
      };
    }
    return {
      byEnvironment: { ...state.byEnvironment, [environmentId]: { response, failure: null } },
      pendingItemByEnvironment: { ...state.pendingItemByEnvironment, [environmentId]: null },
      missingItemNoticeByEnvironment:
        response.source !== null
          ? { ...state.missingItemNoticeByEnvironment, [environmentId]: pending.id }
          : state.missingItemNoticeByEnvironment,
    };
  });
}

export function applyDecisionInboxFailure(
  environmentId: EnvironmentId,
  failure: DecisionInboxFailure,
): void {
  useDecisionInboxStore.setState((state) => ({
    byEnvironment: {
      ...state.byEnvironment,
      [environmentId]: { response: state.byEnvironment[environmentId]?.response ?? null, failure },
    },
  }));
}

export function setDecisionSideChatLink(link: DecisionSideChatLink): void {
  useDecisionInboxStore.setState((state) => ({
    sideChatsByKey: setDecisionSideChatLinkInMap(state.sideChatsByKey, link),
  }));
}

export function clearDecisionSideChatLink(environmentId: EnvironmentId, key: string): void {
  useDecisionInboxStore.setState((state) => {
    const next = removeDecisionSideChatLinkFromMap(state.sideChatsByKey, environmentId, key);
    return next === state.sideChatsByKey ? state : { sideChatsByKey: next };
  });
}

export function clearDecisionSideChatLinkByThread(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): void {
  useDecisionInboxStore.setState((state) => {
    const next = removeDecisionSideChatByThreadFromMap(
      state.sideChatsByKey,
      environmentId,
      threadId,
    );
    return next === state.sideChatsByKey ? state : { sideChatsByKey: next };
  });
}

export function markDecisionSideChatContextInjected(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  contextInjected: boolean,
): void {
  useDecisionInboxStore.setState((state) => {
    const next = updateDecisionSideChatContextInjectedInMap(
      state.sideChatsByKey,
      environmentId,
      threadId,
      contextInjected,
    );
    return next === state.sideChatsByKey ? state : { sideChatsByKey: next };
  });
}

export function getDecisionSideChatLinkForItem(
  environmentId: EnvironmentId,
  item: Pick<DecisionInboxItem, "project" | "itemId">,
): DecisionSideChatLink | null {
  return (
    useDecisionInboxStore.getState().sideChatsByKey[
      decisionSideChatKeyForItem(environmentId, item)
    ] ?? null
  );
}

export function getDecisionSideChatByThread(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): DecisionSideChatLink | null {
  return findDecisionSideChatForThread(
    useDecisionInboxStore.getState().sideChatsByKey,
    environmentId,
    threadId,
  );
}

export function useActiveDecisionSideChatForItem(
  environmentId: EnvironmentId,
  item: Pick<DecisionInboxItem, "project" | "itemId">,
): DecisionSideChatLink | null {
  const key = decisionSideChatKeyForItem(environmentId, item);
  const link = useDecisionInboxStore((state) => state.sideChatsByKey[key] ?? null);
  const shell = useQuietThreadShell(
    link === null ? null : scopeThreadRef(link.environmentId, link.threadId),
  );
  return link !== null && isDecisionSideChatShellLive(shell) ? link : null;
}

export function useDecisionSideChatForThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): DecisionSideChatLink | null {
  const link = useDecisionInboxStore((state) =>
    environmentId !== null && threadId !== null
      ? findDecisionSideChatForThread(state.sideChatsByKey, environmentId, threadId)
      : null,
  );
  const shell = useQuietThreadShell(
    link === null ? null : scopeThreadRef(link.environmentId, link.threadId),
  );
  return link !== null && isDecisionSideChatShellLive(shell) ? link : null;
}

/** Selects `item` in its live queue section, expanding Waiting when needed. */
export function selectDecisionItem(environmentId: EnvironmentId, item: DecisionInboxItem): void {
  const key = decisionItemKey(item);
  const response = useDecisionInboxStore.getState().byEnvironment[environmentId]?.response;
  const queue = buildDecisionInboxQueue(response?.items ?? []);
  const urgentIndex = queue.urgent.findIndex((candidate) => decisionItemKey(candidate) === key);
  if (urgentIndex >= 0) {
    setDecisionSelection(environmentId, { section: "urgent", key, index: urgentIndex });
    return;
  }
  const waitingIndex = queue.waiting.findIndex((candidate) => decisionItemKey(candidate) === key);
  if (waitingIndex >= 0) {
    setDecisionWaitingExpanded(environmentId, true);
    setDecisionSelection(environmentId, { section: "waiting", key, index: waitingIndex });
    return;
  }
  const fallbackSection =
    item.urgency === "now" && item.status !== "deferred" ? "urgent" : "waiting";
  if (fallbackSection === "waiting") setDecisionWaitingExpanded(environmentId, true);
  setDecisionSelection(environmentId, { section: fallbackSection, key, index: 0 });
}

/** Opens the Home thread's Inbox tab, unless its environment is known to have no inbox. */
export function openDecisionInboxPanel(ref: ScopedThreadRef): void {
  const snapshot = useDecisionInboxStore.getState().byEnvironment[ref.environmentId];
  if (decisionInboxAvailability(snapshot) === "absent") return;
  useRightPanelStore.getState().open(ref, "decision-inbox");
}

/** Moves an item the server just recorded, so the list does not wait for the next read. */
export function markDecisionSettled(
  environmentId: EnvironmentId,
  settled: DecisionInboxItem,
  status: "answered" | "deferred",
): void {
  if (status === "answered") {
    const link = getDecisionSideChatLinkForItem(environmentId, settled);
    if (link !== null) {
      clearDecisionSideChatLink(environmentId, link.decisionKey);
      const shell = readThreadShell(scopeThreadRef(environmentId, link.threadId));
      if (shell !== null && shell.archivedAt === null && !sideChatHasStarted(shell)) {
        void runAtomCommand(
          appAtomRegistry,
          threadEnvironment.delete,
          { environmentId, input: { threadId: link.threadId, onlyIfUnused: true } },
          { reportFailure: false, reportDefect: false },
        );
      }
    }
  }
  const response = useDecisionInboxStore.getState().byEnvironment[environmentId]?.response;
  if (response == null) return;
  applyDecisionInboxResponse(environmentId, withDecisionStatus(response, settled, status));
}

const NO_LIVE_DECISION_INBOX = Atom.make(AsyncResult.initial<DecisionInboxListResponse, never>());

const liveDecisionInboxAtom = Atom.family((environmentId: EnvironmentId) => {
  const liveAtom = serverEnvironment.decisionInboxLive({ environmentId, input: undefined });
  const sessionGenAtom = environmentSessionGenerationAtom(connectionAtomRuntime, environmentId);
  let lastSessionGen: number | null = null;
  return Atom.make((get) => {
    const sessionGen = get(sessionGenAtom);
    const result = get(liveAtom);
    if (lastSessionGen !== null && lastSessionGen !== sessionGen && AsyncResult.isFailure(result)) {
      lastSessionGen = sessionGen;
      get.registry.schedulerAsync.makeDispatcher().scheduleTask(() => {
        if (AsyncResult.isFailure(get.once(liveAtom))) get.refresh(liveAtom);
      }, 0);
      return result;
    }
    lastSessionGen = sessionGen;
    return result;
  }).pipe(Atom.withLabel(`web:decision-inbox-live:${environmentId}`));
});

export function retryLiveDecisionInboxStream(environmentId: EnvironmentId): void {
  const liveAtom = serverEnvironment.decisionInboxLive({ environmentId, input: undefined });
  // Unsupported stays unsupported for the life of the session; sessionGen retries on reconnect.
  if (resolveDecisionInboxLiveState(appAtomRegistry.get(liveAtom)).status === "error") {
    appAtomRegistry.refresh(liveAtom);
  }
}

/** Subscribes to the live WS inbox stream and mirrors snapshots into the Zustand inbox store. */
export function useLiveDecisionInboxSync(
  environmentId: EnvironmentId | null,
): DecisionInboxLiveState {
  const liveResult = useAtomValue(
    environmentId === null ? NO_LIVE_DECISION_INBOX : liveDecisionInboxAtom(environmentId),
  );
  const liveState = resolveDecisionInboxLiveState(liveResult);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors live WebSocket decision inbox snapshots into the Zustand store
  useEffect(() => {
    if (environmentId === null) return;
    const state = resolveDecisionInboxLiveState(liveResult);
    if (state.status === "live") {
      applyDecisionInboxResponse(environmentId, state.response);
    } else if (state.status === "error") {
      applyDecisionInboxFailure(environmentId, classifyDecisionInboxFailure(state.error));
    }
  }, [environmentId, liveResult]);

  return liveState;
}
