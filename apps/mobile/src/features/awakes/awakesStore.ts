import {
  createAwakesEnvironmentCommands,
  filterActiveAwakes,
  hasWaitingWake,
  threadAwakesMaxAgeMs,
} from "@t3tools/client-runtime/cartridges";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/models";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { AwakesListResponse, AwakesWatchRecord } from "@t3tools/contracts/awakes";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { useAtomValue } from "@effect/atom-react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { createPolledResource, type PolledState } from "../../state/polled-resource";
import { environmentThreadShells } from "../../state/threads";

const NO_WATCHES: ReadonlyArray<AwakesWatchRecord> = [];
const NO_AWAKES = Atom.make<PolledState<AwakesListResponse>>({ value: null, error: null });
const QUIET = { reportFailure: false, reportDefect: false } as const;

export const awakesCommands = createAwakesEnvironmentCommands(connectionAtomRuntime);

const environmentAwakes = createPolledResource({
  label: "mobile:environment-awakes",
  intervalMs: 30_000,
  freshMs: 30_000,
  environmentId: EnvironmentId.make,
  read: (key) =>
    runAtomCommand(
      appAtomRegistry,
      awakesCommands.list,
      { environmentId: EnvironmentId.make(key), input: {} },
      QUIET,
    ),
});

/** Whether the thread's agent may be running a tool. It turning true or false reads the watches. */
const threadBusyAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const shell = get(environmentThreadShells.quietThreadShellAtom(parseThreadKey(key)));
    return threadRuntimeIsActive(shell?.runtime) || (shell?.pendingBackgroundTasks.length ?? 0) > 0;
  }).pipe(Atom.withLabel(`mobile:thread-awakes-busy:${key}`)),
);

const threadAwakes = createPolledResource({
  label: "mobile:thread-awakes",
  intervalMs: 15_000,
  rereadOn: threadBusyAtom,
  maxAgeMs: (key, response: AwakesListResponse | null) =>
    threadAwakesMaxAgeMs({ response, threadBusy: appAtomRegistry.get(threadBusyAtom(key)) }),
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

/** Shows what a command returned at once, before the next read. */
export function applyAwakeUpdate(threadRef: ScopedThreadRef, watch: AwakesWatchRecord): void {
  const replace = (response: AwakesListResponse): AwakesListResponse => {
    const watches = response.watches.map((other) => (other.id === watch.id ? watch : other));
    return { ...response, watches, activeCount: filterActiveAwakes(watches).length };
  };
  threadAwakes.update(threadKey(threadRef), replace);
  environmentAwakes.update(threadRef.environmentId, replace);
}

/**
 * A held-back wake over a running watch. Polls the thread's environment while a visible row reads
 * it, and changes only when the answer does, so a poll re-renders no other row.
 */
export const threadAwakesMarkAtom = Atom.family((key: string) => {
  const { environmentId, threadId } = parseThreadKey(key);
  return Atom.make((get): "waiting" | "active" | null => {
    get.mount(environmentAwakes.pollAtom(environmentId));
    const watches =
      get(environmentAwakes.stateAtom(environmentId)).value?.watches.filter(
        (watch) => watch.threadId === threadId,
      ) ?? NO_WATCHES;
    if (watches.some(hasWaitingWake)) return "waiting";
    return watches.some((watch) => watch.status === "active") ? "active" : null;
  }).pipe(Atom.withLabel(`mobile:thread-awakes-mark:${key}`));
});
