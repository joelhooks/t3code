import { groupDecisionInboxItems } from "@t3tools/client-runtime/cartridges";
import type {
  DecisionInboxItem,
  DecisionInboxListResponse,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { create } from "zustand";

import { useRightPanelStore } from "~/rightPanelStore";
import {
  decisionInboxAvailability,
  decisionKey,
  type DecisionDraft,
  type DecisionInboxFailure,
  type DecisionInboxSnapshot,
} from "./decisionInbox.logic";

interface DecisionInboxStoreState {
  readonly byEnvironment: Readonly<Record<string, DecisionInboxSnapshot>>;
  readonly drafts: Readonly<Record<string, DecisionDraft>>;
}

/** Never persisted: guard specifics can name money and signatures. */
export const useDecisionInboxStore = create<DecisionInboxStoreState>()(() => ({
  byEnvironment: {},
  drafts: {},
}));

export const decisionDraftKey = (environmentId: EnvironmentId, item: DecisionInboxItem) =>
  `${environmentId}:${decisionKey(item)}`;

export function saveDecisionDraft(key: string, draft: DecisionDraft | null): void {
  useDecisionInboxStore.setState((state) => {
    const { [key]: _previous, ...drafts } = state.drafts;
    return { drafts: draft === null ? drafts : { ...drafts, [key]: draft } };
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
