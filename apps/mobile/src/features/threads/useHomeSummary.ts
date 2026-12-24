import { createHomeSummaryEnvironmentCommand } from "@t3tools/client-runtime/cartridges";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HomeSummaryResponse } from "@t3tools/contracts/forkHttpApi";
import * as Atom from "effect/reactivity/Atom";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { useEffect, useState } from "react";
import { AppState } from "react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import {
  cachedHomeSummaryValueAtom,
  persistHomeSummaryCacheAtom,
  readMemoryHomeSummary,
} from "../../state/home-summary-cache";
import { isAppActive } from "../../lib/appState";
import { environmentPresentations } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";

const HOME_SUMMARY_REFRESH_MS = 60_000;
const NO_CONNECTION_PHASE_ATOM = Atom.make<string | undefined>(undefined);
const NO_CACHED_HOME_SUMMARY_ATOM = Atom.make<HomeSummaryResponse | null>(null);

const homeSummaryCommand = createHomeSummaryEnvironmentCommand(connectionAtomRuntime);

export function useHomeSummary(environmentId: EnvironmentId | null): HomeSummaryResponse | null {
  const fetchHomeSummary = useAtomCommand(homeSummaryCommand, {
    reportFailure: false,
    reportDefect: false,
  });
  const persistHomeSummary = useAtomSet(persistHomeSummaryCacheAtom);
  const connectionPhase = useAtomValue(
    environmentId === null
      ? NO_CONNECTION_PHASE_ATOM
      : environmentPresentations.connectionPhaseAtom(environmentId),
  );
  const persistedSummary = useAtomValue(
    environmentId === null
      ? NO_CACHED_HOME_SUMMARY_ATOM
      : cachedHomeSummaryValueAtom(environmentId),
  );
  const [state, setState] = useState<{
    readonly environmentId: EnvironmentId | null;
    readonly summary: HomeSummaryResponse | null;
  }>({ environmentId: null, summary: null });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server home-summary endpoint on mount, reconnect, foreground resume, and a 60s interval for the configured Home environment
  useEffect(() => {
    if (environmentId === null) return;
    let cancelled = false;
    const controller = new AbortController();

    const refresh = () => {
      void fetchHomeSummary({ environmentId, input: undefined }, { signal: controller.signal })
        .then((result) => {
          if (cancelled || result._tag !== "Success") return;
          persistHomeSummary({ environmentId, summary: result.value });
          setState({ environmentId, summary: result.value });
        })
        .catch(() => {
          // Silently fall back to cached or live client status on older servers or transient errors.
        });
    };

    if (connectionPhase === "connected" || connectionPhase === undefined) {
      refresh();
    }
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") refresh();
    });
    const timer = setInterval(() => {
      if (isAppActive()) refresh();
    }, HOME_SUMMARY_REFRESH_MS);
    return () => {
      cancelled = true;
      controller.abort();
      subscription.remove();
      clearInterval(timer);
    };
  }, [connectionPhase, environmentId, fetchHomeSummary, persistHomeSummary]);

  if (environmentId === null) return null;
  if (state.environmentId === environmentId) return state.summary;
  return readMemoryHomeSummary(environmentId) ?? persistedSummary;
}
