import {
  buildDecisionInboxQueue,
  classifyDecisionInboxFailure,
  decisionItemKey,
  decisionSideChatKeyForItem,
  findDecisionQueueItemById,
  findDecisionSideChatForThread,
  hydratePersistedDecisionSideChatsInMap,
  isDecisionSideChatShellLive,
  parsePersistedDecisionSideChats,
  reconcileDecisionSideChatItemsInMap,
  removeDecisionSideChatByThreadFromMap,
  removeDecisionSideChatLinkFromMap,
  resolveDecisionInboxLiveState,
  resolveDecisionSideChatActivity,
  resolveDecisionSideChatLink,
  serializePersistedDecisionSideChats,
  setDecisionSideChatLinkInMap,
  updateDecisionSideChatContextInjectedInMap,
  withDecisionStatus,
  type DecisionAnswerDraft,
  type DecisionInboxFailure,
  type DecisionInboxLiveState,
  type DecisionQueueSelectionTarget,
  type DecisionSideChatActivity,
  type DecisionSideChatLink,
  type DecisionSideChatRecord,
  type PersistedDecisionSideChatEntry,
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
} from "@t3tools/contracts/decisionInbox";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useAtomValue } from "@effect/atom-react";
import { useEffect } from "react";
import { create } from "zustand";

import { connectionAtomRuntime } from "~/connection/runtime";
import { randomUUID } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readThreadShell, useQuietThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { environmentShell, useEnvironmentShellStatus } from "~/state/shell";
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
  readonly sideChatsByKey: Readonly<Record<string, DecisionSideChatRecord>>;
}

const DECISION_SIDE_CHATS_STORAGE_KEY = "t3code:decision-side-chats:v1";

function readPersistedDecisionSideChats(): ReadonlyArray<PersistedDecisionSideChatEntry> {
  if (typeof window === "undefined") return [];
  try {
    return parsePersistedDecisionSideChats(
      window.localStorage.getItem(DECISION_SIDE_CHATS_STORAGE_KEY),
    );
  } catch {
    return [];
  }
}

function writePersistedDecisionSideChats(
  records: Readonly<Record<string, DecisionSideChatRecord>>,
): void {
  if (typeof window === "undefined") return;
  try {
    const entries = Object.values(records);
    if (entries.length === 0) {
      window.localStorage.removeItem(DECISION_SIDE_CHATS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(
        DECISION_SIDE_CHATS_STORAGE_KEY,
        serializePersistedDecisionSideChats(entries),
      );
    }
  } catch {
    // Ignore storage quota or restricted-mode errors.
  }
}

let pendingDecisionItemSequence = 0;

/** Never persisted: guard specifics can name money and signatures. Only the minimal side-chat link index is persisted. */
export const useDecisionInboxStore = create<DecisionInboxStoreState>()(() => ({
  byEnvironment: {},
  drafts: {},
  submissionKeys: {},
  selectedByEnvironment: {},
  pendingItemByEnvironment: {},
  missingItemNoticeByEnvironment: {},
  waitingExpandedByEnvironment: {},
  submissions: {},
  sideChatsByKey: hydratePersistedDecisionSideChatsInMap({}, readPersistedDecisionSideChats()),
}));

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

/** Clears only the card's unsent note draft once queued to side chat, keeping selected choices. */
export function clearDecisionDraftNote(key: string): void {
  useDecisionInboxStore.setState((state) => {
    const current = state.drafts[key];
    if (current === undefined || current.note.length === 0) return state;
    const { [key]: _previousKey, ...submissionKeys } = state.submissionKeys;
    return {
      drafts: { ...state.drafts, [key]: { ...current, note: "" } },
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
    const sideChatsByKey = reconcileDecisionSideChatItemsInMap(
      state.sideChatsByKey,
      environmentId,
      response.items,
    );
    const pending = state.pendingItemByEnvironment[environmentId] ?? null;
    if (pending === null) {
      return {
        byEnvironment: { ...state.byEnvironment, [environmentId]: { response, failure: null } },
        ...(sideChatsByKey === state.sideChatsByKey ? {} : { sideChatsByKey }),
      };
    }
    const match = findDecisionQueueItemById(
      buildDecisionInboxQueue(response.items),
      pending.itemId,
    );
    if (match !== null) {
      return {
        byEnvironment: { ...state.byEnvironment, [environmentId]: { response, failure: null } },
        ...(sideChatsByKey === state.sideChatsByKey ? {} : { sideChatsByKey }),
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
      ...(sideChatsByKey === state.sideChatsByKey ? {} : { sideChatsByKey }),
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

function isThreadKnownDead(
  environmentId: EnvironmentId,
  shell: ReturnType<typeof readThreadShell>,
): boolean {
  if (shell !== null) return !isDecisionSideChatShellLive(shell);
  return appAtomRegistry.get(environmentShell.statusAtom(environmentId)) === "live";
}

export function setDecisionSideChatLink(link: DecisionSideChatLink): void {
  let nextRecords: Readonly<Record<string, DecisionSideChatRecord>> | null = null;
  useDecisionInboxStore.setState((state) => {
    nextRecords = setDecisionSideChatLinkInMap(state.sideChatsByKey, link);
    return { sideChatsByKey: nextRecords };
  });
  if (nextRecords !== null) writePersistedDecisionSideChats(nextRecords);
}

export function clearDecisionSideChatLink(environmentId: EnvironmentId, key: string): void {
  let nextRecords: Readonly<Record<string, DecisionSideChatRecord>> | null = null;
  useDecisionInboxStore.setState((state) => {
    const next = removeDecisionSideChatLinkFromMap(state.sideChatsByKey, environmentId, key);
    if (next === state.sideChatsByKey) return state;
    nextRecords = next;
    return { sideChatsByKey: next };
  });
  if (nextRecords !== null) writePersistedDecisionSideChats(nextRecords);
}

export function clearDecisionSideChatLinkByThread(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): void {
  let nextRecords: Readonly<Record<string, DecisionSideChatRecord>> | null = null;
  useDecisionInboxStore.setState((state) => {
    const next = removeDecisionSideChatByThreadFromMap(
      state.sideChatsByKey,
      environmentId,
      threadId,
    );
    if (next === state.sideChatsByKey) return state;
    nextRecords = next;
    return { sideChatsByKey: next };
  });
  if (nextRecords !== null) writePersistedDecisionSideChats(nextRecords);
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
): DecisionSideChatRecord | null {
  const record =
    useDecisionInboxStore.getState().sideChatsByKey[
      decisionSideChatKeyForItem(environmentId, item)
    ] ?? null;
  if (record === null) return null;
  const shell = readThreadShell(scopeThreadRef(record.environmentId, record.threadId));
  if (isThreadKnownDead(record.environmentId, shell)) {
    clearDecisionSideChatLink(record.environmentId, record.decisionKey);
    return null;
  }
  return record;
}

export function getDecisionSideChatByThread(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): DecisionSideChatLink | null {
  const state = useDecisionInboxStore.getState();
  const record = findDecisionSideChatForThread(state.sideChatsByKey, environmentId, threadId);
  if (record === null) return null;
  const shell = readThreadShell(scopeThreadRef(record.environmentId, record.threadId));
  if (isThreadKnownDead(record.environmentId, shell)) {
    clearDecisionSideChatLink(record.environmentId, record.decisionKey);
    return null;
  }
  const fallbackItem =
    record.item === null
      ? (state.byEnvironment[environmentId]?.response?.items.find(
          (candidate) => decisionItemKey(candidate) === record.decisionKey,
        ) ?? null)
      : null;
  return resolveDecisionSideChatLink(record, fallbackItem);
}

interface ActiveDecisionSideChatStatus {
  readonly link: DecisionSideChatLink | null;
  readonly activity: DecisionSideChatActivity;
}

export function useActiveDecisionSideChatStatusForItem(
  environmentId: EnvironmentId,
  item: DecisionInboxItem,
): ActiveDecisionSideChatStatus {
  const key = decisionSideChatKeyForItem(environmentId, item);
  const record = useDecisionInboxStore((state) => state.sideChatsByKey[key] ?? null);
  const shell = useQuietThreadShell(
    record === null ? null : scopeThreadRef(record.environmentId, record.threadId),
  );
  const shellStatus = useEnvironmentShellStatus(environmentId);
  const isDead =
    record !== null &&
    (shell !== null ? !isDecisionSideChatShellLive(shell) : shellStatus === "live");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prunes persisted decision side-chat links once the live thread shell confirms deletion or archival
  useEffect(() => {
    if (isDead && record !== null) {
      clearDecisionSideChatLink(record.environmentId, record.decisionKey);
    }
  }, [isDead, record]);

  if (record === null || !isDecisionSideChatShellLive(shell)) {
    return { link: null, activity: "idle" };
  }
  return {
    link: resolveDecisionSideChatLink(record, item),
    activity: resolveDecisionSideChatActivity(shell, { wakeAfterAt: record.lastNoteSentAt }),
  };
}

export function useDecisionSideChatForThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): DecisionSideChatLink | null {
  const record = useDecisionInboxStore((state) =>
    environmentId !== null && threadId !== null
      ? findDecisionSideChatForThread(state.sideChatsByKey, environmentId, threadId)
      : null,
  );
  const liveItems = useDecisionInboxStore((state) =>
    environmentId === null ? undefined : state.byEnvironment[environmentId]?.response?.items,
  );
  const shell = useQuietThreadShell(
    record === null ? null : scopeThreadRef(record.environmentId, record.threadId),
  );
  const shellStatus = useEnvironmentShellStatus(environmentId);
  const isDead =
    record !== null &&
    (shell !== null ? !isDecisionSideChatShellLive(shell) : shellStatus === "live");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prunes persisted decision side-chat links once the live thread shell confirms deletion or archival
  useEffect(() => {
    if (isDead && record !== null) {
      clearDecisionSideChatLink(record.environmentId, record.decisionKey);
    }
  }, [isDead, record]);

  if (record === null || !isDecisionSideChatShellLive(shell)) return null;
  const fallbackItem =
    record.item === null && liveItems !== undefined
      ? (liveItems.find((candidate) => decisionItemKey(candidate) === record.decisionKey) ?? null)
      : null;
  return resolveDecisionSideChatLink(record, fallbackItem);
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

/** Optimistically marks an item as sleeping for investigation with its server-backed sideChatRef. */
export function markDecisionSleepingForInvestigation(
  environmentId: EnvironmentId,
  item: DecisionInboxItem,
  threadId: ThreadId,
): void {
  const response = useDecisionInboxStore.getState().byEnvironment[environmentId]?.response;
  if (response == null) return;
  const key = decisionItemKey(item);
  const deferred = withDecisionStatus(response, item, "deferred");
  applyDecisionInboxResponse(environmentId, {
    ...deferred,
    items: deferred.items.map((candidate) =>
      decisionItemKey(candidate) === key
        ? {
            ...candidate,
            snoozeReason: "investigating" as const,
            sideChatRef: { environmentId, threadId },
          }
        : candidate,
    ),
  });
}

/** Restores an undone item back to open in the local snapshot without waiting for the next read. */
export function markDecisionReopened(
  environmentId: EnvironmentId,
  reopened: DecisionInboxItem,
): void {
  const response = useDecisionInboxStore.getState().byEnvironment[environmentId]?.response;
  if (response == null) return;
  const key = decisionItemKey(reopened);
  const hasItem = response.items.some((candidate) => decisionItemKey(candidate) === key);
  const base = hasItem
    ? response
    : { ...response, items: [...response.items, { ...reopened, status: "open" as const }] };
  applyDecisionInboxResponse(environmentId, withDecisionStatus(base, reopened, "open"));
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
      // Every visible card and Home can observe the same emission.
      if (
        useDecisionInboxStore.getState().byEnvironment[environmentId]?.response === state.response
      )
        return;
      applyDecisionInboxResponse(environmentId, state.response);
    } else if (state.status === "error") {
      applyDecisionInboxFailure(environmentId, classifyDecisionInboxFailure(state.error));
    }
  }, [environmentId, liveResult]);

  return liveState;
}
