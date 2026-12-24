import { createPowerSession } from "@t3tools/client-runtime/cartridges";
import { dictationTrace } from "@t3tools/client-runtime/voice-input";
import * as Application from "expo-application";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { AppState } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import { isAppForeground, subscribeAppState } from "../../lib/appState";
import { writeFileAtomically } from "../../lib/atomic-file";
import { powerCounts } from "../../lib/powerCounts";
import { appAtomRegistry } from "../../state/atom-registry";
import { workspaceConnections } from "../../state/workspace";
import { phoneTelemetry } from "./telemetryUploads";

async function sessionFile() {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, "telemetry-session.json");
}

let session: ReturnType<typeof createPowerSession> | undefined;

/** How long the app ran on after it was left, and what for. */
export function recordBackgroundTime(seconds: number, work: ReadonlyArray<string>): void {
  session?.backgroundTime(seconds, work);
}

/** Follows each environment's connection for as long as the app runs. Ids stay on the phone. */
function followConnections(current: NonNullable<typeof session>): () => void {
  const followed = new Map<string, () => void>();
  const stop = appAtomRegistry.subscribe(
    workspaceConnections.environmentsAtom,
    (environments) => {
      for (const { environmentId } of environments) {
        if (followed.has(environmentId)) continue;
        const unfollow = appAtomRegistry.subscribe(
          environmentCatalog.stateAtom(environmentId),
          (result) => {
            const state = Option.getOrNull(AsyncResult.value(result));
            if (state === null) return;
            const { phase, generation, confirmedResumes, lastFailure } = state;
            const failure = lastFailure?.reason;
            current.connection(environmentId, { phase, generation, confirmedResumes, failure });
          },
          { immediate: true },
        );
        followed.set(environmentId, unfollow);
      }
    },
    { immediate: true },
  );
  return () => {
    stop();
    for (const unfollow of followed.values()) unfollow();
  };
}

function start(saved: string | null, uploads: NonNullable<ReturnType<typeof phoneTelemetry>>) {
  // One write at a time, or an older state could land last.
  let writing = Promise.resolve();
  const current = createPowerSession({
    build: Application.nativeBuildVersion ?? "dev",
    saved,
    now: Date.now,
    save: (contents) => {
      writing = writing
        .then(async () => writeFileAtomically(await sessionFile(), contents))
        .catch(() => {});
    },
    send: (summary) => uploads.add("power", summary),
  });
  session = current;
  let counted = { ...powerCounts };
  let lastDictation = dictationTrace.getSnapshot().at(-1)?.id ?? 0;
  const update = () => {
    if (isAppForeground()) return current.returned();
    for (const counter of ["socketsOpened", "charsIn", "charsOut", "webViews"] as const) {
      current.count(counter, powerCounts[counter] - counted[counter]);
    }
    counted = { ...powerCounts };
    current.left();
  };
  update();
  const warning = AppState.addEventListener("memoryWarning", () => current.count("memoryWarnings"));
  const stops = [
    subscribeAppState(update),
    () => warning.remove(),
    dictationTrace.subscribe(() => {
      const latest = dictationTrace.getSnapshot().at(-1)?.id ?? 0;
      current.count("dictations", Math.max(0, latest - lastDictation));
      lastDictation = latest;
    }),
    followConnections(current),
  ];
  return () => {
    session = undefined;
    for (const stop of stops) stop();
  };
}

/** Counts what costs power, and sends one summary an hour at most. */
export function startPowerTelemetryReporter(): () => void {
  const uploads = phoneTelemetry();
  if (!uploads) return () => {};
  let stop: () => void = () => {};
  let stopped = false;
  void sessionFile()
    .then((file) => (file.exists ? file.text() : null))
    .catch(() => null)
    .then((saved) => {
      if (!stopped) stop = start(saved, uploads);
    });
  return () => {
    stopped = true;
    stop();
  };
}
