import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { HtmlRenderReplyRequest } from "@t3tools/shared/htmlRender";
import { createContext } from "react";

// Inline, expanded and attachment views share the owning chat's composer. Guest views have none.
export const HtmlRenderThread = createContext<{
  readonly available: (thread: ScopedThreadRef) => boolean;
  readonly apply: (request: HtmlRenderReplyRequest) => Promise<boolean>;
  readonly focusComposer?: () => void;
} | null>(null);
