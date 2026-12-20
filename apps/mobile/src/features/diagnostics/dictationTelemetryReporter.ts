import * as Application from "expo-application";
import { dictationTrace, type DictationRun } from "@t3tools/client-runtime/voice-input";

import { resolveCloudPublicConfig } from "../cloud/publicConfig";

const MAX_PENDING = 50;

let started = false;
let lastSentId = 0;
let flushing = false;
let pending: DictationRun[] = [];

async function flush(url: string, token: string | null) {
  if (flushing || pending.length === 0) return;
  flushing = true;
  const batch = pending.slice(0, MAX_PENDING);
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3_000);
    try {
      const response = await fetch(`${url}/v1/mobile/telemetry`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          kind: "dictation",
          appVersion: Application.nativeApplicationVersion ?? "dev",
          build: Application.nativeBuildVersion ?? "dev",
          events: batch,
        }),
        signal: controller.signal,
      });
      if (response.ok) {
        pending = pending.slice(batch.length);
      }
    } finally {
      clearTimeout(timeout);
    }
  } catch {
    // Offline or off-tailnet; keep buffered in memory until the next run.
  } finally {
    flushing = false;
  }
}

export function startDictationTelemetryReporter() {
  if (started) return;
  const { url, token } = resolveCloudPublicConfig().agentAwareness;
  if (!url) return;
  started = true;
  dictationTrace.subscribe(() => {
    const fresh = dictationTrace.getSnapshot().filter((run) => run.id > lastSentId);
    if (fresh.length === 0) return;
    lastSentId = fresh.at(-1)!.id;
    pending = [...pending, ...fresh].slice(-MAX_PENDING);
    void flush(url, token);
  });
}
