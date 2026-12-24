import { startUsageTelemetry } from "@t3tools/client-runtime/cartridges";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Device from "expo-device";
import { Platform } from "react-native";
import { subscribeAppActive } from "../../lib/appState";
import { rootNavigationRef } from "../../lib/rootNavigation";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { resolveCloudPublicConfig } from "../cloud/publicConfig";
import { mobileHomeThreadId } from "../threads/homeThread";
import { phoneTelemetry } from "./telemetryUploads";
import { readNavigationBreadcrumb } from "./uxNavigationTelemetry";

export function startUsageTelemetryReporter() {
  const { url } = resolveCloudPublicConfig().agentAwareness;
  const uploads = phoneTelemetry();
  if (!url || !uploads) return () => {};
  return startUsageTelemetry(
    {
      url,
      uploads,
      surface: Platform.OS === "ios" ? "ios" : "android",
      deviceClass: Device.deviceType === Device.DeviceType.TABLET ? "tablet" : "phone",
      homeThreadId: () => {
        const prefs = appAtomRegistry.get(mobilePreferencesAtom);
        return mobileHomeThreadId(
          AsyncResult.isSuccess(prefs) ? prefs.value.homeThreadId : undefined,
        );
      },
      foregroundState: () => {
        try {
          if (!rootNavigationRef.isReady()) return undefined;
          return readNavigationBreadcrumb(rootNavigationRef.getRootState());
        } catch {
          return undefined;
        }
      },
    },
    subscribeAppActive,
  );
}
