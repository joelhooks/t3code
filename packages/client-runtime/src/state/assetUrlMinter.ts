import type {
  AssetCreateUrlInput,
  AssetCreateUrlResult,
  AssetResource,
} from "@t3tools/contracts/assets";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { request } from "../rpc/client.ts";
import * as EnvironmentSessions from "./environmentSessions.ts";

export const ASSET_URL_MAX_IN_FLIGHT = 6;

/** Readers sign a shown URL again this often. The server signs for an hour. */
export const ASSET_URL_RENEWAL_MS = 30 * 60_000;
// A URL kept for a new connection can wait a whole renewal more.
const KEEP_ASSET_URL_MS = 25 * 60_000;

/**
 * A new connection signs every shown URL again, except these: their content is fixed under its
 * id or looked up when opened. The rest name one exact file, which can be replaced meanwhile.
 * All of them need only `AuthOrchestrationReadScope`, which `mint` checks before keeping one.
 */
export const outlivesConnection = (resource: AssetResource): boolean =>
  resource._tag === "attachment" ||
  resource._tag === "tool-output-image" ||
  resource._tag === "project-favicon";

/** In memory only, for one environment and one run of its server. */
interface KeptAssetUrl {
  readonly result: AssetCreateUrlResult;
  readonly askedAtMs: number;
  readonly serverRunId: string;
}

const requestAssetUrl = (input: AssetCreateUrlInput) => request(WS_METHODS.assetsCreateUrl, input);

export function resolveAssetUrl(httpBaseUrl: string, relativeUrl: string): string | null {
  try {
    return new URL(relativeUrl, httpBaseUrl).toString();
  } catch {
    return null;
  }
}

export type AssetUrlMintError = Effect.Error<ReturnType<typeof requestAssetUrl>>;

/**
 * Signs asset URLs. A thread with hundreds of images asks for hundreds at once; over a slow
 * remote they would all wait on one socket and read as stalled, so each environment mints a few
 * at a time. A mint that is interrupted, such as by a new session, gives its slot back.
 */
export class AssetUrlMinter extends Context.Service<
  AssetUrlMinter,
  {
    /**
     * Mints in the environment the caller runs in, waiting for one of its slots. A caller that
     * asks again only because the connection was replaced says so with `onlyReconnected`, and
     * may get the URL it had.
     */
    readonly mint: (
      input: AssetCreateUrlInput,
      options?: { readonly onlyReconnected?: boolean },
    ) => Effect.Effect<
      Effect.Success<ReturnType<typeof requestAssetUrl>>,
      AssetUrlMintError,
      EnvironmentSupervisor.EnvironmentSupervisor
    >;
  }
>()("@t3tools/client-runtime/state/assetUrlMinter") {}

const keptUrlKey = (environmentId: EnvironmentId, input: AssetCreateUrlInput) =>
  JSON.stringify([environmentId, input]);

/** Undefined for servers that do not name their run: nothing is kept from those. */
const liveServerRunId = Effect.fnUntraced(function* (
  supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"],
) {
  const session = yield* SubscriptionRef.get(supervisor.session);
  if (Option.isNone(session)) return undefined;
  return yield* session.value.initialConfig.pipe(
    Effect.map((config) => config.serverRunId),
    Effect.orElseSucceed(() => undefined),
  );
});

const make = Effect.gen(function* () {
  const sessions = yield* EnvironmentSessions.EnvironmentSessions;
  const kept = new Map<string, KeptAssetUrl>();
  const limits = new Map<
    EnvironmentId,
    { readonly semaphore: Semaphore.Semaphore; users: number }
  >();
  const withLimit = <A, E, R>(environmentId: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const entry = limits.get(environmentId) ?? {
          semaphore: Semaphore.makeUnsafe(ASSET_URL_MAX_IN_FLIGHT),
          users: 0,
        };
        limits.set(environmentId, entry);
        entry.users += 1;
        return entry;
      }),
      (entry) => entry.semaphore.withPermit(effect),
      (entry) =>
        Effect.sync(() => {
          if (--entry.users === 0 && limits.get(environmentId) === entry) {
            limits.delete(environmentId);
          }
        }),
    );
  return AssetUrlMinter.of({
    mint: Effect.fn("AssetUrlMinter.mint")(function* (input: AssetCreateUrlInput, options) {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const environmentId = supervisor.target.environmentId;
      const sign = withLimit(environmentId, requestAssetUrl(input));
      if (!outlivesConnection(input.resource)) return yield* sign;

      const key = keptUrlKey(environmentId, input);
      const askedAtMs = yield* Clock.currentTimeMillis;
      const serverRunId = yield* liveServerRunId(supervisor);
      const held = kept.get(key);
      if (
        options?.onlyReconnected === true &&
        held !== undefined &&
        held.serverRunId === serverRunId &&
        askedAtMs >= held.askedAtMs &&
        askedAtMs - held.askedAtMs < KEEP_ASSET_URL_MS &&
        held.result.expiresAt - askedAtMs > ASSET_URL_RENEWAL_MS &&
        // The server checks rights only when it signs, so withdrawn access has to end it here.
        (yield* sessions.grants(environmentId, AuthOrchestrationReadScope))
      ) {
        return held.result;
      }
      kept.delete(key);
      const result = yield* sign;
      if (serverRunId !== undefined && serverRunId === (yield* liveServerRunId(supervisor))) {
        for (const [old, url] of kept) {
          if (askedAtMs - url.askedAtMs >= KEEP_ASSET_URL_MS) kept.delete(old);
        }
        kept.set(key, { result, askedAtMs, serverRunId });
      }
      return result;
    }),
  });
});

export const layer = Layer.effect(AssetUrlMinter, make).pipe(
  Layer.provide(EnvironmentSessions.layer),
);
