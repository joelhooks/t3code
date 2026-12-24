import {
  findSettledHtmlCard,
  hydrateSettledHtmlCardsInMap,
  parseSettledHtmlCards,
  recordSettledHtmlCardInMap,
  serializeSettledHtmlCards,
  type SettledHtmlCardEntry,
  type SettledHtmlCardsMap,
} from "@t3tools/client-runtime/cartridges";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { create } from "zustand";

const SETTLED_HTML_CARDS_STORAGE_KEY = "t3code:settled-html-cards:v1";

function readPersistedSettledHtmlCards(): ReadonlyArray<SettledHtmlCardEntry> {
  if (typeof window === "undefined") return [];
  try {
    return parseSettledHtmlCards(window.localStorage.getItem(SETTLED_HTML_CARDS_STORAGE_KEY));
  } catch {
    return [];
  }
}

function writePersistedSettledHtmlCards(entries: SettledHtmlCardsMap): void {
  if (typeof window === "undefined") return;
  try {
    const values = Object.values(entries);
    if (values.length === 0) {
      window.localStorage.removeItem(SETTLED_HTML_CARDS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(
        SETTLED_HTML_CARDS_STORAGE_KEY,
        serializeSettledHtmlCards(values),
      );
    }
  } catch {
    // Ignore storage quota or restricted-mode errors.
  }
}

interface SettledHtmlCardsStoreState {
  readonly entries: SettledHtmlCardsMap;
}

const useSettledHtmlCardsStore = create<SettledHtmlCardsStoreState>()(() => ({
  entries: hydrateSettledHtmlCardsInMap({}, readPersistedSettledHtmlCards()),
}));

export function recordSettledHtmlCard(entry: SettledHtmlCardEntry): void {
  const current = useSettledHtmlCardsStore.getState().entries;
  const next = recordSettledHtmlCardInMap(current, entry);
  if (next === current) return;
  useSettledHtmlCardsStore.setState({ entries: next });
  writePersistedSettledHtmlCards(next);
}

export function getSettledHtmlCard(
  thread: ScopedThreadRef,
  lookup: {
    readonly attachmentId?: string | undefined;
    readonly cardId?: string | undefined;
  },
): SettledHtmlCardEntry | null {
  return findSettledHtmlCard(useSettledHtmlCardsStore.getState().entries, {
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
  return useSettledHtmlCardsStore((state) => {
    if (thread === undefined || !attachmentId) return null;
    return findSettledHtmlCard(state.entries, {
      environmentId: thread.environmentId,
      threadId: thread.threadId,
      attachmentId,
    });
  });
}
