import type { EnvironmentId, HomeSummaryResponse } from "@t3tools/contracts";
import {
  createHomeSummaryEnvironmentCommand,
  homeChildrenAtom,
  homeParentAtom,
  homeThreadIds,
  matchesAnchoredThread,
  resolveEffectiveHomeThreadId,
  type HomeThreadVisualConfig,
} from "@t3tools/client-runtime/cartridges";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useMemo, useState } from "react";
import { AppState } from "react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { resolveCloudPublicConfig } from "../cloud/publicConfig";

const HOME_SUMMARY_REFRESH_MS = 60_000;

const homeSummaryCommand = createHomeSummaryEnvironmentCommand(connectionAtomRuntime);

export function mobileHomeThreadId(preference: string | null | undefined) {
  return resolveEffectiveHomeThreadId(preference, resolveCloudPublicConfig().homeThread.threadId);
}

export function resolveHomeDisplayLabel(
  parent: Pick<EnvironmentThreadShell, "id" | "environmentId" | "title">,
  visualConfig: HomeThreadVisualConfig,
): string {
  if (
    visualConfig.label &&
    visualConfig.threadId &&
    matchesAnchoredThread(parent, new Set([visualConfig.threadId]))
  ) {
    return visualConfig.label;
  }
  return parent.title;
}

export function useHomeThread(preference: string | null | undefined) {
  const visualConfig = useMemo(() => resolveCloudPublicConfig().homeThread, []);
  const id = useMemo(
    () => resolveEffectiveHomeThreadId(preference, visualConfig.threadId),
    [preference, visualConfig.threadId],
  );
  const homeParent = useAtomValue(
    useMemo(() => homeParentAtom(id, environmentThreadShells.quietThreadShellsAtom), [id]),
  );
  const shells = useAtomValue(
    useMemo(() => homeChildrenAtom(id, environmentThreadShells.quietThreadShellsAtom), [id]),
  );
  return useMemo(
    () => ({
      homeThreadId: id,
      anchoredThreadIds: homeThreadIds(id),
      homeParent,
      homeThreadShells: shells,
      visualConfig,
    }),
    [id, homeParent, shells, visualConfig],
  );
}

export function useHomeSummary(environmentId: EnvironmentId | null): HomeSummaryResponse | null {
  const fetchHomeSummary = useAtomCommand(homeSummaryCommand, {
    reportFailure: false,
    reportDefect: false,
  });
  const [state, setState] = useState<{
    readonly environmentId: EnvironmentId | null;
    readonly summary: HomeSummaryResponse | null;
  }>({ environmentId: null, summary: null });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server home-summary endpoint on mount, foreground resume, and a 60s interval for the configured Home environment
  useEffect(() => {
    if (environmentId === null) return;
    let cancelled = false;
    const controller = new AbortController();

    const refresh = () => {
      void fetchHomeSummary({ environmentId, input: undefined }, { signal: controller.signal })
        .then((result) => {
          if (cancelled || result._tag !== "Success") return;
          setState({ environmentId, summary: result.value });
        })
        .catch(() => {
          // Silently fall back to live client status on older servers or transient errors.
        });
    };

    refresh();
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") refresh();
    });
    const timer = setInterval(refresh, HOME_SUMMARY_REFRESH_MS);
    return () => {
      cancelled = true;
      controller.abort();
      subscription.remove();
      clearInterval(timer);
    };
  }, [environmentId, fetchHomeSummary]);

  return environmentId !== null && state.environmentId === environmentId ? state.summary : null;
}
