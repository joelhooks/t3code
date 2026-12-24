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
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { connectionAtomRuntime } from "../../connection/runtime";
import * as MobileDatabase from "../../persistence/mobile-database";
import { appAtomRegistry } from "../../state/atom-registry";

const SETTLED_HTML_CARDS_CACHE_KEY = "settled-v1";
const SETTLED_HTML_CARDS_SCHEMA_VERSION = 1;

const NO_PERSISTED_LOAD_ATOM = Atom.make(
  AsyncResult.success<ReadonlyArray<SettledHtmlCardEntry>>([]),
);

const settledHtmlCardsAtom = Atom.make<SettledHtmlCardsMap>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:settled-html-cards"),
);

const hydratedEnvironments = new Set<EnvironmentId>();
const dirtyBeforeHydration = new Set<EnvironmentId>();

const persistSettledHtmlCardsAtom = connectionAtomRuntime
  .fn(
    (input: {
      readonly environmentId: EnvironmentId;
      readonly entries: ReadonlyArray<SettledHtmlCardEntry>;
    }) =>
      Effect.gen(function* () {
        const database = yield* MobileDatabase.MobileDatabase;
        if (input.entries.length === 0) {
          yield* database.removeCache(
            input.environmentId,
            "settled-html-cards",
            SETTLED_HTML_CARDS_CACHE_KEY,
          );
          return;
        }
        yield* database.saveCache(
          input.environmentId,
          "settled-html-cards",
          SETTLED_HTML_CARDS_CACHE_KEY,
          SETTLED_HTML_CARDS_SCHEMA_VERSION,
          serializeSettledHtmlCards(input.entries),
        );
      }).pipe(Effect.ignore),
  )
  .pipe(Atom.withLabel("mobile:settled-html-cards:persist"));

function persistEnvironmentSettledHtmlCards(environmentId: EnvironmentId): void {
  const entries = Object.values(appAtomRegistry.get(settledHtmlCardsAtom)).filter(
    (entry) => entry.environmentId === environmentId,
  );
  appAtomRegistry.set(persistSettledHtmlCardsAtom, { environmentId, entries });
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
  if (dirtyBeforeHydration.delete(environmentId)) {
    persistEnvironmentSettledHtmlCards(environmentId);
  }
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

export function recordSettledHtmlCard(entry: SettledHtmlCardEntry): void {
  ensureHydrationStarted(entry.environmentId);
  if (!hydratedEnvironments.has(entry.environmentId)) {
    dirtyBeforeHydration.add(entry.environmentId);
  }
  const current = appAtomRegistry.get(settledHtmlCardsAtom);
  const next = recordSettledHtmlCardInMap(current, entry);
  if (next !== current) {
    appAtomRegistry.set(settledHtmlCardsAtom, next);
    persistEnvironmentSettledHtmlCards(entry.environmentId);
  }
}

export function getSettledHtmlCard(
  thread: ScopedThreadRef,
  lookup: {
    readonly attachmentId?: string | undefined;
    readonly cardId?: string | undefined;
  },
): SettledHtmlCardEntry | null {
  ensureHydrationStarted(thread.environmentId);
  return findSettledHtmlCard(appAtomRegistry.get(settledHtmlCardsAtom), {
    environmentId: thread.environmentId,
    threadId: thread.threadId,
    attachmentId: lookup.attachmentId,
    cardId: lookup.cardId,
  });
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
