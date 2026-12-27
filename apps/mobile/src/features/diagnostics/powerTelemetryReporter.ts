import {
  createPowerSession,
  phoneReport,
  type TelemetryUploads,
} from "@t3tools/client-runtime/cartridges";
import { takeReceived } from "@t3tools/client-runtime/state/received-counts";
import { requestCounts } from "@t3tools/client-runtime/state/request-counts";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { dictationTrace } from "@t3tools/client-runtime/voice-input";
import * as Application from "expo-application";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Device from "expo-device";
import { AppState, Platform } from "react-native";

import { setUiSession } from "./uiTapCounts";
import { environmentCatalog } from "../../connection/catalog";
import { isAppForeground, subscribeAppState } from "../../lib/appState";
import { writeFileAtomically } from "../../lib/atomic-file";
import { powerCounts } from "../../lib/powerCounts";
import { loadPowerModule } from "../../native/power";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadShells } from "../../state/threads";
import { workspaceConnections } from "../../state/workspace";
import { heldVoiceSession } from "../voice-input/heldVoiceSession";
import { phoneTelemetry } from "./telemetryUploads";

async function sessionFile() {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, "telemetry-session.json");
}

const device = `${Platform.OS}-${Device.deviceType === Device.DeviceType.TABLET ? "tablet" : "phone"}`;

let session: ReturnType<typeof createPowerSession> | undefined;

/** How long the app ran on after it was left, and what for. */
export function recordBackgroundTime(seconds: number, work: ReadonlyArray<string>): void {
  session?.backgroundTime(seconds, work);
}

/** "1", "2" and so on, the same from start to start until a server is added or removed. */
function serverNumber(): (environmentId: string) => string {
  const ids = appAtomRegistry
    .get(workspaceConnections.environmentsAtom)
    .map(({ environmentId }) => String(environmentId))
    .sort();
  return (environmentId) => {
    const position = ids.indexOf(environmentId);
    return position < 0 ? "other" : String(position + 1);
  };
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

type Native = NonNullable<Awaited<ReturnType<typeof loadPowerModule>>>;

/** iOS hands each report over once, so the native side lets go of one only when it is on our disk. */
async function collectReports(native: Native, uploads: TelemetryUploads): Promise<void> {
  const reports = await native.reports();
  if (reports.length === 0) return;
  for (const report of reports) {
    const event = phoneReport(report);
    if (event) uploads.add("power", { ...event, device });
  }
  if (!(await uploads.saved())) return;
  await native.removeReports(reports.flatMap(({ id }) => (typeof id === "string" ? [id] : [])));
}

function start(input: {
  readonly saved: string | null;
  readonly uploads: TelemetryUploads;
  readonly native: Native | null;
  readonly process: number | undefined;
}) {
  const { native, uploads } = input;
  // One write at a time, or an older state could land last.
  let writing = Promise.resolve();
  const current = createPowerSession({
    device,
    build: Application.nativeBuildVersion ?? "dev",
    process: input.process,
    saved: input.saved,
    now: Date.now,
    save: (contents) => {
      writing = writing
        .then(async () => writeFileAtomically(await sessionFile(), contents))
        .catch(() => {});
    },
    send: (summary) => uploads.add("power", summary),
  });
  session = current;
  setUiSession(current);
  let counted = { ...powerCounts };
  let requested: ReadonlyMap<string, number> = new Map(requestCounts);
  takeReceived(serverNumber());
  const addCounts = () => {
    current.received(takeReceived(serverNumber(), powerCounts.charsIn - counted.charsIn));
    for (const counter of ["socketsOpened", "charsIn", "charsOut", "webViews"] as const) {
      current.count(counter, powerCounts[counter] - counted[counter]);
    }
    counted = { ...powerCounts };
    const more = [...requestCounts].map(
      ([name, times]) => [name, times - (requested.get(name) ?? 0)] as const,
    );
    requested = new Map(requestCounts);
    current.requests(Object.fromEntries(more.filter(([, times]) => times > 0)));
  };
  let lastDictation = dictationTrace.getSnapshot().at(-1)?.id ?? 0;
  // Into the queue like everything else: a hot phone needs no upload of its own.
  const addHeat = (report: ReturnType<typeof current.heat>) => {
    if (report === null) return;
    const phase = heldVoiceSession()?.getSnapshot().state.phase ?? "idle";
    uploads.add("power", {
      ...report,
      dictating: phase !== "idle" && phase !== "error",
      agentsWorking: appAtomRegistry
        .get(environmentThreadShells.threadShellsAtom)
        .filter(isThreadWorking).length,
    });
  };
  // One at a time, so readings and reports keep their order.
  let asking = Promise.resolve();
  const ask = () => {
    if (native === null) return;
    const asked = current.asking();
    asking = asking
      .then(async () => {
        addHeat(current.power(await native.snapshot(), asked));
        await collectReports(native, uploads);
      })
      .catch(() => {});
  };
  let onScreen: boolean | null = null;
  const update = () => {
    // Control Center and banners change the state too, without anyone leaving.
    if (onScreen === isAppForeground()) return;
    onScreen = isAppForeground();
    if (onScreen) {
      current.returned();
      return ask();
    }
    addCounts();
    current.left();
    ask();
  };
  update();
  const warning = AppState.addEventListener("memoryWarning", () => current.count("memoryWarnings"));
  const hot = native?.addListener("heat", ({ state }) => {
    addCounts();
    addHeat(current.heat(state));
  });
  const stops = [
    subscribeAppState(update),
    () => warning.remove(),
    () => hot?.remove(),
    dictationTrace.subscribe(() => {
      const latest = dictationTrace.getSnapshot().at(-1)?.id ?? 0;
      current.count("dictations", Math.max(0, latest - lastDictation));
      lastDictation = latest;
    }),
    followConnections(current),
  ];
  return () => {
    session = undefined;
    setUiSession(undefined);
    for (const stop of stops) stop();
  };
}

/** Counts what costs power, and sends one summary an hour at most. */
export function startPowerTelemetryReporter(): () => void {
  const uploads = phoneTelemetry();
  if (!uploads) return () => {};
  let stop: () => void = () => {};
  let stopped = false;
  const begin = async () => {
    const saved = await sessionFile()
      .then((file) => (file.exists ? file.text() : null))
      .catch(() => null);
    const native = await loadPowerModule().catch(() => null);
    await native?.start().catch(() => {});
    const process = await native?.snapshot().then(
      (snapshot) => snapshot.processStartedAt,
      () => undefined,
    );
    if (!stopped) stop = start({ saved, uploads, native, process });
  };
  void begin();
  return () => {
    stopped = true;
    stop();
  };
}
