import {
  findSettledHtmlCard,
  hydrateSettledHtmlCardsInMap,
  parseSettledHtmlCards,
  recordSettledHtmlCardInMap,
  serializeSettledHtmlCards,
  type SettledHtmlCardEntry,
  type SettledHtmlCardsMap,
} from "@t3tools/client-runtime/cartridges";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { validActionKind } from "@t3tools/shared/htmlRender";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { connectionAtomRuntime } from "../../connection/runtime";
import { createCacheSave } from "../../persistence/cache-save";
import * as MobileDatabase from "../../persistence/mobile-database";
import { appAtomRegistry } from "../../state/atom-registry";
import { threadOutboxManager, type QueuedThreadMessage } from "../../state/thread-outbox";

const SETTLED_HTML_CARDS_CACHE_KEY = "settled-v1";
const SETTLED_HTML_CARDS_SCHEMA_VERSION = 1;

const NO_PERSISTED_LOAD_ATOM = Atom.make(
  AsyncResult.success<ReadonlyArray<SettledHtmlCardEntry>>([]),
);

const settledHtmlCardsAtom = Atom.make<SettledHtmlCardsMap>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:settled-html-cards"),
);

function answeredByMessage(message: QueuedThreadMessage): SettledHtmlCardEntry | null {
  if (message.htmlCard === undefined) return null;
  const { attachmentId, cardId, actionId } = message.htmlCard;
  const actionKind = validActionKind(message.htmlCard.actionKind);
  return {
    environmentId: message.environmentId,
    threadId: message.threadId,
    attachmentId,
    ...(cardId ? { cardId } : {}),
    ...(actionId ? { actionId } : {}),
    ...(actionKind ? { actionKind } : {}),
    sentAt: message.createdAt,
  };
}

/**
 * The cards the server has an answer from, and those whose answer still waits in the outbox. An
 * answer that is taken back or refused leaves the outbox, which opens its card again.
 */
const answeredHtmlCardsAtom = Atom.make((get) => {
  let cards = get(settledHtmlCardsAtom);
  for (const message of Object.values(
    get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
  ).flat()) {
    const entry = answeredByMessage(message);
    if (entry !== null) cards = recordSettledHtmlCardInMap(cards, entry);
  }
  return cards;
}).pipe(Atom.withLabel("mobile:answered-html-cards"));

const hydratedEnvironments = new Set<EnvironmentId>();
const hydrationWaiters = new Map<EnvironmentId, Array<() => void>>();

const persistSettledHtmlCards = createCacheSave(connectionAtomRuntime, {
  label: "mobile:settled-html-cards:persist",
  save: (
    database,
    input: {
      readonly environmentId: EnvironmentId;
      readonly entries: ReadonlyArray<SettledHtmlCardEntry>;
    },
  ) =>
    input.entries.length === 0
      ? database.removeCache(
          input.environmentId,
          "settled-html-cards",
          SETTLED_HTML_CARDS_CACHE_KEY,
        )
      : database.saveCache(
          input.environmentId,
          "settled-html-cards",
          SETTLED_HTML_CARDS_CACHE_KEY,
          SETTLED_HTML_CARDS_SCHEMA_VERSION,
          serializeSettledHtmlCards(input.entries),
        ),
});

function persistEnvironmentSettledHtmlCards(environmentId: EnvironmentId): Promise<void> {
  const entries = Object.values(appAtomRegistry.get(settledHtmlCardsAtom)).filter(
    (entry) => entry.environmentId === environmentId,
  );
  return persistSettledHtmlCards({ environmentId, entries });
}

function hydrateEnvironmentEntries(
  environmentId: EnvironmentId,
  persisted: ReadonlyArray<SettledHtmlCardEntry>,
): void {
  const filtered = persisted.filter((entry) => entry.environmentId === environmentId);
  const current = appAtomRegistry.get(settledHtmlCardsAtom);
  const merged = hydrateSettledHtmlCardsInMap(current, filtered);
  if (merged !== current) {
    appAtomRegistry.set(settledHtmlCardsAtom, merged);
  }
  hydratedEnvironments.add(environmentId);
  const waiters = hydrationWaiters.get(environmentId) ?? [];
  hydrationWaiters.delete(environmentId);
  for (const resolve of waiters) resolve();
}

const persistedSettledHtmlCardsLoadAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom(
      Effect.gen(function* () {
        const database = yield* MobileDatabase.MobileDatabase;
        const raw = yield* database.loadCache(
          environmentId,
          "settled-html-cards",
          SETTLED_HTML_CARDS_CACHE_KEY,
        );
        const entries = parseSettledHtmlCards(Option.getOrNull(raw));
        void Promise.resolve().then(() => hydrateEnvironmentEntries(environmentId, entries));
        return entries;
      }).pipe(
        Effect.catch(() => {
          void Promise.resolve().then(() => hydrateEnvironmentEntries(environmentId, []));
          return Effect.succeed<ReadonlyArray<SettledHtmlCardEntry>>([]);
        }),
      ),
    )
    .pipe(Atom.keepAlive, Atom.withLabel(`mobile:settled-html-cards-load:${environmentId}`)),
);

function ensureHydrationStarted(environmentId: EnvironmentId): void {
  if (!hydratedEnvironments.has(environmentId)) {
    appAtomRegistry.get(persistedSettledHtmlCardsLoadAtom(environmentId));
  }
}

function awaitHydration(environmentId: EnvironmentId): Promise<void> {
  ensureHydrationStarted(environmentId);
  if (hydratedEnvironments.has(environmentId)) return Promise.resolve();
  return new Promise((resolve) => {
    const waiters = hydrationWaiters.get(environmentId) ?? [];
    hydrationWaiters.set(environmentId, [...waiters, resolve]);
  });
}

/**
 * Marks the card a delivered message answers. Call it before the message leaves the outbox, and
 * wait for the save, or the card opens again: now, or after an app that closes in between.
 */
export async function recordDeliveredHtmlCard(message: QueuedThreadMessage): Promise<void> {
  const entry = answeredByMessage(message);
  if (entry === null) return;
  const current = appAtomRegistry.get(settledHtmlCardsAtom);
  const next = recordSettledHtmlCardInMap(current, entry);
  if (next !== current) {
    appAtomRegistry.set(settledHtmlCardsAtom, next);
    // The save replaces the whole list, so it needs the cards already on disk.
    await awaitHydration(entry.environmentId);
    await persistEnvironmentSettledHtmlCards(entry.environmentId);
  }
}

export function getAnsweredHtmlCard(
  thread: ScopedThreadRef,
  lookup: {
    readonly attachmentId?: string | undefined;
    readonly cardId?: string | undefined;
  },
): (SettledHtmlCardEntry & { readonly pending: boolean }) | null {
  ensureHydrationStarted(thread.environmentId);
  const answer = findSettledHtmlCard(appAtomRegistry.get(answeredHtmlCardsAtom), {
    environmentId: thread.environmentId,
    threadId: thread.threadId,
    attachmentId: lookup.attachmentId,
    cardId: lookup.cardId,
  });
  if (!answer) return null;
  const delivered = findSettledHtmlCard(appAtomRegistry.get(settledHtmlCardsAtom), {
    ...thread,
    ...lookup,
  });
  return { ...answer, pending: delivered !== answer };
}

export function useSettledHtmlCard(
  thread: ScopedThreadRef | undefined,
  attachmentId: string | undefined,
): SettledHtmlCardEntry | null {
  useAtomMount(
    thread === undefined
      ? NO_PERSISTED_LOAD_ATOM
      : persistedSettledHtmlCardsLoadAtom(thread.environmentId),
  );
  const entries = useAtomValue(settledHtmlCardsAtom);
  if (thread === undefined || !attachmentId) return null;
  return findSettledHtmlCard(entries, {
    environmentId: thread.environmentId,
    threadId: thread.threadId,
    attachmentId,
  });
}

const NO_CARDS: SettledHtmlCardsMap = {};

export function useSettledHtmlCards(enabled: boolean) {
  return useAtomValue(settledHtmlCardsAtom, (entries) => (enabled ? entries : NO_CARDS));
}
