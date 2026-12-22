import {
  createDecisionInboxEnvironmentCommands,
  parseCachedDecisionInbox,
  serializeCachedDecisionInbox,
  type DecisionAnswerDraft,
} from "@t3tools/client-runtime/cartridges";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, type DecisionInboxListResponse } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import * as MobileDatabase from "../../persistence/mobile-database";
import { appAtomRegistry } from "../../state/atom-registry";
import { createPolledResource, type PolledState } from "../../state/polled-resource";

const CACHE_KEY = "latest";
const CACHE_SCHEMA_VERSION = 1;

export const decisionInboxCommands = createDecisionInboxEnvironmentCommands(connectionAtomRuntime);

// Shown until the first read lands, so the Home thread opens with its tabs already in place.
const cachedInboxAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom(
      Effect.gen(function* () {
        const database = yield* MobileDatabase.MobileDatabase;
        const raw = yield* database.loadCache(environmentId, "decision-inbox", CACHE_KEY);
        return parseCachedDecisionInbox(Option.getOrNull(raw), yield* Clock.currentTimeMillis);
      }).pipe(Effect.orElseSucceed(() => null)),
    )
    .pipe(Atom.keepAlive, Atom.withLabel(`mobile:decision-inbox-cache:${environmentId}`)),
);
const NO_CACHED_INBOX = Atom.make(AsyncResult.success<DecisionInboxListResponse | null>(null));

const persistInboxAtom = connectionAtomRuntime
  .fn(
    (input: {
      readonly environmentId: EnvironmentId;
      readonly response: DecisionInboxListResponse;
    }) =>
      Effect.gen(function* () {
        const database = yield* MobileDatabase.MobileDatabase;
        const payload = serializeCachedDecisionInbox(
          input.response,
          yield* Clock.currentTimeMillis,
        );
        yield* payload === null
          ? database.removeCache(input.environmentId, "decision-inbox", CACHE_KEY)
          : database.saveCache(
              input.environmentId,
              "decision-inbox",
              CACHE_KEY,
              CACHE_SCHEMA_VERSION,
              payload,
            );
      }).pipe(Effect.ignore),
  )
  .pipe(Atom.withLabel("mobile:decision-inbox-cache:persist"));

export const decisionInbox = createPolledResource({
  label: "mobile:decision-inbox",
  intervalMs: 30_000,
  environmentId: EnvironmentId.make,
  read: (key) =>
    runAtomCommand(
      appAtomRegistry,
      decisionInboxCommands.list,
      { environmentId: EnvironmentId.make(key), input: undefined },
      { reportFailure: false, reportDefect: false },
    ),
  onValue: (key, response) =>
    appAtomRegistry.set(persistInboxAtom, { environmentId: EnvironmentId.make(key), response }),
});

export function useDecisionInbox(
  environmentId: EnvironmentId | null,
  visible: boolean,
): PolledState<DecisionInboxListResponse> {
  const live = decisionInbox.usePolled(environmentId, visible);
  const cached = useAtomValue(
    environmentId === null ? NO_CACHED_INBOX : cachedInboxAtom(environmentId),
  );
  return live.value !== null ? live : { ...live, value: AsyncResult.getOrElse(cached, () => null) };
}

/** Unsent answers. Kept outside the view so asking Home about an item does not lose its picks. */
export const decisionDraftsAtom = Atom.make<Readonly<Record<string, DecisionAnswerDraft>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:decision-inbox-drafts"),
);

export function setDecisionDraft(key: string, draft: DecisionAnswerDraft): void {
  appAtomRegistry.set(decisionDraftsAtom, {
    ...appAtomRegistry.get(decisionDraftsAtom),
    [key]: draft,
  });
}

export function clearDecisionDraft(key: string): void {
  const { [key]: _cleared, ...rest } = appAtomRegistry.get(decisionDraftsAtom);
  appAtomRegistry.set(decisionDraftsAtom, rest);
}

type HomeThreadTab = "chat" | "inbox";

/** Set before opening the Home thread to choose its tab; a thread left for a while opens on chat. */
export const homeThreadTabAtom = Atom.family((threadKey: string) =>
  Atom.make<HomeThreadTab>("chat").pipe(
    Atom.setIdleTTL(10_000),
    Atom.withLabel(`mobile:home-thread-tab:${threadKey}`),
  ),
);

export function setHomeThreadTab(threadKey: string, tab: HomeThreadTab): void {
  appAtomRegistry.set(homeThreadTabAtom(threadKey), tab);
}
