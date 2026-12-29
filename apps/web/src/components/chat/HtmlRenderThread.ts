import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { HtmlRenderReplyRequest } from "@t3tools/shared/htmlRender";
import { createContext } from "react";

// Inline, expanded and attachment views share the owning chat's composer. Guest views have none.
export const HtmlRenderThread = createContext<{
  readonly nativeActions?: {
    readonly supported: boolean;
    readonly offers:
      | readonly import("@t3tools/contracts/orchestrationV2").OrchestrationV2OfferedHtmlCard[]
      | undefined;
    readonly answers:
      | readonly import("@t3tools/contracts/orchestrationV2").OrchestrationV2AnsweredHtmlCard[]
      | undefined;
    readonly send: (
      selection: import("@t3tools/client-runtime/html-card-actions").HtmlCardButton,
    ) => Promise<void>;
  };
  readonly available: (thread: ScopedThreadRef) => boolean;
  readonly apply: (request: HtmlRenderReplyRequest) => Promise<boolean>;
  readonly focusComposer?: () => void;
} | null>(null);
