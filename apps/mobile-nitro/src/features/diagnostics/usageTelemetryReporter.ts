import { startUsageTelemetry } from "@t3tools/client-runtime/cartridges";
import { useLayoutEffect } from "react";
import { useRootContext } from "nitro-ui-renderer";
import { platformFetch } from "../../platform/globals.ts";
import { Platform } from "nitro-ui-core";
import { resolveCloudPublicConfig } from "../../cloud/publicConfig.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { t3Platform } from "../../platform/native.ts";
import { readPreferences } from "../../state/preferences.ts";
import { mobileHomeThreadId } from "../home/homeThread.ts";

export function useUsageTelemetryReporter() {
  const controller = useRootContext();
  useLayoutEffect(() => {
    const {
      agentAwareness: { url, token },
    } = resolveCloudPublicConfig();
    if (!url) return;
    const { width, height } = controller.view.getFrame();
    const app = t3Platform().getAppBuild();
    return startUsageTelemetry(
      {
        url: `${url}/v1/mobile/telemetry`,
        token,
        fetch: platformFetch,
        surface: Platform.OS === "ios" ? "ios" : "android",
        deviceClass: Math.min(width, height) >= 600 ? "tablet" : "phone",
        appVersion: app.version || "dev",
        build:
          t3Platform()
            .appVersion()
            .match(/\(([^()]+)\)$/u)?.[1] ?? "dev",
        homeThreadId: () => mobileHomeThreadId(readPreferences().homeThreadId),
      },
      (active) =>
        onAppStateChange((state) => {
          if (state === "active") active();
        }),
    );
  }, [controller]);
}
