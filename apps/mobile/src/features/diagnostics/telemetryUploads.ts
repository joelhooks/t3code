import { createTelemetryUploads, type TelemetryUploads } from "@t3tools/client-runtime/cartridges";
import * as Application from "expo-application";

import { isAppForeground, subscribeAppState } from "../../lib/appState";
import { writeFileAtomically } from "../../lib/atomic-file";
import { resolveCloudPublicConfig } from "../cloud/publicConfig";

async function waitingFile() {
  const { File, Paths } = await import("expo-file-system");
  return new File(Paths.document, "telemetry-waiting.json");
}

let uploads: TelemetryUploads | null | undefined;

/** One queue for all of the phone's telemetry; null without an address to send it to. */
export function phoneTelemetry(): TelemetryUploads | null {
  if (uploads !== undefined) return uploads;
  const { url, token } = resolveCloudPublicConfig().agentAwareness;
  if (!url) return (uploads = null);
  const created = createTelemetryUploads({
    url: `${url}/v1/mobile/telemetry`,
    token,
    appVersion: Application.nativeApplicationVersion ?? "dev",
    build: Application.nativeBuildVersion ?? "dev",
    store: {
      load: async () => {
        const file = await waitingFile();
        return file.exists ? await file.text() : null;
      },
      save: async (contents) => writeFileAtomically(await waitingFile(), contents),
    },
  });
  subscribeAppState(() => {
    if (!isAppForeground()) void created.leaving();
  });
  return (uploads = created);
}
