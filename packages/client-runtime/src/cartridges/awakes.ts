import type {
  AwakesCancelRequest,
  AwakesCompleteRequest,
  AwakesWatchRecord,
  ThreadId,
} from "@t3tools/contracts";
import type { HttpClient } from "effect/http";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { executeConnectedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";
import { createEnvironmentCommand } from "../state/runtime.ts";

const AWAKES_REQUEST_TIMEOUT_MS = 6_000;

export interface AwakesListInput {
  readonly threadId?: ThreadId | undefined;
  readonly includeCompleted?: boolean | undefined;
}

export function createAwakesEnvironmentCommands<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  return {
    list: createEnvironmentCommand(runtime, {
      label: "environment-data:awakes:list",
      execute: ({ threadId, includeCompleted }: AwakesListInput) => {
        const query = {
          ...(threadId === undefined ? {} : { threadId }),
          ...(includeCompleted === true ? { includeCompleted: "true" as const } : {}),
        };
        return executeConnectedEnvironmentHttpRequest({
          group: "awakes",
          method: "GET",
          url: (urls) => urls.list({ query }),
          timeoutMs: AWAKES_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) => client.list({ headers, query }),
        });
      },
    }),
    cancel: createEnvironmentCommand(runtime, {
      label: "environment-data:awakes:cancel",
      execute: (payload: AwakesCancelRequest) =>
        executeConnectedEnvironmentHttpRequest({
          group: "awakes",
          method: "POST",
          url: (urls) => urls.cancel(),
          timeoutMs: AWAKES_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) => client.cancel({ headers, payload }),
        }),
    }),
    complete: createEnvironmentCommand(runtime, {
      label: "environment-data:awakes:complete",
      execute: (payload: AwakesCompleteRequest) =>
        executeConnectedEnvironmentHttpRequest({
          group: "awakes",
          method: "POST",
          url: (urls) => urls.complete(),
          timeoutMs: AWAKES_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) => client.complete({ headers, payload }),
        }),
    }),
  };
}

export function filterActiveAwakes(
  watches: ReadonlyArray<AwakesWatchRecord>,
): ReadonlyArray<AwakesWatchRecord> {
  return watches.filter((watch) => watch.status === "active");
}

export function awakesForThread(
  watches: ReadonlyArray<AwakesWatchRecord>,
  threadId: string,
): ReadonlyArray<AwakesWatchRecord> {
  return watches.filter((watch) => watch.threadId === threadId);
}

/** Time left as "45s", "12m", "3h 5m" or "2d 4h"; "0s" once due, null without a valid time. */
export function formatAwakeCountdown(
  targetIso: string | null | undefined,
  nowMs: number,
): string | null {
  const targetMs = targetIso ? Date.parse(targetIso) : Number.NaN;
  if (!Number.isFinite(targetMs)) return null;
  const seconds = Math.max(0, Math.ceil((targetMs - nowMs) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const pair = (major: number, majorUnit: string, minor: number, minorUnit: string) =>
    minor === 0 ? `${major}${majorUnit}` : `${major}${majorUnit} ${minor}${minorUnit}`;
  const hours = Math.floor(minutes / 60);
  return hours < 24
    ? pair(hours, "h", minutes % 60, "m")
    : pair(Math.floor(hours / 24), "d", hours % 24, "h");
}
