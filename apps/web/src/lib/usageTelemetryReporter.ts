import { recordThreadOpen, startUsageTelemetry } from "@t3tools/client-runtime/cartridges";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { isElectron } from "../env";
import type { AppRouter } from "../router";
import { readHomeThreadId } from "./homeThread";
import { ratcodeConfig } from "./ratcodeConfig";

export function startUsageTelemetryReporter(
  router: AppRouter,
  readThread: (router: AppRouter) => ScopedThreadRef | null,
) {
  const { telemetryUrl, telemetryToken } = ratcodeConfig();
  if (!telemetryUrl) return;
  startUsageTelemetry(
    {
      url: telemetryUrl,
      token: telemetryToken,
      surface: isElectron ? "desktop" : "web",
      deviceClass: "desktop",
      homeThreadId: readHomeThreadId,
    },
    (active) => {
      const onVisibility = () => {
        if (!document.hidden) active();
      };
      document.addEventListener("visibilitychange", onVisibility);
      return () => document.removeEventListener("visibilitychange", onVisibility);
    },
  );
  let last: string | null = null;
  const opened = () => {
    const ref = readThread(router);
    const key = ref && scopedThreadKey(ref);
    if (ref && key !== last) recordThreadOpen(ref);
    last = key;
  };
  router.subscribe("onResolved", opened);
  opened();
}
