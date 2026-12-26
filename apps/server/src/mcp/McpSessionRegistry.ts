import { ThreadId, type ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import { routineSpan } from "@t3tools/shared/observability";

export interface McpCredentialRequest {
  readonly threadId: ThreadId;
  /** The provider session this credential is for. No other session shares it. */
  readonly ownerSessionId: ProviderSessionId;
  readonly providerInstanceId: ProviderInstanceId;
  /** False omits the preview capability wherever the token is honored. Defaults to full access. */
  readonly browserToolsAvailable?: boolean;
  readonly capabilities?: ReadonlySet<McpInvocationContext.McpCapability>;
  readonly subagent?: boolean;
}

const scopeCapabilities = (request: McpCredentialRequest) =>
  new Set<McpInvocationContext.McpCapability>([
    "orchestration",
    "worktree",
    "pull-requests",
    "issues",
    ...(request.capabilities ??
      (request.browserToolsAvailable === false ? [] : (["preview"] as const))),
  ]);

export interface McpIssuedCredential {
  readonly config: McpProviderSession.McpProviderSessionConfig;
}

export interface McpSessionRegistryShape {
  readonly issue: (request: McpCredentialRequest) => Effect.Effect<McpIssuedCredential>;
  readonly resolve: (
    rawToken: string,
  ) => Effect.Effect<McpInvocationContext.McpThreadInvocationScope | undefined>;
  /**
   * Gives a session's own credential the rights it should have now, keeping the token its process
   * already holds. False when that token was revoked or is not this session's: it stays dead.
   */
  readonly renew: (
    credential: Pick<
      McpProviderSession.McpProviderSessionConfig,
      "authorizationHeader" | "providerSessionId"
    >,
    request: McpCredentialRequest,
  ) => Effect.Effect<boolean>;
  readonly touch: (threadId: ThreadId, ownerSessionId: ProviderSessionId) => Effect.Effect<void>;
  /**
   * While withheld, the session's credential for the thread resolves marked `withheld`, one
   * issued meanwhile included, so its process stays connected but may do nothing. Answers whether
   * that changed anything.
   */
  readonly setWithheld: (
    threadId: ThreadId,
    ownerSessionId: ProviderSessionId,
    withheld: boolean,
  ) => Effect.Effect<boolean>;
  /**
   * The sessions whose login for the thread may act. Asks for the login alone, on purpose: one
   * works before its session is listed, and after that one was detached, whatever its status.
   * A start that has no login yet is missed. That is safe only while a thread runs one start at a
   * time and Stop ends that one before the next begins.
   */
  readonly sessionsThatMayAct: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ProviderSessionId>>;
  readonly isWithheld: (
    threadId: ThreadId,
    ownerSessionId: ProviderSessionId,
  ) => Effect.Effect<boolean>;
  readonly revokeProviderSession: (providerSessionId: string) => Effect.Effect<void>;
  readonly revokeThread: (threadId: ThreadId) => Effect.Effect<void>;
  readonly revokeAll: Effect.Effect<void>;
}

export class McpSessionRegistry extends Context.Service<
  McpSessionRegistry,
  McpSessionRegistryShape
>()("t3/mcp/McpSessionRegistry") {}

interface AliveMark {
  readonly wallMs: number;
  readonly monotonicMs: number;
}

interface CredentialRecord {
  readonly tokenHash: string;
  readonly scope: McpInvocationContext.McpThreadInvocationScope;
  readonly lastAlive: AliveMark;
  /** Set when a request finds the token idle; only `touch` clears it, whatever the clocks do. */
  readonly expired: boolean;
}

interface RegistryState {
  readonly records: ReadonlyMap<string, CredentialRecord>;
  readonly withheld: ReadonlySet<string>;
}

const holderKey = (thread: {
  readonly threadId: ThreadId;
  readonly ownerSessionId?: ProviderSessionId;
}) => `${thread.threadId}\0${thread.ownerSessionId}`;

export interface McpSessionRegistryOptions {
  readonly livenessWindowMs?: number;
  /** Drives both the wall and monotonic readings. */
  readonly now?: () => number;
}

/**
 * `/mcp` is outside environment auth, so idle tokens stop authenticating.
 * Keep expired records until explicit revocation: a trusted provider turn can
 * refresh the token its subprocess still holds; MCP requests cannot.
 */
const DEFAULT_LIVENESS_WINDOW_MS = 24 * 60 * 60 * 1_000;

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const tokenFromBytes = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

// The larger elapsed reading wins: stepping the wall clock back cannot extend a token,
// and wall time that passes while the host sleeps still counts.
const idleMs = (since: AliveMark, now: AliveMark): number =>
  Math.max(now.wallMs - since.wallMs, now.monotonicMs - since.monotonicMs);

const latestAliveMark = (previous: AliveMark, next: AliveMark): AliveMark => ({
  wallMs: next.wallMs,
  monotonicMs: Math.max(previous.monotonicMs, next.monotonicMs),
});

const getHttpMcpEndpointHost = (address: NetAddress.IpAddress): string =>
  NetAddress.isUnspecified(address)
    ? "127.0.0.1"
    : NetAddress.formatUrlHostString(NetAddress.formatIp(address));

const makeWithOptions = Effect.fn("McpSessionRegistry.make")(function* (
  options: McpSessionRegistryOptions = {},
) {
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const environmentId = yield* environment.getEnvironmentId;
  const httpServer = yield* HttpServer.HttpServer;
  const state = yield* SynchronizedRef.make<RegistryState>({
    records: new Map(),
    withheld: new Set(),
  });
  const { now } = options;
  const currentAliveMark: Effect.Effect<AliveMark> = now
    ? Effect.sync(() => {
        const timestamp = now();
        return { wallMs: timestamp, monotonicMs: timestamp };
      })
    : Effect.all({
        wallMs: Clock.currentTimeMillis,
        monotonicMs: Clock.monotonicTimeNanos.pipe(
          Effect.map((nanos) => Number(nanos / 1_000_000n)),
        ),
      });
  const livenessWindowMs = options.livenessWindowMs ?? DEFAULT_LIVENESS_WINDOW_MS;
  const endpoint = NetAddress.isInetAddress(httpServer.address)
    ? `http://${getHttpMcpEndpointHost(httpServer.address.address)}:${httpServer.address.port}/mcp`
    : "http://127.0.0.1/mcp";

  const hashToken = (token: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(token))
      .pipe(Effect.map(bytesToHex), Effect.orDie);

  const issue: McpSessionRegistryShape["issue"] = Effect.fn("McpSessionRegistry.issue")(
    function* (request) {
      const issuedAlive = yield* currentAliveMark;
      const providerSessionId = yield* random.uuidV4();
      const rawToken = yield* random.randomBytes(32).pipe(Effect.map(tokenFromBytes), Effect.orDie);
      const tokenHash = yield* hashToken(rawToken);
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: providerSessionId,
        thread: {
          threadId: ThreadId.make(request.threadId),
          providerSessionId,
          ownerSessionId: request.ownerSessionId,
          providerInstanceId: ProviderInstanceId.make(request.providerInstanceId),
          subagent: request.subagent === true,
        },
        client: undefined,
        capabilities: scopeCapabilities(request),
        issuedAt: issuedAlive.wallMs,
      };
      yield* SynchronizedRef.update(state, (current) => {
        const next = new Map(current.records);
        next.set(tokenHash, { tokenHash, scope, lastAlive: issuedAlive, expired: false });
        return { ...current, records: next };
      });
      return {
        config: {
          environmentId,
          threadId: scope.thread.threadId,
          providerSessionId,
          ownerSessionId: request.ownerSessionId,
          providerInstanceId: scope.thread.providerInstanceId,
          endpoint,
          authorizationHeader: `Bearer ${rawToken}`,
          browserToolsAvailable: scope.capabilities.has("preview"),
          capabilities: scope.capabilities,
        },
      };
    },
  );

  const resolve: McpSessionRegistryShape["resolve"] = Effect.fn("McpSessionRegistry.resolve", {
    attributes: routineSpan,
  })(function* (rawToken) {
    if (rawToken.length === 0) return undefined;
    const tokenHash = yield* hashToken(rawToken);
    return yield* SynchronizedRef.modifyEffect(state, (current) =>
      Effect.gen(function* () {
        const { records, withheld } = current;
        const record = records.get(tokenHash);
        // Known however long it was idle, and not a sign of life: it can do nothing, and only its
        // next turn may renew it. As an unknown one, its process would ask for a sign-in.
        if (record && withheld.has(holderKey(record.scope.thread))) {
          const { scope } = record;
          return [{ ...scope, thread: { ...scope.thread, withheld: true } }, current] as const;
        }
        if (!record || record.expired) return [undefined, current] as const;
        const alive = yield* currentAliveMark;
        if (idleMs(record.lastAlive, alive) > livenessWindowMs) {
          const next = new Map(records);
          next.set(tokenHash, { ...record, expired: true });
          return [undefined, { ...current, records: next }] as const;
        }
        const next = new Map(records);
        next.set(tokenHash, { ...record, lastAlive: latestAliveMark(record.lastAlive, alive) });
        return [record.scope, { ...current, records: next }] as const;
      }),
    );
  });

  const touch: McpSessionRegistryShape["touch"] = Effect.fn("McpSessionRegistry.touch")(
    function* (threadId, ownerSessionId) {
      const holder = holderKey({ threadId, ownerSessionId });
      yield* SynchronizedRef.updateEffect(state, (current) =>
        Effect.gen(function* () {
          const alive = yield* currentAliveMark;
          const next = new Map(current.records);
          for (const [tokenHash, record] of current.records) {
            if (holderKey(record.scope.thread) === holder) {
              next.set(tokenHash, {
                ...record,
                lastAlive: latestAliveMark(record.lastAlive, alive),
                expired: false,
              });
            }
          }
          return { ...current, records: next };
        }),
      );
    },
  );

  const renew: McpSessionRegistryShape["renew"] = Effect.fn("McpSessionRegistry.renew")(
    function* (credential, request) {
      const tokenHash = yield* hashToken(credential.authorizationHeader.replace(/^Bearer\s+/, ""));
      const alive = yield* currentAliveMark;
      return yield* SynchronizedRef.modify(state, (current) => {
        const record = current.records.get(tokenHash);
        const thread = record?.scope.thread;
        if (
          record === undefined ||
          thread?.providerSessionId !== credential.providerSessionId ||
          holderKey(thread) !== holderKey(request) ||
          thread.providerInstanceId !== request.providerInstanceId
        ) {
          return [false, current];
        }
        const scope = {
          ...record.scope,
          thread: { ...thread, subagent: request.subagent === true },
          capabilities: scopeCapabilities(request),
        };
        const records = new Map(current.records);
        records.set(tokenHash, {
          ...record,
          scope,
          lastAlive: latestAliveMark(record.lastAlive, alive),
          expired: false,
        });
        return [true, { ...current, records }];
      });
    },
  );

  const revokeWhere = (predicate: (record: CredentialRecord) => boolean) =>
    SynchronizedRef.update(state, (current) => ({
      ...current,
      records: new Map(Array.from(current.records).filter(([, record]) => !predicate(record))),
    }));

  return McpSessionRegistry.of({
    issue,
    resolve,
    renew,
    touch,
    setWithheld: Effect.fn("McpSessionRegistry.setWithheld")(
      function (threadId, ownerSessionId, withheld) {
        return SynchronizedRef.modify(state, (current) => {
          const holder = holderKey({ threadId, ownerSessionId });
          if (current.withheld.has(holder) === withheld) return [false, current];
          const next = new Set(current.withheld);
          if (withheld) next.add(holder);
          else next.delete(holder);
          return [true, { ...current, withheld: next }];
        });
      },
    ),
    sessionsThatMayAct: Effect.fn("McpSessionRegistry.sessionsThatMayAct")(function* (threadId) {
      const { records, withheld } = yield* SynchronizedRef.get(state);
      const threads = [...records.values()].map((record) => record.scope.thread);
      return threads.flatMap((thread) =>
        thread.threadId === threadId &&
        thread.ownerSessionId !== undefined &&
        !withheld.has(holderKey(thread))
          ? [thread.ownerSessionId]
          : [],
      );
    }),
    isWithheld: Effect.fn("McpSessionRegistry.isWithheld")(function* (threadId, ownerSessionId) {
      const { withheld } = yield* SynchronizedRef.get(state);
      return withheld.has(holderKey({ threadId, ownerSessionId }));
    }),
    revokeProviderSession: Effect.fn("McpSessionRegistry.revokeProviderSession")(
      function* (providerSessionId) {
        yield* revokeWhere((record) => record.scope.thread.providerSessionId === providerSessionId);
      },
    ),
    revokeThread: Effect.fn("McpSessionRegistry.revokeThread")(function* (threadId) {
      yield* revokeWhere((record) => record.scope.thread.threadId === threadId);
      yield* SynchronizedRef.update(state, (current) => ({
        ...current,
        withheld: new Set([...current.withheld].filter((key) => !key.startsWith(`${threadId}\0`))),
      }));
    }),
    revokeAll: SynchronizedRef.set(state, { records: new Map(), withheld: new Set<string>() }),
  });
});

let activeMcpSessionRegistry: McpSessionRegistryShape | undefined;

const make = Effect.acquireRelease(
  makeWithOptions().pipe(
    Effect.tap((registry) =>
      Effect.sync(() => {
        activeMcpSessionRegistry = registry;
      }),
    ),
  ),
  (registry) =>
    Effect.sync(() => {
      if (activeMcpSessionRegistry === registry) {
        activeMcpSessionRegistry = undefined;
      }
    }),
);

export const layer = Layer.effect(McpSessionRegistry, make);

export const touchActiveMcpThread = (
  threadId: ThreadId,
  ownerSessionId: ProviderSessionId,
): Effect.Effect<void> =>
  activeMcpSessionRegistry ? activeMcpSessionRegistry.touch(threadId, ownerSessionId) : Effect.void;

export const __testing = {
  make: makeWithOptions,
};
