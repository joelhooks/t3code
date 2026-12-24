import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type { HomeSummaryCounts, HomeSummaryResponse } from "@t3tools/contracts/forkHttpApi";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { annotateEnvironmentRequest, requireEnvironmentScope } from "./auth/http.ts";
import * as DecisionInbox from "./decisionInbox.ts";

const HOME_SUMMARY_FILE_ENV = "T3CODE_HOME_SUMMARY_FILE";
const HOME_SUMMARY_MAX_BYTES = 65_536;
const HOME_SUMMARY_MAX_CHARS = 160;
const HOME_SUMMARY_STALE_MS = 7_200_000;

const EMPTY_HOME_SUMMARY: HomeSummaryResponse = {
  summary: null,
  observedAt: null,
  stale: false,
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNormalizedText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const collapsed = value.replace(/\s+/gu, " ").trim();
  if (collapsed.length === 0) return null;
  if (collapsed.length <= HOME_SUMMARY_MAX_CHARS) return collapsed;
  return `${collapsed.slice(0, HOME_SUMMARY_MAX_CHARS - 1).trimEnd()}…`;
}

function readNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const floored = Math.floor(value);
  return floored >= 0 ? floored : undefined;
}

function readObservedAt(record: Record<string, unknown>): string | null {
  const raw =
    typeof record.observedAt === "string"
      ? record.observedAt.trim()
      : typeof record.updatedAt === "string"
        ? record.updatedAt.trim()
        : "";
  return raw.length > 0 ? raw : null;
}

function normalizeCounts(rawCounts: unknown): {
  readonly counts: HomeSummaryCounts;
  readonly hasAny: boolean;
} {
  if (!isPlainObject(rawCounts)) {
    return { counts: {}, hasAny: false };
  }
  const urgent = readNonNegativeInt(rawCounts.urgent);
  const pendingApprovals = readNonNegativeInt(rawCounts.pendingApprovals);
  const waiting = readNonNegativeInt(rawCounts.waiting);
  const running = readNonNegativeInt(rawCounts.running);
  const counts: HomeSummaryCounts = {
    ...(urgent === undefined ? {} : { urgent }),
    ...(pendingApprovals === undefined ? {} : { pendingApprovals }),
    ...(waiting === undefined ? {} : { waiting }),
    ...(running === undefined ? {} : { running }),
  };
  return {
    counts,
    hasAny:
      urgent !== undefined ||
      pendingApprovals !== undefined ||
      waiting !== undefined ||
      running !== undefined,
  };
}

function synthesizeSummaryFromCounts(counts: HomeSummaryCounts): string {
  const parts: string[] = [];
  if ((counts.urgent ?? 0) > 0) parts.push(`${counts.urgent} urgent`);
  if ((counts.pendingApprovals ?? 0) > 0) {
    const count = counts.pendingApprovals!;
    parts.push(`${count} ${count === 1 ? "approval" : "approvals"}`);
  }
  if ((counts.waiting ?? 0) > 0) parts.push(`${counts.waiting} waiting`);
  if ((counts.running ?? 0) > 0) parts.push(`${counts.running} running`);
  return parts.length > 0 ? parts.join(" · ") : "All clear";
}

function parseHomeSummaryJson(raw: string, nowMs: number): HomeSummaryResponse {
  if (raw.trim().length === 0) return EMPTY_HOME_SUMMARY;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return EMPTY_HOME_SUMMARY;
  }
  if (!isPlainObject(parsed)) return EMPTY_HOME_SUMMARY;

  const observedAt = readObservedAt(parsed);
  const observedMs = observedAt === null ? Number.NaN : Date.parse(observedAt);
  const stale = Number.isFinite(observedMs) && nowMs - observedMs > HOME_SUMMARY_STALE_MS;

  const { counts, hasAny } = normalizeCounts(parsed.counts);
  const explicitSummary = readNormalizedText(parsed.summary) ?? readNormalizedText(parsed.headline);
  const summary = explicitSummary ?? (hasAny ? synthesizeSummaryFromCounts(counts) : null);

  return {
    summary,
    observedAt,
    stale,
    ...(hasAny ? { counts } : {}),
  };
}

export class HomeSummary extends Context.Service<
  HomeSummary,
  {
    readonly read: () => Effect.Effect<HomeSummaryResponse>;
  }
>()("t3/homeSummary") {}

export const make = Effect.fn("HomeSummary.make")(function* (options?: {
  readonly getFilePath?: () => string | undefined;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const decisionInbox = yield* Effect.serviceOption(DecisionInbox.DecisionInbox);
  const getFilePath = options?.getFilePath ?? (() => process.env[HOME_SUMMARY_FILE_ENV]);

  const readFileSummary = Effect.fn("HomeSummary.readFileSummary")(function* (nowMs: number) {
    const filePath = getFilePath()?.trim();
    if (!filePath) return EMPTY_HOME_SUMMARY;
    return yield* fileSystem.stat(filePath).pipe(
      Effect.flatMap((info) => {
        if (info.type !== "File" || Number(info.size) > HOME_SUMMARY_MAX_BYTES) {
          return Effect.succeed(EMPTY_HOME_SUMMARY);
        }
        return fileSystem
          .readFileString(filePath)
          .pipe(Effect.map((content) => parseHomeSummaryJson(content, nowMs)));
      }),
      Effect.orElseSucceed(() => EMPTY_HOME_SUMMARY),
    );
  });

  const read = Effect.fn("HomeSummary.read")(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const fileSummary = yield* readFileSummary(nowMs);
    if (Option.isNone(decisionInbox)) return fileSummary;

    const inbox = yield* decisionInbox.value.list().pipe(Effect.orElseSucceed(() => null));
    if (inbox === null || inbox.source === null) return fileSummary;

    const urgent = inbox.counts.now;
    const waiting = inbox.counts.today + inbox.counts.later;
    const counts: HomeSummaryCounts = {
      ...fileSummary.counts,
      urgent,
      waiting,
    };
    const observedAt = inbox.observedAt ?? fileSummary.observedAt;
    return {
      summary: synthesizeSummaryFromCounts(counts),
      observedAt,
      stale: false,
      counts,
    };
  });

  return HomeSummary.of({ read });
});

export const layer = Layer.effect(HomeSummary, make());

export const layerHttp = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "homeSummary",
  Effect.fnUntraced(function* (handlers) {
    const homeSummary = yield* HomeSummary;
    return handlers.handle(
      "get",
      Effect.fn("environment.homeSummary.get")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.identifier);
        yield* requireEnvironmentScope(AuthOrchestrationReadScope);
        return yield* homeSummary.read();
      }),
    );
  }),
);
