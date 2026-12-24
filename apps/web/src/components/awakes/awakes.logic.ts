import type { AwakesWatchRecord } from "@t3tools/contracts/awakes";

const timeOf = (iso: string | null | undefined): number | null => {
  const time = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(time) ? time : null;
};

/** The time worth waiting for: a repeat's next follow-up, or when any other watch gives up. */
export const awakeDeadline = (watch: AwakesWatchRecord): string | null =>
  (watch.kind === "repeat" ? watch.nextDueAt : (watch.expiresAt ?? watch.nextDueAt)) ?? null;

/** Soonest deadline first, so the pill names the watch that ends its wait next. */
export function sortAwakesByDeadline(
  watches: ReadonlyArray<AwakesWatchRecord>,
): ReadonlyArray<AwakesWatchRecord> {
  const rank = (watch: AwakesWatchRecord) => timeOf(awakeDeadline(watch)) ?? Number.MAX_VALUE;
  return [...watches].sort((left, right) => rank(left) - rank(right));
}

/** Percent of the wait that has passed, or null when it has no measurable span. */
export function awakeProgress(
  fromIso: string | null | undefined,
  toIso: string | null | undefined,
  nowMs: number,
): number | null {
  const from = timeOf(fromIso);
  const to = timeOf(toIso);
  if (from === null || to === null || to <= from) return null;
  return Math.min(100, Math.max(0, ((nowMs - from) / (to - from)) * 100));
}

export type AwakesFailure = "unsupported" | "ended" | "failed";
export type AwakesAction = "cancel" | "complete" | "run" | "drop";
export interface AwakesActionFailure {
  readonly kind: AwakesFailure;
  readonly error: unknown;
}
export type RunAwakesAction = (
  action: AwakesAction,
  watchId: string,
) => Promise<AwakesActionFailure | null>;

export function classifyAwakesFailure(error: unknown): AwakesFailure {
  const { _tag: tag, cause, status } = (error ?? {}) as Record<string, unknown>;
  // Servers without this endpoint answer 404, or 200 with the web app's HTML, which fails to decode.
  if (tag === "RemoteEnvironmentAuthInvalidJsonError") return "unsupported";
  if (tag === "RemoteEnvironmentAuthUndeclaredStatusError" && status === 404) return "unsupported";
  const causeTag = (cause as { readonly _tag?: unknown } | undefined)?._tag;
  const ended = [
    "AwakesWatchNotActiveError",
    "AwakesWatchNotFoundError",
    "AwakesWakeNotWaitingError",
  ];
  return ended.some((name) => name === tag || name === causeTag) ? "ended" : "failed";
}
