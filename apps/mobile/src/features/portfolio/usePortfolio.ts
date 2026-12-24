import { useAtomValue } from "@effect/atom-react";
import { createPortfolioEnvironmentCommand } from "@t3tools/client-runtime/cartridges";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PortfolioSnapshotResponse } from "@t3tools/contracts/portfolio";
import { useEffect, useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useAppForeground } from "../../lib/appState";
import { environmentPresentations } from "../../state/presentation";
import { useAtomCommand } from "../../state/use-atom-command";
import { hasPortfolio } from "./portfolioPresentation";

// The server may run an uncached command for every read.
const PORTFOLIO_REFRESH_MS = 60_000;

const portfolioCommand = createPortfolioEnvironmentCommand(connectionAtomRuntime);

interface PortfolioRead {
  readonly snapshot: PortfolioSnapshotResponse;
  readonly readAt: number;
}

// Outlives the screen, so reopening Usage shows the last numbers and does not read again early.
const portfolioReads = new Map<EnvironmentId, PortfolioRead>();

export interface PortfolioView {
  readonly snapshot: PortfolioSnapshotResponse;
  /** False once the numbers are old, or the environment stopped answering. */
  readonly live: boolean;
}

/** Null until the environment reports a portfolio, which most never do. */
export function usePortfolio(environmentId: EnvironmentId, enabled: boolean): PortfolioView | null {
  const fetchPortfolio = useAtomCommand(portfolioCommand, {
    reportFailure: false,
    reportDefect: false,
  });
  const connectionPhase = useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId));
  const foreground = useAppForeground();
  const connected = connectionPhase === "connected";
  const polling = enabled && foreground && connected;
  const [latest, setLatest] = useState<{
    readonly environmentId: EnvironmentId;
    readonly snapshot: PortfolioSnapshotResponse | null;
    readonly failed: boolean;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server portfolio endpoint while Usage is shown, restarting on mount, reconnect and foreground resume
  useEffect(() => {
    if (!polling) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = async () => {
      const result = await fetchPortfolio(
        { environmentId, input: undefined },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      const failed = result._tag !== "Success";
      if (!failed) {
        portfolioReads.set(environmentId, { snapshot: result.value, readAt: Date.now() });
      }
      setLatest({
        environmentId,
        snapshot: portfolioReads.get(environmentId)?.snapshot ?? null,
        failed,
      });
      timer = setTimeout(() => void poll(), PORTFOLIO_REFRESH_MS);
    };

    const readAt = portfolioReads.get(environmentId)?.readAt;
    const wait = readAt === undefined ? 0 : readAt + PORTFOLIO_REFRESH_MS - Date.now();
    timer = setTimeout(() => void poll(), Math.min(Math.max(wait, 0), PORTFOLIO_REFRESH_MS));
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [environmentId, fetchPortfolio, polling]);

  const current = latest?.environmentId === environmentId ? latest : null;
  const snapshot = current?.snapshot ?? portfolioReads.get(environmentId)?.snapshot ?? null;
  if (!hasPortfolio(snapshot)) return null;
  return { snapshot, live: connected && !snapshot.stale && current?.failed !== true };
}
