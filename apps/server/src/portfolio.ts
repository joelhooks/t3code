import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type {
  PortfolioManagerLink,
  PortfolioMilestone,
  PortfolioMilestoneStatus,
  PortfolioModelShare,
  PortfolioQuotaProvider,
  PortfolioSnapshotResponse,
  PortfolioWorkstream,
  PortfolioWorkstreamStatus,
} from "@t3tools/contracts/portfolio";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { annotateEnvironmentRequest, requireEnvironmentScope } from "./auth/http.ts";
import * as ProcessRunner from "./processRunner.ts";

const PORTFOLIO_FILE_ENV = "T3CODE_PORTFOLIO_FILE";
const PORTFOLIO_COMMAND_ENV = "T3CODE_PORTFOLIO_COMMAND";
const PORTFOLIO_MAX_BYTES = 512 * 1024;
const PORTFOLIO_STALE_MS = 7_200_000;
const PORTFOLIO_COMMAND_TIMEOUT = "10 seconds";
const SHIPPED_DAYS = 7;
const BURN_MAX_SAMPLES = 360;

const EMPTY_PORTFOLIO: PortfolioSnapshotResponse = {
  workstreams: [],
  providers: [],
  observedAt: null,
  stale: false,
};

type JsonRecord = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function readTimestamp(value: unknown): string | null {
  const text = readText(value);
  return text !== null && Number.isFinite(Date.parse(text)) ? text : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readNonNegative(value: unknown): number | null {
  const number = readNumber(value);
  return number !== null && number >= 0 ? number : null;
}

function readCount(value: unknown): number | null {
  const number = readNonNegative(value);
  return number === null ? null : Math.floor(number);
}

function readPercent(value: unknown): number | null {
  const number = readNumber(value);
  return number === null ? null : Math.min(100, Math.max(0, number));
}

// Samples are positional, so an unreadable one becomes zero instead of shifting the rest.
function readSeries(value: unknown, maxLength: number): ReadonlyArray<number> {
  if (!Array.isArray(value)) return [];
  return value.slice(-maxLength).map((sample) => readNonNegative(sample) ?? 0);
}

function readRows<T>(value: unknown, normalize: (row: JsonRecord) => T | null): ReadonlyArray<T> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((row) => {
    const normalized = isPlainObject(row) ? normalize(row) : null;
    return normalized === null ? [] : [normalized];
  });
}

function readStatusKey(value: unknown): string | undefined {
  return readText(value)
    ?.toLowerCase()
    .replace(/[\s-]+/gu, "_");
}

function readWorkstreamStatus(value: unknown): PortfolioWorkstreamStatus {
  const key = readStatusKey(value);
  return key === "blocked" || key === "paused" || key === "done" ? key : "active";
}

function readMilestoneStatus(value: unknown): PortfolioMilestoneStatus {
  const key = readStatusKey(value);
  return key === "done" || key === "in_progress" || key === "blocked" ? key : "queued";
}

function normalizeMilestone(row: JsonRecord): PortfolioMilestone | null {
  const title = readText(row.title);
  if (title === null) return null;
  return {
    id: readText(row.id) ?? title,
    title,
    status: readMilestoneStatus(row.status),
    estLeft: readText(row.estLeft),
    basis: readText(row.basis),
  };
}

function normalizeManager(row: JsonRecord): PortfolioManagerLink | null {
  const label = readText(row.label);
  if (label === null) return null;
  return {
    label,
    threadId: readText(row.threadId),
    environmentId: readText(row.environmentId),
  };
}

function normalizeModelShare(row: JsonRecord): PortfolioModelShare | null {
  const model = readText(row.model);
  const percent = readPercent(row.percent);
  return model === null || percent === null ? null : { model, percent };
}

function normalizeWorkstream(row: JsonRecord): PortfolioWorkstream | null {
  const id = readText(row.id) ?? readText(row.name);
  if (id === null) return null;
  const activeWatchesCount = readCount(row.activeWatchesCount);
  const shipped7d = readSeries(row.shipped7d, SHIPPED_DAYS);
  const shipped7dTotal =
    readCount(row.shipped7dTotal) ??
    (shipped7d.length > 0 ? shipped7d.reduce((total, day) => total + day, 0) : null);
  return {
    id,
    name: readText(row.name) ?? id,
    priority: readNumber(row.priority),
    status: readWorkstreamStatus(row.status),
    goal: readText(row.goal),
    finishLine: readText(row.finishLine),
    runningCount: readCount(row.runningCount) ?? 0,
    openCount: readCount(row.openCount) ?? 0,
    ...(activeWatchesCount === null ? {} : { activeWatchesCount }),
    managers: readRows(row.managers, normalizeManager),
    progressPercent: readPercent(row.progressPercent),
    etaLabel: readText(row.etaLabel),
    shipped7d,
    ...(shipped7dTotal === null ? {} : { shipped7dTotal }),
    agentHours7d: readNonNegative(row.agentHours7d),
    modelMix: readRows(row.modelMix, normalizeModelShare),
    quotaSharePercent: readPercent(row.quotaSharePercent),
    milestones: readRows(row.milestones, normalizeMilestone),
    updatedAt: readTimestamp(row.updatedAt),
  };
}

function normalizeProvider(row: JsonRecord): PortfolioQuotaProvider | null {
  const id = readText(row.id) ?? readText(row.label);
  const percentLeft = readPercent(row.percentLeft);
  // Defaulting an unknown balance would show either a false alarm or false headroom.
  if (id === null || percentLeft === null) return null;
  const paceMultiplier = readNonNegative(row.paceMultiplier);
  const emptyInLabel = readText(row.emptyInLabel);
  return {
    id,
    label: readText(row.label) ?? id,
    percentLeft,
    resetsAt: readTimestamp(row.resetsAt),
    resetsInLabel: readText(row.resetsInLabel),
    paceMultiplier,
    burn6h: readSeries(row.burn6h, BURN_MAX_SAMPLES),
    emptyInLabel,
    clearsReset:
      typeof row.clearsReset === "boolean"
        ? row.clearsReset
        : paceMultiplier !== null
          ? paceMultiplier <= 1
          : emptyInLabel === null,
    seatsCount: readCount(row.seatsCount),
    bonusNote: readText(row.bonusNote),
  };
}

function parsePortfolioJson(
  raw: string,
  nowMs: number,
  fallbackObservedAt: string | null,
): PortfolioSnapshotResponse | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (!Array.isArray(parsed.workstreams) && !Array.isArray(parsed.providers)) return null;

  const observedAt =
    readTimestamp(parsed.observedAt) ?? readTimestamp(parsed.updatedAt) ?? fallbackObservedAt;
  return {
    workstreams: readRows(parsed.workstreams, normalizeWorkstream),
    providers: readRows(parsed.providers, normalizeProvider),
    observedAt,
    stale: observedAt !== null && nowMs - Date.parse(observedAt) > PORTFOLIO_STALE_MS,
    headline: readText(parsed.headline),
  };
}

export class Portfolio extends Context.Service<
  Portfolio,
  {
    readonly read: () => Effect.Effect<PortfolioSnapshotResponse>;
  }
>()("t3/portfolio") {}

export const make = Effect.fn("Portfolio.make")(function* (options?: {
  readonly getFilePath?: () => string | undefined;
  readonly getCommand?: () => string | undefined;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const runner = yield* ProcessRunner.ProcessRunner;
  const getFilePath = options?.getFilePath ?? (() => process.env[PORTFOLIO_FILE_ENV]);
  const getCommand = options?.getCommand ?? (() => process.env[PORTFOLIO_COMMAND_ENV]);

  const readCommand = Effect.fn("Portfolio.readCommand")(
    function* (command: string) {
      const result = yield* runner.run({
        command,
        args: [],
        timeout: PORTFOLIO_COMMAND_TIMEOUT,
        maxOutputBytes: PORTFOLIO_MAX_BYTES,
      });
      if (result.code !== 0 || result.stdoutInvalidUtf8) return null;
      return parsePortfolioJson(result.stdout, yield* Clock.currentTimeMillis, null);
    },
    Effect.orElseSucceed(() => null),
  );

  const readFile = Effect.fn("Portfolio.readFile")(
    function* (filePath: string) {
      const info = yield* fileSystem.stat(filePath);
      if (info.type !== "File" || Number(info.size) > PORTFOLIO_MAX_BYTES) return null;
      const content = yield* fileSystem.readFileString(filePath);
      // Without its own timestamp, an abandoned file would otherwise look fresh forever.
      const modifiedAt = Option.match(info.mtime, {
        onNone: () => null,
        onSome: (mtime) => mtime.toISOString(),
      });
      return parsePortfolioJson(content, yield* Clock.currentTimeMillis, modifiedAt);
    },
    Effect.orElseSucceed(() => null),
  );

  const read = Effect.fn("Portfolio.read")(function* () {
    const command = getCommand()?.trim();
    const fromCommand = command ? yield* readCommand(command) : null;
    if (fromCommand !== null) return fromCommand;
    const filePath = getFilePath()?.trim();
    const fromFile = filePath ? yield* readFile(filePath) : null;
    return fromFile ?? EMPTY_PORTFOLIO;
  });

  return Portfolio.of({ read });
});

export const layer = Layer.effect(Portfolio, make()).pipe(Layer.provide(ProcessRunner.layer));

export const layerHttp = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "portfolio",
  Effect.fnUntraced(function* (handlers) {
    const portfolio = yield* Portfolio;
    return handlers.handle(
      "get",
      Effect.fn("environment.portfolio.get")(function* (args) {
        yield* annotateEnvironmentRequest(args.endpoint.identifier);
        yield* requireEnvironmentScope(AuthOrchestrationReadScope);
        return yield* portfolio.read();
      }),
    );
  }),
);
