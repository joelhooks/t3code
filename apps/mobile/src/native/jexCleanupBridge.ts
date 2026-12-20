import type {
  CleanupModelState,
  JexCleanup,
  JexCleanupResult,
} from "@t3tools/client-runtime/voice-input";

export type JexStatus = {
  state: CleanupModelState;
  installed?: boolean;
  progress?: number;
  error?: string;
};

export interface JexNativeModule {
  prepare(): Promise<void>;
  download(): Promise<void>;
  getStatus(): Promise<JexStatus>;
  clean(
    text: string,
    style: string,
    asr: string,
    terms: readonly string[],
  ): Promise<JexCleanupResult>;
  unload(): Promise<void>;
  clearModel(): Promise<void>;
}

export function createJexCleanup(native: JexNativeModule | null) {
  const clean: JexCleanup["clean"] = async (text, { style, asr, protectedTerms }) => {
    if (!native) return { path: "fallback-not-ready", durationMs: 0 };
    return native.clean(text, style, asr, protectedTerms);
  };
  return {
    available: native !== null,
    prepare: async () => native?.prepare(),
    download: async () => native?.download(),
    getStatus: async (): Promise<JexStatus> => native?.getStatus() ?? { state: "not_installed" },
    clean,
    unload: async () => native?.unload(),
    clearModel: async () => native?.clearModel(),
  };
}
