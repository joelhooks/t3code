import {
  createAwakesEnvironmentCommands,
  filterActiveAwakes,
} from "@t3tools/client-runtime/cartridges";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  type AwakesListResponse,
  type AwakesWatchRecord,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { createPolledResource, type PolledState } from "../../state/polled-resource";

const NO_WATCHES: ReadonlyArray<AwakesWatchRecord> = [];
const NO_AWAKES = Atom.make<PolledState<AwakesListResponse>>({ value: null, error: null });
const QUIET = { reportFailure: false, reportDefect: false } as const;

export const awakesCommands = createAwakesEnvironmentCommands(connectionAtomRuntime);

const environmentAwakes = createPolledResource({
  label: "mobile:environment-awakes",
  intervalMs: 30_000,
  environmentId: EnvironmentId.make,
  read: (key) =>
    runAtomCommand(
      appAtomRegistry,
      awakesCommands.list,
      { environmentId: EnvironmentId.make(key), input: {} },
      QUIET,
    ),
});

const threadAwakes = createPolledResource({
  label: "mobile:thread-awakes",
  intervalMs: 15_000,
  environmentId: (key) => parseThreadKey(key).environmentId,
  read: (key) => {
    const { environmentId, threadId } = parseThreadKey(key);
    return runAtomCommand(
      appAtomRegistry,
      awakesCommands.list,
      { environmentId, input: { threadId, includeCompleted: true } },
      QUIET,
    );
  },
});

/** The thread's active and recently finished watches. */
export function useThreadAwakes(
  threadRef: ScopedThreadRef | null,
  visible: boolean,
): ReadonlyArray<AwakesWatchRecord> {
  const { value } = threadAwakes.usePolled(threadRef && threadKey(threadRef), visible);
  return value?.watches ?? NO_WATCHES;
}

const listsWatches = (state: PolledState<AwakesListResponse>) =>
  (state.value?.watches.length ?? 0) > 0;

/** Reads what the thread's pill polls, without re-rendering as the watches change. */
export function useThreadHasAwakes(threadRef: ScopedThreadRef | null): boolean {
  return useAtomValue(
    threadRef === null ? NO_AWAKES : threadAwakes.stateAtom(threadKey(threadRef)),
    listsWatches,
  );
}

export function refreshThreadAwakes(threadRef: ScopedThreadRef): void {
  void threadAwakes.refresh(threadKey(threadRef));
  void environmentAwakes.refresh(threadRef.environmentId);
}

export function applyFinishedAwake(threadRef: ScopedThreadRef, watch: AwakesWatchRecord): void {
  const replace = (response: AwakesListResponse): AwakesListResponse => {
    const watches = response.watches.map((other) => (other.id === watch.id ? watch : other));
    return { ...response, watches, activeCount: filterActiveAwakes(watches).length };
  };
  threadAwakes.update(threadKey(threadRef), replace);
  environmentAwakes.update(threadRef.environmentId, replace);
}

/**
 * Polls the thread's environment while a visible row reads it, and changes only when the answer
 * does, so a poll re-renders no other row.
 */
export const threadHasActiveAwakesAtom = Atom.family((key: string) => {
  const { environmentId, threadId } = parseThreadKey(key);
  return Atom.make((get) => {
    get.mount(environmentAwakes.pollAtom(environmentId));
    return (
      get(environmentAwakes.stateAtom(environmentId)).value?.watches.some(
        (watch) => watch.threadId === threadId && watch.status === "active",
      ) === true
    );
  }).pipe(Atom.withLabel(`mobile:thread-has-awakes:${key}`));
});
