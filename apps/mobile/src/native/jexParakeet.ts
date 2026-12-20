import { requireOptionalNativeModule } from "expo";
import type { VoiceTranscriptSegment } from "@t3tools/client-runtime/voice-input";

export type ParakeetStatus = {
  readonly state:
    | "missing"
    | "downloading"
    | "loading"
    | "cached"
    | "ready"
    | "low_memory"
    | "not_prepared";
  readonly percent: number;
  readonly compileDone?: number;
  readonly error?: string;
  readonly hasFiles: boolean;
};

interface ParakeetModule {
  isParakeetSupported?: () => boolean;
  getParakeetStatus(): Promise<ParakeetStatus>;
  prepareParakeet(download: boolean): Promise<void>;
  unloadParakeet(): Promise<void>;
  clearParakeetModel(): Promise<void>;
  transcribeParakeetFile(uri: string): Promise<{
    readonly text: string;
    readonly segments: readonly VoiceTranscriptSegment[];
    readonly asrFinalizeMs: number;
  }>;
}

const native = requireOptionalNativeModule<ParakeetModule>("T3VoiceTranscription");

export const jexParakeet = {
  isSupported: () => native?.isParakeetSupported?.() === true,
  getStatus: () => native!.getParakeetStatus(),
  prepare: (download = true) => native!.prepareParakeet(download),
  unload: () => native!.unloadParakeet(),
  clearModel: () => native!.clearParakeetModel(),
  transcribeFile: (uri: string) => native!.transcribeParakeetFile(uri),
};
