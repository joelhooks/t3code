import type { EnvironmentId, HomeSummaryResponse } from "@t3tools/contracts";
import {
  createHomeSummaryEnvironmentCommand,
  homeThreadIds,
  matchesAnchoredThread,
  parseCachedHomeSummary,
  resolveEffectiveHomeThreadId,
  serializeCachedHomeSummary,
  type HomeThreadVisualConfig,
} from "@t3tools/client-runtime/cartridges";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { useEffect, useState } from "react";

import {
  buildSidebarThreadMenuItems,
  type SidebarThreadMenuState,
} from "../components/threadActionMenu.logic";
import { connectionAtomRuntime } from "../connection/runtime";
import { readLocalStorageValue, useLocalStorage } from "../hooks/useLocalStorage";
import type { MessageResolver } from "../i18n/messages";
import { useEnvironmentConnected } from "../state/environments";
import { useAtomCommand } from "../state/use-atom-command";
import { ratcodeConfig } from "./ratcodeConfig";

// The local-storage helper removes bare null values. A nested null disables a build default.
const preference = Schema.Struct({ homeThreadId: Schema.optional(Schema.NullOr(Schema.String)) });
const key = "t3code:sidebar:home-thread";
const summaryCachePrefix = "t3code:home-summary:";
const HOME_SUMMARY_REFRESH_MS = 60_000;

const homeSummaryCommand = createHomeSummaryEnvironmentCommand(connectionAtomRuntime);

function readStoredHomeSummary(environmentId: EnvironmentId): HomeSummaryResponse | null {
  try {
    return parseCachedHomeSummary(
      window.localStorage.getItem(`${summaryCachePrefix}${environmentId}`),
      Date.now(),
    );
  } catch {
    return null;
  }
}

function writeStoredHomeSummary(environmentId: EnvironmentId, summary: HomeSummaryResponse): void {
  try {
    const cacheKey = `${summaryCachePrefix}${environmentId}`;
    const payload = serializeCachedHomeSummary(summary, Date.now());
    if (payload === null) {
      window.localStorage.removeItem(cacheKey);
    } else {
      window.localStorage.setItem(cacheKey, payload);
    }
  } catch {
    // Ignore storage quota / private-browsing failures.
  }
}

export function readHomeThreadId() {
  const value = readLocalStorageValue(key, {}, preference);
  return resolveEffectiveHomeThreadId(value.homeThreadId, ratcodeConfig().homeThreadId);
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

export function useHomeThread() {
  const [value, setValue] = useLocalStorage(key, {}, preference);
  const config = ratcodeConfig();
  const id = resolveEffectiveHomeThreadId(value.homeThreadId, config.homeThreadId);
  return {
    homeThreadId: id,
    anchoredThreadIds: homeThreadIds(id),
    visualConfig: config.homeThread,
    setHomeThread: (homeThreadId: string | null) => setValue({ homeThreadId }),
  };
}

export function useHomeSummary(environmentId: EnvironmentId | null): HomeSummaryResponse | null {
  const fetchHomeSummary = useAtomCommand(homeSummaryCommand, {
    reportFailure: false,
    reportDefect: false,
  });
  const isConnected = useEnvironmentConnected(environmentId);
  const [state, setState] = useState<{
    readonly environmentId: EnvironmentId | null;
    readonly summary: HomeSummaryResponse | null;
  }>({ environmentId: null, summary: null });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server home-summary endpoint on mount, reconnect, window focus, and a 60s interval for the configured Home environment
  useEffect(() => {
    if (environmentId === null) return;
    let cancelled = false;
    const controller = new AbortController();

    const refresh = () => {
      void fetchHomeSummary({ environmentId, input: undefined }, { signal: controller.signal })
        .then((result) => {
          if (cancelled || result._tag !== "Success") return;
          writeStoredHomeSummary(environmentId, result.value);
          setState({ environmentId, summary: result.value });
        })
        .catch(() => {
          // Silently fall back to cached or live client status on older servers or transient errors.
        });
    };

    if (isConnected) {
      refresh();
    }
    const onFocus = () => refresh();
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(refresh, HOME_SUMMARY_REFRESH_MS);
    return () => {
      cancelled = true;
      controller.abort();
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, [environmentId, fetchHomeSummary, isConnected]);

  if (environmentId === null) return null;
  if (state.environmentId === environmentId) return state.summary;
  return readStoredHomeSummary(environmentId);
}

export function homeThreadMenu(
  state: SidebarThreadMenuState,
  resolve: MessageResolver,
  isHome: boolean,
) {
  return [
    {
      id: "home-thread" as const,
      label: resolve(isHome ? msg("Remove Home thread") : msg("Set as Home thread")),
    },
    ...buildSidebarThreadMenuItems(state, resolve),
  ];
}
