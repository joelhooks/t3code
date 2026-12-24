import type {
  AwakesCancelRequest,
  AwakesCompleteRequest,
  AwakesListResponse,
  AwakesRunRequest,
  AwakesWatchRecord,
} from "@t3tools/contracts/awakes";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as HttpClient from "effect/http/HttpClient";
import type * as Atom from "effect/reactivity/Atom";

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
    run: createEnvironmentCommand(runtime, {
      label: "environment-data:awakes:run",
      execute: (payload: AwakesRunRequest) =>
        executeConnectedEnvironmentHttpRequest({
          group: "awakes",
          method: "POST",
          url: (urls) => urls.run(),
          timeoutMs: AWAKES_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) => client.run({ headers, payload }),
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

/** Whether a wake is held back, which outlives the watch that raised it. */
export const hasWaitingWake = (watch: AwakesWatchRecord): boolean => watch.waitingWake != null;

const WATCHED_READ_MS = 15_000;
const UNWATCHED_READ_MS = 2 * 60_000;
// A watch that just ended can still have its wake held back, with no run to announce it.
const AWAKE_SETTLES_MS = 10 * 60_000;

/**
 * How old a thread's watches may get before they are read again. The server pushes nothing, but
 * only the thread's own agent arms a watch, so none can appear while the thread is idle.
 */
export function threadAwakesMaxAgeMs(input: {
  /** Null until a read succeeded. */
  readonly response: AwakesListResponse | null;
  readonly threadBusy: boolean;
}): number {
  const { response, threadBusy } = input;
  if (response === null || threadBusy) return WATCHED_READ_MS;
  const observedMs = Date.parse(response.observedAt);
  const mayChange = response.watches.some(
    (watch) =>
      watch.status === "active" ||
      hasWaitingWake(watch) ||
      !(observedMs - Date.parse(watch.updatedAt) > AWAKE_SETTLES_MS),
  );
  return mayChange ? WATCHED_READ_MS : UNWATCHED_READ_MS;
}

export interface GroupedAwakes {
  /** Watches with a wake to run or drop, longest waiting first. One still active is also below. */
  readonly waiting: ReadonlyArray<AwakesWatchRecord>;
  readonly active: ReadonlyArray<AwakesWatchRecord>;
  readonly ended: ReadonlyArray<AwakesWatchRecord>;
}

export function groupAwakes(watches: ReadonlyArray<AwakesWatchRecord>): GroupedAwakes {
  return {
    waiting: watches
      .filter(hasWaitingWake)
      .sort((left, right) => Date.parse(left.updatedAt) - Date.parse(right.updatedAt)),
    active: orderActiveAwakes(watches),
    ended: watches.filter((watch) => watch.status !== "active" && !hasWaitingWake(watch)),
  };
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
  return Number.isFinite(targetMs) ? formatAwakeDuration(targetMs - nowMs) : null;
}

function formatAwakeDuration(durationMs: number): string {
  const seconds = Math.max(0, Math.ceil(durationMs / 1_000));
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

/** Time since as "45s" or "12m"; null without a valid time. */
export function formatAwakeElapsed(
  sinceIso: string | null | undefined,
  nowMs: number,
): string | null {
  const sinceMs = sinceIso ? Date.parse(sinceIso) : Number.NaN;
  return Number.isFinite(sinceMs) ? formatAwakeDuration(nowMs - sinceMs) : null;
}

export interface AwakeDeadline {
  readonly kind: "expires" | "next";
  readonly at: string;
  readonly startedAtMs: number;
}

/** What a watch counts down to: a repeat to its next tick, the others to their expiry. */
export function awakeDeadline(watch: AwakesWatchRecord): AwakeDeadline | null {
  const next =
    watch.nextDueAt && Number.isFinite(Date.parse(watch.nextDueAt))
      ? {
          kind: "next" as const,
          at: watch.nextDueAt,
          startedAtMs: Date.parse(watch.nextDueAt) - watch.intervalMs,
        }
      : null;
  const expires =
    watch.expiresAt && Number.isFinite(Date.parse(watch.expiresAt))
      ? {
          kind: "expires" as const,
          at: watch.expiresAt,
          startedAtMs: Date.parse(watch.createdAt),
        }
      : null;
  return watch.kind === "repeat" ? (next ?? expires) : (expires ?? next);
}

export function awakeProgress(deadline: AwakeDeadline, nowMs: number): number {
  const span = Date.parse(deadline.at) - deadline.startedAtMs;
  return span > 0 ? Math.min(1, Math.max(0, (nowMs - deadline.startedAtMs) / span)) : 0;
}

/**
 * A clock reading that changes only when `formatAwakeCountdown` would, so a watch hours away does
 * not re-render every second.
 */
export function awakeCountdownTick(deadline: AwakeDeadline | null, nowMs: number): number {
  if (deadline === null) return 0;
  const atMs = Date.parse(deadline.at);
  const left = atMs - nowMs;
  if (left <= 0) return atMs;
  const step = left <= 60_000 ? 1_000 : 60_000;
  return atMs - Math.ceil(left / step) * step;
}

/** Active watches soonest first, so the first one is what the thread is waiting on. */
function orderActiveAwakes(
  watches: ReadonlyArray<AwakesWatchRecord>,
): ReadonlyArray<AwakesWatchRecord> {
  const dueMs = (watch: AwakesWatchRecord) =>
    Date.parse(awakeDeadline(watch)?.at ?? "") || Number.MAX_SAFE_INTEGER;
  return [...filterActiveAwakes(watches)].sort((left, right) => dueMs(left) - dueMs(right));
}
