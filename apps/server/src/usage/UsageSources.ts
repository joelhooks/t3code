import {
  defaultInstanceIdForDriver,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import {
  providerInstanceConfigEnabledFlag,
  resolveProviderInstanceEnabled,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import {
  type UsageAccessRequest,
  type UsageProviderKind,
  UsageReadError,
} from "@t3tools/contracts/usage";
import type { ProviderDriver } from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type {
  ProviderUsageInstance,
  ProviderUsageScan,
  UsageRecord,
  UsageSpeed,
} from "@t3tools/provider-core/server/usage";
import { piLaunchSessionDir } from "@t3tools/provider-pi/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { BUILT_IN_USAGE_DRIVERS, type BuiltInUsageReadersEnv } from "../provider/builtInDrivers.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { AggregateOptions } from "./usageAggregation.ts";
import { hashCacheDiscriminator } from "./usageTranscriptReader.ts";

/** What a scan needs from the settings. Provider logins and environments never leave the server. */
export interface UsageScanSettings extends Pick<
  ServerSettingsValue,
  "usageHistoryRetentionDays" | "usagePriceOverrides" | "usageModelAliases"
> {
  /** Names this snapshot, so a scan and what it asks for later agree on the settings. */
  readonly id: string;
  readonly hasAllowedInstance: boolean;
}

interface TranscriptDirectories {
  readonly provider: UsageProviderKind;
  readonly directories: ReadonlyArray<{
    readonly dir: string;
    readonly transcriptDirs?: readonly string[];
    readonly fileName?: string;
    readonly refreshing?: true;
  }>;
}

/**
 * Everything a usage scan needs from the running server: settings, logins, its database, the
 * network, and other agents' programs. Values are plain data, because the scan runs in a process
 * of its own.
 */
export class UsageSources extends Context.Service<
  UsageSources,
  {
    readonly settings: () => Effect.Effect<UsageScanSettings, UsageReadError>;
    /** Only enabled instances the user allowed. */
    readonly transcriptDirectories: (input: {
      readonly settingsId: string;
      readonly awaitRefresh: boolean;
    }) => Effect.Effect<ReadonlyArray<TranscriptDirectories>, UsageReadError>;
    readonly scan: (input: {
      readonly settingsId: string;
      readonly windowStartMs: number;
      readonly retentionCutoffMs: number;
      readonly awaitRefresh: boolean;
      readonly fromMemory: boolean;
      readonly maxStaleMs?: number;
    }) => Effect.Effect<
      ReadonlyArray<{
        readonly provider: UsageProviderKind;
        readonly sources: ReadonlyArray<ProviderUsageScan>;
      }>,
      UsageReadError
    >;
    /** One speed per record, undefined where none is known. */
    readonly resolveServiceTiers: (input: {
      readonly provider: UsageProviderKind;
      readonly records: readonly UsageRecord[];
    }) => Effect.Effect<ReadonlyArray<UsageSpeed | undefined>, UsageReadError>;
    /** Enabled instances nobody has answered for yet. */
    readonly accessRequests: (input: {
      readonly settingsId: string;
    }) => Effect.Effect<ReadonlyArray<UsageAccessRequest>, UsageReadError>;
    /** Sessions T3 Code ran, by the provider's own id. */
    readonly t3Sessions: () => Effect.Effect<
      Pick<AggregateOptions, "t3Sessions" | "t3ProviderSessions">,
      UsageReadError
    >;
    /** Null when the document could not be fetched. */
    readonly fetchRates: (input: {
      readonly url: string;
      readonly accept: string;
    }) => Effect.Effect<unknown, UsageReadError>;
  }
>()("t3/usage/UsageSources") {}

const encodeKey = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const transcriptReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "transcripts" ? [{ driver, reader: driver.usage }] : [],
);

const readersByDriver = new Map<string, (typeof transcriptReaders)[number]["reader"]>(
  transcriptReaders.map(({ driver, reader }) => [driver.driverKind, reader]),
);

const scanReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "scan" ? [{ driver, reader: driver.usage }] : [],
);

// Scans of several windows can overlap a settings change; more snapshots than this never do.
const SETTINGS_SNAPSHOT_LIMIT = 16;

const SAFE_USAGE_ENV_KEYS = new Set([
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "COPILOT_HOME",
  "HOME",
  "USERPROFILE",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
  "GROK_HOME",
  "OPENCODE_DATA_DIR",
  "XDG_DATA_HOME",
  "ANTIGRAVITY_DATA_DIR",
  "MUSE_HOME",
]);

// The retired Grok driver always resolves as disabled, so its usage follows the saved flags instead.
function grokInstanceEnabled(
  instance: Pick<ProviderInstanceConfig, "enabled" | "config">,
): boolean {
  const configEnabled = providerInstanceConfigEnabledFlag(instance.config);
  return (
    instance.enabled !== false &&
    configEnabled !== false &&
    (instance.enabled === true || configEnabled === true)
  );
}

function usageInstanceEnabled(
  instance: Pick<ProviderInstanceConfig, "driver" | "enabled" | "config">,
): boolean {
  return instance.driver === "grok"
    ? grokInstanceEnabled(instance)
    : resolveProviderInstanceEnabled(instance);
}

export const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const sql = yield* SqlClient.SqlClient;
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const readerContext = yield* Effect.context<BuiltInUsageReadersEnv>();

  const readSettings = settingsService.getSettings.pipe(
    Effect.catchCause(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Server settings could not be read.",
          cause: Cause.squash(cause),
        }),
    ),
  );

  // Without them usage still adds up, only not how much of it T3 Code ran. An imported session ran
  // elsewhere until T3 Code resumes it, and then a run attempt names it.
  const t3Sessions = Effect.fn("UsageSources.t3Sessions")(function* () {
    return yield* sql<{ readonly sessionId: string; readonly driver: string | null }>`
    SELECT json_extract(payload_json, '$.nativeThreadRef.nativeId') AS "sessionId", driver
    FROM orchestration_v2_projection_provider_threads
    WHERE json_extract(payload_json, '$.nativeThreadRef.nativeId') IS NOT NULL
      AND COALESCE(thread_id, '') NOT LIKE 'import:%'
      AND COALESCE(thread_id, '') NOT LIKE 'thread:import:%'
    UNION
    SELECT json_extract(payload_json, '$.nativeConversationHeadRef.nativeId'), driver
    FROM orchestration_v2_projection_provider_threads
    WHERE json_extract(payload_json, '$.nativeConversationHeadRef.nativeId') IS NOT NULL
      AND COALESCE(thread_id, '') NOT LIKE 'import:%'
      AND COALESCE(thread_id, '') NOT LIKE 'thread:import:%'
    UNION
    -- A thread that moved on to a new session only names the last one. Its attempts keep the rest.
    SELECT json_extract(attempt.payload_json, '$.nativeThreadId'), provider_thread.driver
    FROM orchestration_v2_projection_run_attempts AS attempt
    LEFT JOIN orchestration_v2_projection_provider_threads AS provider_thread
      ON provider_thread.provider_thread_id = attempt.provider_thread_id
    WHERE json_extract(attempt.payload_json, '$.nativeThreadId') IS NOT NULL
  `.pipe(
      readOnly,
      Effect.map((rows) => {
        const t3Sessions = new Set<string>();
        const t3ProviderSessions = new Map<UsageProviderKind, Set<string>>();
        for (const { sessionId, driver } of rows) {
          t3Sessions.add(sessionId);
          const reader = driver === null ? undefined : readersByDriver.get(driver);
          const recordedId = reader?.sessionIdOf?.(sessionId);
          if (reader === undefined || recordedId === undefined) continue;
          const ids = t3ProviderSessions.get(reader.provider);
          if (ids === undefined) t3ProviderSessions.set(reader.provider, new Set([recordedId]));
          else ids.add(recordedId);
        }
        return { t3Sessions, t3ProviderSessions };
      }),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not read which sessions T3 Code ran", cause).pipe(Effect.as({})),
      ),
    );
  });

  // Everything about the settings that can change a summary.
  const settingsKey = (settings: ServerSettingsValue) => ({
    usageHistoryRetentionDays: settings.usageHistoryRetentionDays,
    usagePriceOverrides: settings.usagePriceOverrides,
    usageModelAliases: settings.usageModelAliases,
    providerInstances: Object.entries(settings.providerInstances)
      .map(([id, instance]) => {
        const instanceConfig =
          typeof instance.config === "object" && instance.config !== null
            ? (instance.config as Record<string, unknown>)
            : undefined;
        const normalizeEnvName = (name: string) =>
          hostPlatform === "win32" ? name.toUpperCase() : name;
        const safeEnvMap = new Map<string, string | null>();
        if (instance.driver === "githubCopilot" && hostEnvironment.COPILOT_HOME) {
          safeEnvMap.set(
            "COPILOT_HOME",
            `sha256:${hashCacheDiscriminator(hostEnvironment.COPILOT_HOME)}`,
          );
        }
        for (const variable of instance.environment ?? []) {
          const normalizedName = normalizeEnvName(variable.name);
          if (!SAFE_USAGE_ENV_KEYS.has(normalizedName)) continue;
          // Like mergeProviderInstanceEnvironment, an unresolved secret reference unsets the name.
          if (typeof variable.value !== "string") {
            safeEnvMap.set(normalizedName, null);
            continue;
          }
          const encodedValue = variable.sensitive
            ? `sha256:${hashCacheDiscriminator(variable.value)}`
            : variable.value;
          safeEnvMap.set(normalizedName, encodedValue);
        }
        const safeEnv = [...safeEnvMap.entries()].sort(([a], [b]) => a.localeCompare(b));
        const piSessionDir =
          instance.driver === "pi" && typeof instanceConfig?.["launchArgs"] === "string"
            ? (piLaunchSessionDir(instanceConfig["launchArgs"]) ?? null)
            : null;
        const cursorKeyVar =
          instance.driver === "cursor"
            ? instance.environment?.findLast(
                (variable) => normalizeEnvName(variable.name) === "CURSOR_API_KEY",
              )
            : undefined;
        const cursorKey = typeof cursorKeyVar?.value === "string" ? cursorKeyVar.value.trim() : "";
        // An unresolved secret unsets the name instead of inheriting it, so it needs its own key.
        const cursorAccountDiscriminator =
          cursorKeyVar !== undefined && typeof cursorKeyVar.value !== "string"
            ? "unresolved"
            : cursorKey.length > 0
              ? `sha256:${hashCacheDiscriminator(cursorKey)}`
              : null;
        return [
          id,
          instance.driver,
          usageInstanceEnabled(instance),
          instance.usageAccess ?? null,
          typeof instanceConfig?.["setupMode"] === "string" ? instanceConfig["setupMode"] : null,
          typeof instanceConfig?.["homePath"] === "string" ? instanceConfig["homePath"] : null,
          typeof instanceConfig?.["binaryPath"] === "string" ? instanceConfig["binaryPath"] : null,
          piSessionDir,
          cursorAccountDiscriminator,
          safeEnv,
        ] as const;
      })
      .sort(([a], [b]) => a.localeCompare(b)),
  });

  const snapshots = new Map<string, ServerSettingsValue>();
  const settings = Effect.fn("UsageSources.settings")(function* () {
    const current = yield* readSettings;
    const id = hashCacheDiscriminator(encodeKey(settingsKey(current)));
    snapshots.delete(id);
    snapshots.set(id, current);
    if (snapshots.size > SETTINGS_SNAPSHOT_LIMIT) {
      snapshots.delete(snapshots.keys().next().value!);
    }
    return {
      id,
      usageHistoryRetentionDays: current.usageHistoryRetentionDays,
      usagePriceOverrides: current.usagePriceOverrides,
      usageModelAliases: current.usageModelAliases,
      hasAllowedInstance: Object.values(current.providerInstances).some(
        (instance) => instance.usageAccess === "allowed" && usageInstanceEnabled(instance),
      ),
    };
  });
  const snapshot = (id: string) =>
    Effect.suspend(() => {
      const known = snapshots.get(id);
      return known === undefined ? readSettings : Effect.succeed(known);
    });

  // Only enabled instances, and only those the user allowed; the rest are never read.
  const usageInstances = Effect.fn("UsageSources.usageInstances")(function* <Config>(
    driver: ProviderDriver<Config, unknown, unknown>,
    settings: ServerSettingsValue,
    access: "allowed" | "unasked" = "allowed",
  ) {
    const entries = Object.entries(settings.providerInstances).filter(
      ([, instance]) => instance.driver === driver.driverKind,
    );
    const defaultId = defaultInstanceIdForDriver(driver.driverKind);
    if (
      driver.metadata.hasDefaultInstance !== false &&
      !Object.hasOwn(settings.providerInstances, defaultId)
    ) {
      entries.push([defaultId, { driver: driver.driverKind }]);
    }
    const decodeConfig = Schema.decodeUnknownOption(driver.configSchema);
    return yield* Effect.forEach(
      entries.filter(
        ([, instance]) =>
          usageInstanceEnabled(instance) &&
          (access === "allowed"
            ? instance.usageAccess === "allowed"
            : instance.usageAccess === undefined),
      ),
      Effect.fnUntraced(function* ([id, instance]) {
        const instanceConfig: ProviderUsageInstance<Config> = {
          instanceId: ProviderInstanceId.make(id),
          config: Option.getOrUndefined(decodeConfig(instance.config ?? {})),
          environment: yield* mergeProviderInstanceEnvironment(
            instance.environment,
            hostEnvironment,
          ),
          configured: Object.hasOwn(settings.providerInstances, id),
        };
        return instanceConfig;
      }),
    );
  });

  // Enabled instances nobody has answered for yet. Finding a transcript folder only resolves paths.
  const accessRequests = Effect.fn("UsageSources.accessRequests")(function* ({
    settingsId,
  }: {
    readonly settingsId: string;
  }) {
    const settings = yield* snapshot(settingsId);
    const requests: Array<UsageAccessRequest> = [];
    for (const driver of BUILT_IN_USAGE_DRIVERS) {
      const reader = driver.usage;
      if (reader === undefined) continue;
      for (const instance of yield* usageInstances(driver, settings, "unasked")) {
        const paths =
          reader.kind === "transcripts"
            ? (yield* reader.directories(instance, { awaitRefresh: false })).flatMap((entry) =>
                entry.refreshing ? [] : (entry.transcriptDirs ?? [entry.dir]),
              )
            : [];
        requests.push({
          instanceId: instance.instanceId,
          driver: driver.driverKind,
          provider: reader.provider,
          paths,
        });
      }
    }
    return requests;
  }, Effect.provideContext(readerContext));

  const transcriptDirectories = Effect.fn("UsageSources.transcriptDirectories")(function* ({
    settingsId,
    awaitRefresh,
  }: {
    readonly settingsId: string;
    readonly awaitRefresh: boolean;
  }) {
    const settings = yield* snapshot(settingsId);
    const sources: Array<TranscriptDirectories> = yield* Effect.forEach(
      transcriptReaders,
      ({ driver, reader }) =>
        Effect.gen(function* () {
          const directories = yield* Effect.forEach(
            yield* usageInstances(driver, settings),
            (instance) => reader.directories(instance, { awaitRefresh }),
          );
          return { provider: reader.provider, directories: directories.flat() };
        }),
    );
    // The retired ACP driver still has transcripts on disk. Honor existing usage grants.
    const grokDirectories = yield* Effect.forEach(
      Object.values(settings.providerInstances).filter(
        (instance) =>
          instance.driver === "grok" &&
          instance.usageAccess === "allowed" &&
          usageInstanceEnabled(instance),
      ),
      (instance) =>
        Effect.gen(function* () {
          const environment = yield* mergeProviderInstanceEnvironment(
            instance.environment?.filter(({ name }) => name.toUpperCase() === "GROK_HOME"),
            hostEnvironment,
          );
          const home = yield* HostProcess.HomeDirectory;
          return {
            dir: path.resolve(
              expandHomePath(environment.GROK_HOME?.trim() || path.join(home, ".grok"), home),
              "sessions",
            ),
            fileName: "updates.jsonl",
          };
        }),
    );
    sources.push({ provider: "grok", directories: grokDirectories });
    return sources;
  }, Effect.provideContext(readerContext));

  const scan: UsageSources["Service"]["scan"] = Effect.fn("UsageSources.scan")(function* ({
    settingsId,
    ...input
  }) {
    const settings = yield* snapshot(settingsId);
    return yield* Effect.forEach(
      scanReaders,
      ({ driver, reader }) =>
        usageInstances(driver, settings).pipe(
          Effect.flatMap((instances) =>
            reader.scan({ instances, settings, ...input, stateDir: config.stateDir }),
          ),
          Effect.map((sources) => ({ provider: reader.provider, sources })),
        ),
      { concurrency: "unbounded" },
    );
  }, Effect.provideContext(readerContext));

  const resolveServiceTiers: UsageSources["Service"]["resolveServiceTiers"] = ({
    provider,
    records,
  }) => {
    const resolve = transcriptReaders.find(({ reader }) => reader.provider === provider)?.reader
      .resolveServiceTiers;
    if (resolve === undefined) return Effect.succeed([]);
    return resolve(records).pipe(
      Effect.map((speeds) => records.map((record) => speeds.get(record))),
      Effect.provideContext(readerContext),
    );
  };

  const fetchRates: UsageSources["Service"]["fetchRates"] = ({ url, accept }) =>
    httpClient.get(url, { headers: { accept } }).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.timeout(10_000),
      Effect.catchCause(() => Effect.succeed(null)),
    );

  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      scanReaders,
      ({ reader }) =>
        reader.awaitPersisted === undefined ? Effect.void : reader.awaitPersisted(config.stateDir),
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.provideContext(readerContext)),
  );

  return UsageSources.of({
    settings,
    transcriptDirectories,
    scan,
    resolveServiceTiers,
    accessRequests,
    t3Sessions,
    fetchRates,
  });
});

export const layer = Layer.effect(UsageSources, make);
