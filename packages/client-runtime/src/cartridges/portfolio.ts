import {
  PortfolioSnapshotResponse,
  type PortfolioQuotaProvider,
  type PortfolioWorkstream,
  type PortfolioWorkstreamStatus,
} from "@t3tools/contracts/portfolio";
import type * as HttpClient from "effect/http/HttpClient";
import type * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { executeConnectedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";
import { createEnvironmentCommand } from "../state/runtime.ts";

// Outlasts the server's 10 s command limit plus its process cleanup and file fallback.
const PORTFOLIO_REQUEST_TIMEOUT_MS = 15_000;
const PORTFOLIO_CACHE_MAX_AGE_MS = 30 * 60_000;
const TIGHT_PACE_MULTIPLIER = 0.9;

const CachedPortfolioSchema = Schema.Struct({
  cachedAt: Schema.Number,
  snapshot: PortfolioSnapshotResponse,
});
const decodeCachedPortfolio = Schema.decodeUnknownSync(
  Schema.fromJsonString(CachedPortfolioSchema),
);
const encodeCachedPortfolio = Schema.encodeSync(Schema.fromJsonString(CachedPortfolioSchema));

export function parseCachedPortfolio(
  raw: string | null | undefined,
  nowMs: number,
): PortfolioSnapshotResponse | null {
  if (!raw) return null;
  try {
    const { cachedAt, snapshot } = decodeCachedPortfolio(raw);
    const ageMs = nowMs - cachedAt;
    if (!(ageMs >= 0 && ageMs <= PORTFOLIO_CACHE_MAX_AGE_MS)) return null;
    return snapshot.stale ? null : snapshot;
  } catch {
    return null;
  }
}

export function serializeCachedPortfolio(
  snapshot: PortfolioSnapshotResponse,
  nowMs: number,
): string | null {
  if (snapshot.stale || (snapshot.workstreams.length === 0 && snapshot.providers.length === 0)) {
    return null;
  }
  return encodeCachedPortfolio({ cachedAt: nowMs, snapshot });
}

const WORKSTREAM_STATUS_RANK: Record<PortfolioWorkstreamStatus, number> = {
  active: 0,
  blocked: 1,
  paused: 2,
  done: 3,
};

/** Status, then running before idle, then priority (1 first, unset last). */
export function sortPortfolioWorkstreams(
  workstreams: ReadonlyArray<PortfolioWorkstream>,
): ReadonlyArray<PortfolioWorkstream> {
  return [...workstreams].sort((left, right) => {
    const statusDiff = WORKSTREAM_STATUS_RANK[left.status] - WORKSTREAM_STATUS_RANK[right.status];
    if (statusDiff !== 0) return statusDiff;
    const runningDiff = Number(right.runningCount > 0) - Number(left.runningCount > 0);
    if (runningDiff !== 0) return runningDiff;
    const leftPriority = left.priority ?? Number.MAX_VALUE;
    const rightPriority = right.priority ?? Number.MAX_VALUE;
    return leftPriority - rightPriority;
  });
}

export type QuotaPace = "safe" | "tight" | "burning";

/** A low balance alone is not a warning: 10% left with no burn still clears the reset. */
export function classifyQuotaPace(
  provider: Pick<PortfolioQuotaProvider, "percentLeft" | "clearsReset" | "paceMultiplier">,
): QuotaPace {
  if (provider.percentLeft <= 0 || !provider.clearsReset) return "burning";
  return (provider.paceMultiplier ?? 0) >= TIGHT_PACE_MULTIPLIER ? "tight" : "safe";
}

/** @public */
export function createPortfolioEnvironmentCommand<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  return createEnvironmentCommand(runtime, {
    label: "environment-data:server:portfolio",
    execute: () =>
      executeConnectedEnvironmentHttpRequest({
        group: "portfolio",
        method: "GET",
        url: (urls) => urls.get(),
        timeoutMs: PORTFOLIO_REQUEST_TIMEOUT_MS,
        request: ({ client, headers }) => client.get({ headers }),
      }),
  });
}
