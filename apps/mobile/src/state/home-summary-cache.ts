import {
  parseCachedHomeSummary,
  serializeCachedHomeSummary,
} from "@t3tools/client-runtime/cartridges";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HomeSummaryResponse } from "@t3tools/contracts/forkHttpApi";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { connectionAtomRuntime } from "../connection/runtime";
import * as MobileDatabase from "../persistence/mobile-database";

const HOME_SUMMARY_CACHE_KEY = "latest";
const HOME_SUMMARY_CACHE_SCHEMA_VERSION = 1;

const memoryHomeSummaryCache = new Map<EnvironmentId, HomeSummaryResponse>();

const cachedHomeSummaryResultAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom(
      Effect.gen(function* () {
        const database = yield* MobileDatabase.MobileDatabase;
        const [raw, nowMs] = yield* Effect.all([
          database.loadCache(environmentId, "home-summary", HOME_SUMMARY_CACHE_KEY),
          Clock.currentTimeMillis,
        ]);
        return Option.match(raw, {
          onNone: () => null,
          onSome: (payload) => parseCachedHomeSummary(payload, nowMs),
        });
      }).pipe(Effect.orElseSucceed(() => null)),
    )
    .pipe(Atom.keepAlive, Atom.withLabel(`mobile:home-summary-cache:${environmentId}`)),
);

export const homeSummaryCacheReadAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => !AsyncResult.isInitial(get(cachedHomeSummaryResultAtom(environmentId)))).pipe(
    Atom.withLabel(`mobile:home-summary-cache-read:${environmentId}`),
  ),
);

export const cachedHomeSummaryValueAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    AsyncResult.getOrElse(get(cachedHomeSummaryResultAtom(environmentId)), () => null),
  ).pipe(Atom.withLabel(`mobile:home-summary-cache-value:${environmentId}`)),
);

export const persistHomeSummaryCacheAtom = connectionAtomRuntime
  .fn((input: { readonly environmentId: EnvironmentId; readonly summary: HomeSummaryResponse }) =>
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const database = yield* MobileDatabase.MobileDatabase;
      const payload = serializeCachedHomeSummary(input.summary, nowMs);
      if (payload === null) {
        memoryHomeSummaryCache.delete(input.environmentId);
        yield* database.removeCache(input.environmentId, "home-summary", HOME_SUMMARY_CACHE_KEY);
        return;
      }
      memoryHomeSummaryCache.set(input.environmentId, input.summary);
      yield* database.saveCache(
        input.environmentId,
        "home-summary",
        HOME_SUMMARY_CACHE_KEY,
        HOME_SUMMARY_CACHE_SCHEMA_VERSION,
        payload,
      );
    }).pipe(Effect.ignore),
  )
  .pipe(Atom.withLabel("mobile:home-summary-cache:persist"));

export function readMemoryHomeSummary(environmentId: EnvironmentId): HomeSummaryResponse | null {
  return memoryHomeSummaryCache.get(environmentId) ?? null;
}
