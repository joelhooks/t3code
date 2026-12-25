import { htmlRenderCitation } from "@t3tools/client-runtime/html-render-citation";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { markComposerDraftHtmlCardTainted } from "../../state/composerDrafts.ts";
import { insertComposerCitation } from "./Composer.tsx";

/** The page itself reports what is selected, so a quote from it counts as text a card wrote. */
export function citeFromPage(thread: ScopedThreadRef, itemId: string, text: string): boolean {
  const inserted = insertComposerCitation(thread, htmlRenderCitation(thread, itemId, text));
  if (inserted) markComposerDraftHtmlCardTainted(`${thread.environmentId}:${thread.threadId}`);
  return inserted;
}
