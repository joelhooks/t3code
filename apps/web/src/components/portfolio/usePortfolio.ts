import {
  createPortfolioEnvironmentCommand,
  parseCachedPortfolio,
  serializeCachedPortfolio,
} from "@t3tools/client-runtime/cartridges";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PortfolioSnapshotResponse } from "@t3tools/contracts/portfolio";
import { useEffect, useState } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useEnvironmentConnected } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";

const PORTFOLIO_REFRESH_MS = 60_000;
const cacheKey = (environmentId: EnvironmentId) => `t3code:portfolio:${environmentId}`;

const portfolioCommand = createPortfolioEnvironmentCommand(connectionAtomRuntime);

function readStoredPortfolio(environmentId: EnvironmentId): PortfolioSnapshotResponse | null {
  try {
    return parseCachedPortfolio(window.localStorage.getItem(cacheKey(environmentId)), Date.now());
  } catch {
    return null;
  }
}

function writeStoredPortfolio(
  environmentId: EnvironmentId,
  snapshot: PortfolioSnapshotResponse,
): void {
  try {
    const payload = serializeCachedPortfolio(snapshot, Date.now());
    if (payload === null) window.localStorage.removeItem(cacheKey(environmentId));
    else window.localStorage.setItem(cacheKey(environmentId), payload);
  } catch {
    // Storage may be full or blocked; the next read still fills the page.
  }
}

/** One environment per mount: key the caller by environment. Null until there is something to show. */
export function usePortfolio(environmentId: EnvironmentId): PortfolioSnapshotResponse | null {
  const isConnected = useEnvironmentConnected(environmentId);
  const fetchPortfolio = useAtomCommand(portfolioCommand, {
    reportFailure: false,
    reportDefect: false,
  });
  const [snapshot, setSnapshot] = useState(() => readStoredPortfolio(environmentId));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server's portfolio snapshot on mount, reconnect, window focus and an interval
  useEffect(() => {
    if (!isConnected) return;
    const controller = new AbortController();
    const read = () => {
      void fetchPortfolio({ environmentId, input: undefined }, { signal: controller.signal }).then(
        (result) => {
          // A server without this endpoint fails here, which leaves Usage as it was.
          if (controller.signal.aborted || result._tag !== "Success") return;
          writeStoredPortfolio(environmentId, result.value);
          setSnapshot(result.value);
        },
      );
    };
    read();
    window.addEventListener("focus", read);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") read();
    }, PORTFOLIO_REFRESH_MS);
    return () => {
      controller.abort();
      window.removeEventListener("focus", read);
      window.clearInterval(timer);
    };
  }, [environmentId, fetchPortfolio, isConnected]);

  return snapshot === null || snapshot.workstreams.length + snapshot.providers.length === 0
    ? null
    : snapshot;
}
