import { createHomeSummaryEnvironmentCommand } from "@t3tools/client-runtime/cartridges";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HomeSummaryResponse } from "@t3tools/contracts/forkHttpApi";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  cachedHomeSummaryValueAtom,
  persistHomeSummaryCacheAtom,
  readMemoryHomeSummary,
} from "../../state/home-summary-cache";
import { createPolledResource } from "../../state/polled-resource";

const NO_CACHED_HOME_SUMMARY_ATOM = Atom.make<HomeSummaryResponse | null>(null);

const homeSummaryCommand = createHomeSummaryEnvironmentCommand(connectionAtomRuntime);

const homeSummary = createPolledResource({
  label: "mobile:home-summary",
  intervalMs: 60_000,
  reuseFresh: true,
  environmentId: EnvironmentId.make,
  read: (key) =>
    runAtomCommand(
      appAtomRegistry,
      homeSummaryCommand,
      { environmentId: EnvironmentId.make(key), input: undefined },
      { reportFailure: false, reportDefect: false },
    ),
  onValue: (key, summary) =>
    appAtomRegistry.set(persistHomeSummaryCacheAtom, {
      environmentId: EnvironmentId.make(key),
      summary,
    }),
});

/** Every workspace tab keeps a thread list mounted; they share one read, made only for the shown one. */
export function useHomeSummary(
  environmentId: EnvironmentId | null,
  visible: boolean,
): HomeSummaryResponse | null {
  const { value } = homeSummary.usePolled(environmentId, visible);
  const persisted = useAtomValue(
    environmentId === null
      ? NO_CACHED_HOME_SUMMARY_ATOM
      : cachedHomeSummaryValueAtom(environmentId),
  );
  if (environmentId === null) return null;
  return value ?? readMemoryHomeSummary(environmentId) ?? persisted;
}
