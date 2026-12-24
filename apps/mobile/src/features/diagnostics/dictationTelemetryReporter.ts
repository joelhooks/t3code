import { dictationTrace } from "@t3tools/client-runtime/voice-input";

import { phoneTelemetry } from "./telemetryUploads";

let started = false;
let lastSentId = 0;

export function startDictationTelemetryReporter() {
  const uploads = phoneTelemetry();
  if (started || !uploads) return;
  started = true;
  dictationTrace.subscribe(() => {
    for (const run of dictationTrace.getSnapshot()) {
      if (run.id <= lastSentId) continue;
      lastSentId = run.id;
      uploads.add("dictation", run);
    }
  });
}
