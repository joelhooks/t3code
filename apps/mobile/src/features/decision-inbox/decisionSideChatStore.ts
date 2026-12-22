import {
  decisionItemKey,
  decisionSideChatKeyForItem,
  findDecisionSideChatForThread,
  hydratePersistedDecisionSideChatsInMap,
  isDecisionSideChatShellLive,
  parsePersistedDecisionSideChats,
  reconcileDecisionSideChatItemsInMap,
  removeDecisionSideChatLinkFromMap,
  resolveDecisionSideChatActivity,
  resolveDecisionSideChatLink,
  serializePersistedDecisionSideChats,
  setDecisionSideChatLinkInMap,
  updateDecisionSideChatContextInjectedInMap,
  type DecisionSideChatActivity,
  type DecisionSideChatLink,
  type DecisionSideChatRecord,
  type PersistedDecisionSideChatEntry,
} from "@t3tools/client-runtime/cartridges";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { DecisionInboxItem, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import * as MobileDatabase from "../../persistence/mobile-database";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";

const SIDE_CHAT_CACHE_KEY = "side-chats";
const SIDE_CHAT_CACHE_SCHEMA_VERSION = 1;

/** Active decision-card side chats keyed by `(environmentId, decisionItemKey)`. */
const decisionSideChatsAtom = Atom.make<Readonly<Record<string, DecisionSideChatRecord>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:decision-inbox-side-chats"),
);

const NO_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null);
const NO_PERSISTED_LOAD_ATOM = Atom.make(
  AsyncResult.success<ReadonlyArray<PersistedDecisionSideChatEntry>>([]),
);
const NO_SHELL_STATE_ATOM = Atom.make<EnvironmentShellState>(EMPTY_SHELL_STATE);
const selectShellLive = (state: EnvironmentShellState) => state.status === "live";

const hydratedEnvironments = new Set<EnvironmentId>();
const dirtyBeforeHydration = new Set<EnvironmentId>();
const removedKeysBeforeHydration = new Map<EnvironmentId, Set<string>>();
const liveItemsByEnvironment = new Map<EnvironmentId, ReadonlyArray<DecisionInboxItem>>();
const hydrationWaiters = new Map<EnvironmentId, Array<() => void>>();

const persistSideChatsAtom = connectionAtomRuntime
  .fn(
    (input: {
      readonly environmentId: EnvironmentId;
      readonly entries: ReadonlyArray<PersistedDecisionSideChatEntry>;
    }) =>
      Effect.gen(function* () {
        const database = yield* MobileDatabase.MobileDatabase;
        if (input.entries.length === 0) {
          yield* database.removeCache(input.environmentId, "decision-inbox", SIDE_CHAT_CACHE_KEY);
          return;
        }
        yield* database.saveCache(
          input.environmentId,
          "decision-inbox",
          SIDE_CHAT_CACHE_KEY,
          SIDE_CHAT_CACHE_SCHEMA_VERSION,
          serializePersistedDecisionSideChats(input.entries),
        );
      }).pipe(Effect.ignore),
  )
  .pipe(Atom.withLabel("mobile:decision-inbox-side-chats:persist"));

function persistEnvironmentSideChats(environmentId: EnvironmentId): void {
  const records = appAtomRegistry.get(decisionSideChatsAtom);
  const entries = Object.values(records).filter((record) => record.environmentId === environmentId);
  appAtomRegistry.set(persistSideChatsAtom, { environmentId, entries });
}

function hydrateEnvironmentEntries(
  environmentId: EnvironmentId,
  persisted: ReadonlyArray<PersistedDecisionSideChatEntry>,
): void {
  const removedKeys = removedKeysBeforeHydration.get(environmentId);
  const filtered = persisted.filter(
    (entry) =>
      entry.environmentId === environmentId &&
      (removedKeys === undefined || !removedKeys.has(entry.decisionKey)),
  );
  const current = appAtomRegistry.get(decisionSideChatsAtom);
  const merged = hydratePersistedDecisionSideChatsInMap(
    current,
    filtered,
    liveItemsByEnvironment.get(environmentId),
  );
  if (merged !== current) {
    appAtomRegistry.set(decisionSideChatsAtom, merged);
  }
  hydratedEnvironments.add(environmentId);
  removedKeysBeforeHydration.delete(environmentId);
  const wasDirty = dirtyBeforeHydration.delete(environmentId);
  if (wasDirty) {
    persistEnvironmentSideChats(environmentId);
  }
  const waiters = hydrationWaiters.get(environmentId);
  if (waiters !== undefined) {
    hydrationWaiters.delete(environmentId);
    for (const resolve of waiters) resolve();
  }
}

const persistedSideChatsLoadAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom(
      Effect.gen(function* () {
        const database = yield* MobileDatabase.MobileDatabase;
        const raw = yield* database.loadCache(environmentId, "decision-inbox", SIDE_CHAT_CACHE_KEY);
        const entries = parsePersistedDecisionSideChats(Option.getOrNull(raw));
        void Promise.resolve().then(() => hydrateEnvironmentEntries(environmentId, entries));
        return entries;
      }).pipe(
        Effect.catch(() => {
          void Promise.resolve().then(() => hydrateEnvironmentEntries(environmentId, []));
          return Effect.succeed<ReadonlyArray<PersistedDecisionSideChatEntry>>([]);
        }),
      ),
    )
    .pipe(Atom.keepAlive, Atom.withLabel(`mobile:decision-inbox-side-chats-load:${environmentId}`)),
);

function ensureHydrationStarted(environmentId: EnvironmentId): void {
  if (!hydratedEnvironments.has(environmentId)) {
    appAtomRegistry.get(persistedSideChatsLoadAtom(environmentId));
  }
}

export function awaitDecisionSideChatsHydrated(environmentId: EnvironmentId): Promise<void> {
  if (hydratedEnvironments.has(environmentId)) return Promise.resolve();
  ensureHydrationStarted(environmentId);
  if (hydratedEnvironments.has(environmentId)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const list = hydrationWaiters.get(environmentId);
    if (list !== undefined) {
      list.push(resolve);
    } else {
      hydrationWaiters.set(environmentId, [resolve]);
    }
  });
}

function isThreadKnownDead(
  environmentId: EnvironmentId,
  shell: EnvironmentThreadShell | null,
): boolean {
  if (shell !== null) return !isDecisionSideChatShellLive(shell);
  return appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)).status === "live";
}

function findLiveItemForDecisionKey(
  environmentId: EnvironmentId,
  decisionKey: string,
): DecisionInboxItem | null {
  const items = liveItemsByEnvironment.get(environmentId);
  if (items === undefined) return null;
  return items.find((candidate) => decisionItemKey(candidate) === decisionKey) ?? null;
}

export function syncDecisionSideChatItems(
  environmentId: EnvironmentId,
  items: ReadonlyArray<DecisionInboxItem>,
): void {
  liveItemsByEnvironment.set(environmentId, items);
  ensureHydrationStarted(environmentId);
  const current = appAtomRegistry.get(decisionSideChatsAtom);
  const next = reconcileDecisionSideChatItemsInMap(current, environmentId, items);
  if (next !== current) {
    appAtomRegistry.set(decisionSideChatsAtom, next);
  }
}

export function setDecisionSideChatLink(link: DecisionSideChatLink): void {
  ensureHydrationStarted(link.environmentId);
  removedKeysBeforeHydration.get(link.environmentId)?.delete(link.decisionKey);
  if (!hydratedEnvironments.has(link.environmentId)) {
    dirtyBeforeHydration.add(link.environmentId);
  }
  appAtomRegistry.set(
    decisionSideChatsAtom,
    setDecisionSideChatLinkInMap(appAtomRegistry.get(decisionSideChatsAtom), link),
  );
  persistEnvironmentSideChats(link.environmentId);
}

export function clearDecisionSideChatLink(environmentId: EnvironmentId, decisionKey: string): void {
  if (!hydratedEnvironments.has(environmentId)) {
    dirtyBeforeHydration.add(environmentId);
    let removed = removedKeysBeforeHydration.get(environmentId);
    if (removed === undefined) {
      removed = new Set();
      removedKeysBeforeHydration.set(environmentId, removed);
    }
    removed.add(decisionKey);
  }
  const current = appAtomRegistry.get(decisionSideChatsAtom);
  const next = removeDecisionSideChatLinkFromMap(current, environmentId, decisionKey);
  if (next !== current) {
    appAtomRegistry.set(decisionSideChatsAtom, next);
    persistEnvironmentSideChats(environmentId);
  }
}

export function markDecisionSideChatContextInjected(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  contextInjected: boolean,
): void {
  const current = appAtomRegistry.get(decisionSideChatsAtom);
  const next = updateDecisionSideChatContextInjectedInMap(
    current,
    environmentId,
    threadId,
    contextInjected,
  );
  if (next !== current) appAtomRegistry.set(decisionSideChatsAtom, next);
}

export function getDecisionSideChatLinkForItem(
  environmentId: EnvironmentId,
  item: Pick<DecisionInboxItem, "project" | "itemId">,
): DecisionSideChatRecord | null {
  ensureHydrationStarted(environmentId);
  const record =
    appAtomRegistry.get(decisionSideChatsAtom)[decisionSideChatKeyForItem(environmentId, item)] ??
    null;
  if (record === null) return null;
  const shell = appAtomRegistry.get(
    environmentThreadShells.threadShellAtom(scopeThreadRef(record.environmentId, record.threadId)),
  );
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
  ensureHydrationStarted(environmentId);
  const record = findDecisionSideChatForThread(
    appAtomRegistry.get(decisionSideChatsAtom),
    environmentId,
    threadId,
  );
  if (record === null) return null;
  const shell = appAtomRegistry.get(
    environmentThreadShells.threadShellAtom(scopeThreadRef(record.environmentId, record.threadId)),
  );
  if (isThreadKnownDead(record.environmentId, shell)) {
    clearDecisionSideChatLink(record.environmentId, record.decisionKey);
    return null;
  }
  return resolveDecisionSideChatLink(
    record,
    record.item === null
      ? findLiveItemForDecisionKey(record.environmentId, record.decisionKey)
      : null,
  );
}

interface ActiveDecisionSideChatStatus {
  readonly link: DecisionSideChatLink | null;
  readonly activity: DecisionSideChatActivity;
}

export function useActiveDecisionSideChatStatusForItem(
  environmentId: EnvironmentId,
  item: DecisionInboxItem,
): ActiveDecisionSideChatStatus {
  useAtomMount(persistedSideChatsLoadAtom(environmentId));
  const links = useAtomValue(decisionSideChatsAtom);
  const record = links[decisionSideChatKeyForItem(environmentId, item)] ?? null;
  const shell = useAtomValue(
    record === null
      ? NO_THREAD_SHELL_ATOM
      : environmentThreadShells.threadShellAtom(
          scopeThreadRef(record.environmentId, record.threadId),
        ),
  );
  const shellLive = useAtomValue(environmentShell.stateValueAtom(environmentId), selectShellLive);
  const isDead =
    record !== null && (shell !== null ? !isDecisionSideChatShellLive(shell) : shellLive);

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
  useAtomMount(
    environmentId === null ? NO_PERSISTED_LOAD_ATOM : persistedSideChatsLoadAtom(environmentId),
  );
  const links = useAtomValue(decisionSideChatsAtom);
  const record =
    environmentId !== null && threadId !== null
      ? findDecisionSideChatForThread(links, environmentId, threadId)
      : null;
  const shell = useAtomValue(
    record === null
      ? NO_THREAD_SHELL_ATOM
      : environmentThreadShells.threadShellAtom(
          scopeThreadRef(record.environmentId, record.threadId),
        ),
  );
  const shellLive = useAtomValue(
    environmentId === null ? NO_SHELL_STATE_ATOM : environmentShell.stateValueAtom(environmentId),
    selectShellLive,
  );
  const isDead =
    record !== null && (shell !== null ? !isDecisionSideChatShellLive(shell) : shellLive);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prunes persisted decision side-chat links once the live thread shell confirms deletion or archival
  useEffect(() => {
    if (isDead && record !== null) {
      clearDecisionSideChatLink(record.environmentId, record.decisionKey);
    }
  }, [isDead, record]);

  return record !== null && isDecisionSideChatShellLive(shell)
    ? resolveDecisionSideChatLink(record)
    : null;
}
