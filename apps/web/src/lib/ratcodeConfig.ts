interface RatcodeConfig {
  readonly homeThreadId?: string;
  readonly telemetryUrl?: string;
  readonly telemetryToken?: string;
}

export function ratcodeConfig() {
  const config = (globalThis as { __RATCODE_CONFIG__?: RatcodeConfig }).__RATCODE_CONFIG__;
  return {
    homeThreadId: config?.homeThreadId?.trim() || import.meta.env.VITE_T3_HOME_THREAD_ID,
    telemetryUrl: config?.telemetryUrl?.trim(),
    telemetryToken: config?.telemetryToken?.trim(),
  };
}
