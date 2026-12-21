import {
  normalizeHomeThreadVisualConfig,
  type HomeThreadVisualConfig,
} from "@t3tools/client-runtime/cartridges";

interface RatcodeConfig {
  readonly homeThreadId?: string;
  readonly homeThreadLabel?: string;
  readonly homeThreadIconSvgPath?: string;
  readonly homeThreadIconViewBox?: string;
  readonly homeThreadIconFillRule?: "evenodd" | "nonzero";
  readonly telemetryUrl?: string;
  readonly telemetryToken?: string;
}

export function ratcodeConfig(): {
  readonly homeThreadId: string | undefined;
  readonly homeThread: HomeThreadVisualConfig;
  readonly telemetryUrl: string | undefined;
  readonly telemetryToken: string | undefined;
} {
  const config = (globalThis as { __RATCODE_CONFIG__?: RatcodeConfig }).__RATCODE_CONFIG__;
  const homeThreadId = config?.homeThreadId?.trim() || import.meta.env.VITE_T3_HOME_THREAD_ID;
  const homeThread = normalizeHomeThreadVisualConfig({
    threadId: homeThreadId,
    label: config?.homeThreadLabel,
    iconSvgPath: config?.homeThreadIconSvgPath,
    iconViewBox: config?.homeThreadIconViewBox,
    iconFillRule: config?.homeThreadIconFillRule,
  });
  return {
    homeThreadId: homeThread.threadId ?? undefined,
    homeThread,
    telemetryUrl: config?.telemetryUrl?.trim(),
    telemetryToken: config?.telemetryToken?.trim(),
  };
}
