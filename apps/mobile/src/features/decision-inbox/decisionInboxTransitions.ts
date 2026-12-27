import {
  decisionDraftStoreKey,
  resolveDecisionQueueSelection,
  type DecisionInboxQueue,
  type DecisionQueueSelection,
} from "@t3tools/client-runtime/cartridges";

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

export type DecisionTransitionKind = "advance" | "restore" | "select";
export type DecisionDismissStyle = "slide" | "complete";

export interface DecisionTransitionState {
  readonly kind: DecisionTransitionKind;
  readonly fromKey: string | null;
  readonly toKey: string | null;
  /**
   * Keeps an accepted item rendered in place during its brief post-answer beat even when
   * live WebSocket updates remove it from the queue before advancing.
   */
  readonly pinnedSelection: DecisionQueueSelection | null;
  readonly pinnedEnvironmentId?: EnvironmentId;
  /**
   * When an advance drains the active section, folded mode dismisses with an upward/fade
   * completion exit instead of a Back-button slide.
   */
  readonly dismissStyle: DecisionDismissStyle;
}

export const INITIAL_DECISION_TRANSITION: DecisionTransitionState = {
  kind: "select",
  fromKey: null,
  toKey: null,
  pinnedSelection: null,
  dismissStyle: "slide",
};

export function preparePendingTransition(
  current: DecisionTransitionState,
  kind: DecisionTransitionKind,
): DecisionTransitionState {
  if (current.kind === kind) return current;
  return { ...current, kind };
}

export function pinAcceptedTransition(
  environmentId: EnvironmentId,
  selection: DecisionQueueSelection,
): DecisionTransitionState {
  return {
    kind: "advance",
    fromKey: selection.key,
    toKey: selection.key,
    pinnedSelection: selection,
    pinnedEnvironmentId: environmentId,
    dismissStyle: "slide",
  };
}

export function clearPinnedSelectionIfMatches(
  current: DecisionTransitionState,
  itemKey: string,
): DecisionTransitionState {
  if (current.pinnedSelection?.key !== itemKey) return current;
  return { ...current, pinnedSelection: null };
}

export function applyDecisionNavigationTransition(input: {
  readonly kind: DecisionTransitionKind;
  readonly fromKey: string | null;
  readonly toKey: string | null;
}): DecisionTransitionState {
  return {
    kind: input.kind,
    fromKey: input.fromKey === input.toKey ? null : input.fromKey,
    toKey: input.toKey,
    pinnedSelection: null,
    dismissStyle: input.kind === "advance" && input.toKey === null ? "complete" : "slide",
  };
}

/**
 * Resolves the active card selection, holding an accepted item in place during its brief
 * confirmation beat so live WebSocket removal never collapses the folded overlay mid-handoff.
 */
export function resolveActiveDecisionSelection(input: {
  readonly environmentId: EnvironmentId;
  readonly queue: Pick<DecisionInboxQueue, "urgent" | "waiting">;
  readonly openItemKey: string | null;
  readonly split: boolean;
  readonly submissions: Readonly<Record<string, { readonly tag: string }>>;
  readonly pinnedSelection: DecisionQueueSelection | null;
}): DecisionQueueSelection | null {
  const { queue, openItemKey, split, submissions, pinnedSelection } = input;
  if (
    pinnedSelection !== null &&
    submissions[decisionDraftStoreKey(input.environmentId, pinnedSelection.item)]?.tag ===
      "accepted" &&
    (openItemKey === pinnedSelection.key || (split && openItemKey === null))
  ) {
    return pinnedSelection;
  }
  return resolveDecisionQueueSelection(queue, openItemKey, {
    fallbackToFirstUrgent: split,
  });
}

export function resolveFoldedDetailDismissStyle(input: {
  readonly transition: DecisionTransitionState;
  readonly retainedSelection: DecisionQueueSelection | null;
}): DecisionDismissStyle {
  if (input.transition.dismissStyle === "complete") return "complete";
  if (
    input.transition.kind === "advance" &&
    input.retainedSelection !== null &&
    input.transition.fromKey === input.retainedSelection.key
  ) {
    return "complete";
  }
  return "slide";
}

export function shouldAnimateDecisionCardEnter(input: {
  readonly reduceMotion: boolean;
  readonly split: boolean;
  readonly transition: DecisionTransitionState;
}): boolean {
  if (input.reduceMotion) return false;
  if (input.transition.fromKey !== null) return true;
  return input.split && input.transition.kind === "restore";
}
