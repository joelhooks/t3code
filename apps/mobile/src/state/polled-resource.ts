import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useAtomMount, useAtomValue } from "@effect/atom-react";

import { isAppActive, subscribeAppActive } from "../lib/appState";
import { appAtomRegistry } from "./atom-registry";
import { pollWhileActive } from "./poll-while-active";
import { environmentPresentations } from "./presentation";

export interface PolledState<A> {
  /** The last value read, kept through later failures. */
  readonly value: A | null;
  /** Why the latest read failed, or null once one succeeds. */
  readonly error: unknown;
}

const EMPTY: PolledState<never> = { value: null, error: null };
const IDLE_TTL_MS = 10 * 60_000;
const CACHE_REFRESH_MS = 5 * 60_000;
const NO_STATE = Atom.make<PolledState<never>>(EMPTY);
const NO_POLL = Atom.make(undefined);

function samePolledValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

/**
 * An endpoint without a push channel, polled once per key however many components show it. It
 * reads on mount, on reconnect, when the app returns to the foreground, and on the interval, only
 * while the app is active.
 */
export function createPolledResource<A, E>(options: {
  readonly label: string;
  /** Longer than a read can take: a newer read discards the one before it. */
  readonly intervalMs: number;
  /** Showing it again within this time keeps the last read. Unset, it reads each time it shows. */
  readonly freshMs?: number;
  /** Checked every interval: how old the last read may be before another. The interval if unset. */
  readonly maxAgeMs?: (key: string, value: A | null) => number;
  /** Reads at once when this changes, for an event that says the value may have. */
  readonly rereadOn?: (key: string) => Atom.Atom<unknown>;
  readonly environmentId: (key: string) => EnvironmentId;
  readonly read: (key: string) => Promise<AtomCommandResult<A, E>>;
  readonly onValue?: (key: string, value: A) => void;
}) {
  const latestRead = new Map<string, number>();
  const lastPersistedAt = new Map<string, number>();
  const lastReadAt = new Map<string, number>();
  const supersedeReads = (key: string) => {
    const read = (latestRead.get(key) ?? 0) + 1;
    latestRead.set(key, read);
    return read;
  };
  const stateAtom = Atom.family((key: string) =>
    Atom.make<PolledState<A>>(EMPTY).pipe(
      Atom.setIdleTTL(IDLE_TTL_MS),
      Atom.withLabel(`${options.label}:${key}`),
    ),
  );
  const refresh = async (key: string): Promise<void> => {
    const read = supersedeReads(key);
    lastReadAt.set(key, Date.now());
    const result = await options.read(key);
    if (latestRead.get(key) !== read) return;
    if (result._tag === "Failure") lastReadAt.delete(key);
    if (isAtomCommandInterrupted(result)) return;
    if (result._tag === "Success") {
      const current = appAtomRegistry.get(stateAtom(key));
      const now = Date.now();
      if (
        current.error === null &&
        current.value !== null &&
        samePolledValue(current.value, result.value)
      ) {
        if (now - (lastPersistedAt.get(key) ?? 0) >= CACHE_REFRESH_MS) {
          lastPersistedAt.set(key, now);
          options.onValue?.(key, result.value);
        }
        return;
      }
      lastPersistedAt.set(key, now);
      appAtomRegistry.set(stateAtom(key), { value: result.value, error: null });
      options.onValue?.(key, result.value);
      return;
    }
    const { value } = appAtomRegistry.get(stateAtom(key));
    appAtomRegistry.set(stateAtom(key), { value, error: squashAtomCommandFailure(result) });
  };
  const pollAtom = Atom.family((key: string) =>
    Atom.make((get) => {
      if (
        get(environmentPresentations.connectionPhaseAtom(options.environmentId(key))) !==
        "connected"
      )
        return;
      if (options.rereadOn) get(options.rereadOn(key));
      const { maxAgeMs } = options;
      get.addFinalizer(
        pollWhileActive({
          intervalMs: options.intervalMs,
          freshMs: options.freshMs ?? 0,
          ...(maxAgeMs && {
            maxAgeMs: () => maxAgeMs(key, appAtomRegistry.get(stateAtom(key)).value),
          }),
          lastReadAt: () => lastReadAt.get(key) ?? null,
          read: () => void refresh(key),
          isActive: isAppActive,
          subscribeActive: subscribeAppActive,
        }),
      );
    }).pipe(Atom.withLabel(`${options.label}:poll:${key}`)),
  );
  return {
    stateAtom,
    pollAtom,
    refresh,
    /** Applies a mutation's outcome now; a read already in flight can no longer undo it. */
    update: (key: string, change: (value: A) => A) => {
      supersedeReads(key);
      const state = appAtomRegistry.get(stateAtom(key));
      if (state.value === null) return;
      appAtomRegistry.set(stateAtom(key), { ...state, value: change(state.value) });
    },
    /** Reads the shared state, polling only while `visible`. */
    usePolled: (key: string | null, visible: boolean): PolledState<A> => {
      useAtomMount(key !== null && visible ? pollAtom(key) : NO_POLL);
      return useAtomValue(key === null ? NO_STATE : stateAtom(key));
    },
  };
}
