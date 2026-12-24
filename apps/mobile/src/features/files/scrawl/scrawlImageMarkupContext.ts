import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { createContext } from "react";

export interface ImageMarkupRequest {
  readonly uri: string;
  readonly width: number;
  readonly height: number;
  readonly name?: string | undefined;
  /** True when `uri` is a disposable temp JPEG created for this markup session. */
  readonly isTempCapture?: boolean | undefined;
  readonly thread?: ScopedThreadRef | null | undefined;
}

export interface ScrawlImageMarkupContextValue {
  readonly thread: ScopedThreadRef | null;
  readonly joinedDictationActive: boolean;
  readonly canMarkupThread?: (thread: ScopedThreadRef) => boolean;
  readonly openImageMarkup: (request: ImageMarkupRequest) => void;
}

/** Published by `ScrawlWorkspace` so any full-screen image preview can hand off into Scrawl. */
export const ScrawlImageMarkupContext = createContext<ScrawlImageMarkupContextValue | null>(null);

/**
 * Optional thread scope for screens outside `scrawlLocation` (such as `AttachmentFileScreen`)
 * whose images still belong to a writable thread.
 */
export const ScrawlMarkupThreadContext = createContext<ScopedThreadRef | null>(null);
