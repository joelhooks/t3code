import {
  decisionSideChatKeyForItem,
  findDecisionSideChatForThread,
  groupDecisionInboxItems,
  isDecisionSideChatShellLive,
  removeDecisionSideChatByThreadFromMap,
  removeDecisionSideChatLinkFromMap,
  setDecisionSideChatLinkInMap,
  updateDecisionSideChatContextInjectedInMap,
  type DecisionSideChatLink,
} from "@t3tools/client-runtime/cartridges";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { sideChatHasStarted } from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import type {
  DecisionInboxItem,
  DecisionInboxListResponse,
  DecisionInboxSettlement,
  EnvironmentId,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { create } from "zustand";

import { randomUUID } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadShell, useQuietThreadShell } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import {
  buildDecisionInboxQueue,
  decisionInboxAvailability,
  decisionKey,
  type DecisionDraft,
  type DecisionInboxFailure,
  type DecisionInboxSnapshot,
  type DecisionSelection,
} from "./decisionInbox.logic";

type DecisionSubmission =
  | { readonly tag: "submitting"; readonly action: "answer" | "defer" }
  | { readonly tag: "accepted"; readonly settlement: DecisionInboxSettlement }
  | { readonly tag: "failed"; readonly failure: DecisionInboxFailure };

interface DecisionInboxStoreState {
  readonly byEnvironment: Readonly<Record<string, DecisionInboxSnapshot>>;
  readonly drafts: Readonly<Record<string, DecisionDraft>>;
  readonly submissionKeys: Readonly<Record<string, string>>;
  readonly selectedByEnvironment: Readonly<Record<string, DecisionSelection | null>>;
  readonly waitingExpandedByEnvironment: Readonly<Record<string, boolean>>;
  readonly submissions: Readonly<Record<string, DecisionSubmission>>;
  readonly sideChatsByKey: Readonly<Record<string, DecisionSideChatLink>>;
}

/** Never persisted: guard specifics can name money and signatures. */
export const useDecisionInboxStore = create<DecisionInboxStoreState>()(() => ({
  byEnvironment: {},
  drafts: {},
  submissionKeys: {},
  selectedByEnvironment: {},
  waitingExpandedByEnvironment: {},
  submissions: {},
  sideChatsByKey: {},
}));

export const decisionDraftKey = (environmentId: EnvironmentId, item: DecisionInboxItem) =>
  `${environmentId}:${decisionKey(item)}`;

export function getOrCreateDecisionSubmissionKey(key: string): string {
  const existing = useDecisionInboxStore.getState().submissionKeys[key];
  if (existing !== undefined) return existing;
  const created = randomUUID();
  useDecisionInboxStore.setState((state) => ({
    submissionKeys: { ...state.submissionKeys, [key]: created },
  }));
  return created;
}

export function saveDecisionDraft(key: string, draft: DecisionDraft | null): void {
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
  selection: DecisionSelection | null,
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

export function applyDecisionInboxResponse(
  environmentId: EnvironmentId,
  response: DecisionInboxListResponse,
): void {
  useDecisionInboxStore.setState((state) => ({
    byEnvironment: { ...state.byEnvironment, [environmentId]: { response, failure: null } },
  }));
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
  const key = decisionKey(item);
  const response = useDecisionInboxStore.getState().byEnvironment[environmentId]?.response;
  const queue = buildDecisionInboxQueue(response?.items ?? []);
  const urgentIndex = queue.urgent.findIndex((candidate) => decisionKey(candidate) === key);
  if (urgentIndex >= 0) {
    setDecisionSelection(environmentId, { section: "urgent", key, index: urgentIndex });
    return;
  }
  const waitingIndex = queue.waiting.findIndex((candidate) => decisionKey(candidate) === key);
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
  const key = decisionKey(settled);
  const items = response.items.map((item) =>
    decisionKey(item) === key ? { ...item, status } : item,
  );
  const groups = groupDecisionInboxItems(items);
  const [now, today, later] = [groups.now.length, groups.today.length, groups.later.length];
  applyDecisionInboxResponse(environmentId, {
    ...response,
    items,
    counts: { now, today, later, total: now + today + later },
  });
}
