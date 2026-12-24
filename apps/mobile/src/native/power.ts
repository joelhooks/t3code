import type { PowerSnapshot } from "@t3tools/client-runtime/cartridges";

interface PowerModule {
  start(): Promise<void>;
  snapshot(): Promise<PowerSnapshot & { readonly processStartedAt: number }>;
  reports(): Promise<ReadonlyArray<{ readonly id?: unknown }>>;
  removeReports(ids: ReadonlyArray<string>): Promise<void>;
  addListener(
    event: "heat",
    listener: (event: { readonly state: number }) => void,
  ): {
    remove(): void;
  };
}

/** Null on Android, and in an app built before the module. */
export async function loadPowerModule(): Promise<PowerModule | null> {
  // Imported lazily: loading `expo` at module scope breaks Node tests.
  const { requireOptionalNativeModule } = await import("expo");
  return requireOptionalNativeModule<PowerModule>("T3Power");
}
