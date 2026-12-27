import {
  classifyDecisionInboxFailure,
  createDecisionInboxEnvironmentCommands,
} from "@t3tools/client-runtime/cartridges";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { useEnvironmentConnected } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { decisionInboxAvailability, dueDecisionCount } from "./decisionInbox.logic";
import {
  applyDecisionInboxFailure,
  applyDecisionInboxResponse,
  retryLiveDecisionInboxStream,
  useDecisionInboxStore,
  useLiveDecisionInboxSync,
} from "./decisionInboxStore";

const DECISION_INBOX_REFRESH_MS = 60_000;

export const decisionInboxCommands = createDecisionInboxEnvironmentCommands(connectionAtomRuntime);

// A read that began before an answer was recorded must not bring the answered item back.
const latestReads = new Map<EnvironmentId, symbol>();

export function useRefreshDecisionInbox(): (environmentId: EnvironmentId) => Promise<void> {
  const list = useAtomCommand(decisionInboxCommands.list, {
    reportFailure: false,
    reportDefect: false,
  });
  return async (environmentId) => {
    retryLiveDecisionInboxStream(environmentId);
    const read = Symbol("decision-inbox-read");
    latestReads.set(environmentId, read);
    const result = await list({ environmentId, input: undefined });
    if (latestReads.get(environmentId) !== read) return;
    if (result._tag === "Success") {
      applyDecisionInboxResponse(environmentId, result.value);
    } else if (!isAtomCommandInterrupted(result)) {
      applyDecisionInboxFailure(
        environmentId,
        classifyDecisionInboxFailure(squashAtomCommandFailure(result)),
      );
    }
  };
}

/**
 * Reads the inbox while the Home thread is shown and keeps its panel tab in step. A shown thread
 * that is no longer Home loses the tab.
 */
export function useHomeDecisionInbox(
  threadRef: ScopedThreadRef | null,
  isHome: boolean,
): { readonly available: boolean; readonly dueCount: number } {
  // A direct link can open the panel in an environment with no configured Home.
  const explicitlyOpened = useRightPanelStore((state) => {
    const panel = selectThreadRightPanelState(state.byThreadKey, threadRef);
    return (
      !panel.decisionInboxOffered &&
      panel.surfaces.some((surface) => surface.kind === "decision-inbox")
    );
  });
  const environmentId =
    (isHome || explicitlyOpened) && threadRef !== null ? threadRef.environmentId : null;
  const isConnected = useEnvironmentConnected(environmentId);
  const liveState = useLiveDecisionInboxSync(environmentId);
  const refresh = useRefreshDecisionInbox();
  const availability = useDecisionInboxStore((state) =>
    environmentId === null
      ? "absent"
      : decisionInboxAvailability(state.byEnvironment[environmentId]),
  );
  const dueCount = useDecisionInboxStore((state) =>
    environmentId === null ? 0 : dueDecisionCount(state.byEnvironment[environmentId]?.response),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- falls back to HTTP polling only when connected to an older server without decisionInbox.subscribe
  useEffect(() => {
    if (environmentId === null || !isConnected || liveState.status !== "unsupported") return;
    const read = () => void refresh(environmentId);
    read();
    window.addEventListener("focus", read);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") read();
    }, DECISION_INBOX_REFRESH_MS);
    return () => {
      window.removeEventListener("focus", read);
      window.clearInterval(timer);
    };
  }, [environmentId, isConnected, liveState.status, refresh]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors server inbox availability into the persisted right panel store, as its other reconcilers do
  useEffect(() => {
    if (
      threadRef === null ||
      availability === "unknown" ||
      (explicitlyOpened && !isHome && availability === "available")
    )
      return;
    useRightPanelStore
      .getState()
      .reconcileDecisionInboxSurface(threadRef, availability === "available");
  }, [availability, explicitlyOpened, isHome, threadRef]);

  return { available: availability === "available", dueCount };
}
