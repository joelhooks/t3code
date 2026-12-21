import { startUsageTelemetry } from "@t3tools/client-runtime/cartridges";
import { AsyncResult } from "effect/reactivity";
import * as Application from "expo-application";
import * as Device from "expo-device";
import { Platform } from "react-native";
import { subscribeAppActive } from "../../lib/appState";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { resolveCloudPublicConfig } from "../cloud/publicConfig";
import { mobileHomeThreadId } from "../threads/homeThread";

export function startUsageTelemetryReporter() {
  const { url, token } = resolveCloudPublicConfig().agentAwareness;
  if (!url) return () => {};
  return startUsageTelemetry(
    {
      url: `${url}/v1/mobile/telemetry`,
      token,
      surface: Platform.OS === "ios" ? "ios" : "android",
      deviceClass: Device.deviceType === Device.DeviceType.TABLET ? "tablet" : "phone",
      appVersion: Application.nativeApplicationVersion ?? "dev",
      build: Application.nativeBuildVersion ?? "dev",
      homeThreadId: () => {
        const prefs = appAtomRegistry.get(mobilePreferencesAtom);
        return mobileHomeThreadId(
          AsyncResult.isSuccess(prefs) ? prefs.value.homeThreadId : undefined,
        );
      },
    },
    subscribeAppActive,
  );
}
