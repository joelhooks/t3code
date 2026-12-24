import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as AwakesStore from "./AwakesStore.ts";
import { isAwakesEnabled } from "./gate.ts";

/** Changes kept for the publisher, which starts to listen after the first ones. */
const CHANGES = 256;

/**
 * Threads in which a wake waits for a person, for their phone to say so. A thread alerts once: from
 * the first such wake until none waits for a person any more. That is on record, since a wake can
 * wait through many restarts, and each one publishes afresh what still waits.
 */
export class WakeAlerts extends Context.Service<
  WakeAlerts,
  {
    /** Notes whether any of the thread's wakes waits for a person now. */
    readonly note: (threadId: ThreadId, waits: boolean) => Effect.Effect<void>;
    readonly get: (threadId: ThreadId) => Effect.Effect<AwakesStore.WakeAlert | undefined>;
    readonly all: Effect.Effect<ReadonlyArray<AwakesStore.WakeAlert>>;
    /** Notes that a destination has this alert, so that it never gets it again. */
    readonly sent: (alert: AwakesStore.WakeAlert, destination: string) => Effect.Effect<void>;
    /** Threads whose alert began or ended. */
    readonly changes: Stream.Stream<ThreadId>;
  }
>()("t3/awakes/WakeAlerts") {}

const make = Effect.gen(function* () {
  const store = yield* AwakesStore.AwakesStore;
  const changed = yield* PubSub.sliding<ThreadId>({ capacity: CHANGES, replay: CHANGES });
  const lock = yield* Semaphore.make(1);
  // An alert that cannot be saved still goes out; at worst a restart repeats it.
  const alerts = yield* store.loadAlerts.pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not read which threads had alerted", { cause }).pipe(Effect.as([])),
    ),
    Effect.map((saved) => new Map(saved.map((alert) => [alert.threadId, alert]))),
    Effect.cached,
  );

  const note: WakeAlerts["Service"]["note"] = Effect.fnUntraced(function* (threadId, waits) {
    const known = yield* alerts;
    if (known.has(threadId) === waits) return;
    if (waits) {
      const alert = { threadId, since: yield* Clock.currentTimeMillis, sentTo: [] };
      known.set(threadId, alert);
      yield* store.saveAlert(alert).pipe(Effect.ignore({ log: "Warn" }));
    } else {
      known.delete(threadId);
      yield* store.removeAlert(threadId).pipe(Effect.ignore({ log: "Warn" }));
    }
    yield* PubSub.publish(changed, threadId);
  }, lock.withPermits(1));

  const sent: WakeAlerts["Service"]["sent"] = Effect.fnUntraced(function* (alert, destination) {
    const known = yield* alerts;
    const current = known.get(alert.threadId);
    if (current?.since !== alert.since || current.sentTo.includes(destination)) return;
    const next = { ...current, sentTo: [...current.sentTo, destination] };
    known.set(alert.threadId, next);
    yield* store.saveAlert(next).pipe(Effect.ignore({ log: "Warn" }));
  }, lock.withPermits(1));

  return WakeAlerts.of({
    note,
    // Switched off, no watch runs, and nothing here can be run or dropped.
    get: Effect.fnUntraced(function* (threadId) {
      return isAwakesEnabled() ? (yield* alerts).get(threadId) : undefined;
    }),
    all: Effect.suspend(() =>
      isAwakesEnabled() ? Effect.map(alerts, (known) => [...known.values()]) : Effect.succeed([]),
    ),
    sent,
    changes: Stream.fromPubSub(changed),
  });
});

/** Without its store, so a test can keep it in memory. */
export const layerWithoutStore = Layer.effect(WakeAlerts, make);

export const layer = layerWithoutStore.pipe(Layer.provide(AwakesStore.layer));
