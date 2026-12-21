import type { EnvironmentId, HomeSummaryResponse } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  createHomeSummaryEnvironmentCommand,
  homeChildrenAtom,
  homeParentAtom,
  homeThreadIds,
  matchesAnchoredThread,
  resolveEffectiveHomeThreadId,
  type HomeThreadVisualConfig,
} from "@t3tools/client-runtime/cartridges";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useEffect, useMemo, useState } from "react";

import { resolveCloudPublicConfig } from "../../cloud/publicConfig.ts";
import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells } from "../../state/threads.ts";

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
  const id = resolveEffectiveHomeThreadId(preference, visualConfig.threadId);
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
  const [state, setState] = useState<{
    readonly environmentId: EnvironmentId | null;
    readonly summary: HomeSummaryResponse | null;
  }>({ environmentId: null, summary: null });

  useEffect(() => {
    if (environmentId === null) return;
    let cancelled = false;
    const controller = new AbortController();

    const refresh = () => {
      void runAtomCommand(
        appAtomRegistry,
        homeSummaryCommand,
        { environmentId, input: undefined },
        { reportFailure: false, reportDefect: false, signal: controller.signal },
      )
        .then((result) => {
          if (cancelled || result._tag !== "Success") return;
          setState({ environmentId, summary: result.value });
        })
        .catch(() => {
          // Silently fall back to live client status on older servers or transient errors.
        });
    };

    refresh();
    const stopAppState = onAppStateChange((nextState) => {
      if (nextState === "active") refresh();
    });
    const timer = setInterval(refresh, HOME_SUMMARY_REFRESH_MS);
    return () => {
      cancelled = true;
      controller.abort();
      stopAppState();
      clearInterval(timer);
    };
  }, [environmentId]);

  return environmentId !== null && state.environmentId === environmentId ? state.summary : null;
}
