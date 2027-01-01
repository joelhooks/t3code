import { useAtomValue } from "@effect/atom-react";
import { parseDeepLinkTarget, type DeepLinkTarget } from "@t3tools/client-runtime/deep-links";
import {
  createThreadJumpHistoryAtom,
  type ThreadJumpRequest as ThreadDeepLinkRequest,
} from "@t3tools/client-runtime/state/threads";
import { MessageId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useRouter, type AnyRouter, type ParsedLocation } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { useEffect, useRef } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { randomUUID } from "../../lib/utils";
import { isThreadRoutePathname } from "../../threadRoutes";
import { toastManager } from "../ui/toast";
import type { TimelineEntry } from "../../session-logic";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

export type { ThreadDeepLinkRequest };

declare module "@tanstack/react-router" {
  interface HistoryState {
    threadJumpActivation?: string;
  }
}

function nextJumpState() {
  return { threadJumpActivation: randomUUID() };
}

export interface ParsedThreadDeepLinkSearch {
  readonly messageId: MessageId | null;
  readonly previewAttachmentId: string | null;
  readonly openInbox: boolean;
  readonly inboxItemId: string | null;
}

export function readThreadDeepLinkSearch(search: string): ParsedThreadDeepLinkSearch {
  if (search.length === 0) {
    return { messageId: null, previewAttachmentId: null, openInbox: false, inboxItemId: null };
  }
  const params = new URLSearchParams(search);
  const message = params.get("message")?.trim() ?? "";
  const preview = params.get("preview")?.trim() ?? "";
  const view = params.get("view")?.trim() ?? "";
  const item = params.get("item")?.trim() ?? "";
  return {
    messageId: message.length > 0 ? MessageId.make(message) : null,
    previewAttachmentId: preview.length > 0 ? preview : null,
    openInbox: view === "inbox",
    inboxItemId: item.length > 0 ? item : null,
  };
}

function originOfUrl(value: string): string | null {
  try {
    const parsed = new URL(value);
    return parsed.origin === "null" ? null : parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Resolves a same-origin, hosted-app, or connected-server deep link (`/inbox/...`,
 * `/threads/...?message=...`, `/threads/...?preview=...`, `/threads/...?view=inbox`) for
 * direct in-app navigation via TanStack Router.
 */
export function resolveInAppWebDeepLink(
  href: string,
  allowedOrigins: ReadonlyArray<string>,
): DeepLinkTarget | null {
  const trimmed = href.trim();
  if (trimmed.length === 0 || trimmed.startsWith("//")) return null;

  if (trimmed.startsWith("/")) {
    return parseDeepLinkTarget(trimmed, { strictQuery: true });
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.origin === "null") {
    return null;
  }

  const matchedOrigin = allowedOrigins.some((candidate) => {
    const origin = candidate.trim().length > 0 ? originOfUrl(candidate) : null;
    return origin !== null && origin === parsed.origin;
  });
  if (!matchedOrigin) return null;

  return parseDeepLinkTarget(`${parsed.pathname}${parsed.search}${parsed.hash}`, {
    strictQuery: true,
  });
}

export type InAppWebDeepLinkNavigation =
  | {
      readonly to: "/inbox/$environmentId";
      readonly params: { readonly environmentId: EnvironmentId };
    }
  | {
      readonly to: "/inbox/$environmentId/$itemId";
      readonly params: { readonly environmentId: EnvironmentId; readonly itemId: string };
    }
  | {
      readonly to: "/$environmentId/$threadId";
      readonly params: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
      readonly state?: typeof nextJumpState;
      readonly search?: {
        readonly message?: MessageId;
        readonly preview?: string;
        readonly view?: "inbox";
      };
    };

export function webDeepLinkNavigateOptions(target: DeepLinkTarget): InAppWebDeepLinkNavigation {
  switch (target.kind) {
    case "inbox":
      return target.itemId !== undefined
        ? {
            to: "/inbox/$environmentId/$itemId",
            params: { environmentId: target.environmentId, itemId: target.itemId },
          }
        : {
            to: "/inbox/$environmentId",
            params: { environmentId: target.environmentId },
          };
    case "thread-message":
      return {
        to: "/$environmentId/$threadId",
        params: { environmentId: target.environmentId, threadId: target.threadId },
        state: nextJumpState,
        search: { message: target.messageId },
      };
    case "thread-preview":
      return {
        to: "/$environmentId/$threadId",
        params: { environmentId: target.environmentId, threadId: target.threadId },
        state: nextJumpState,
        search: { preview: target.attachmentId },
      };
    case "thread":
      return {
        to: "/$environmentId/$threadId",
        params: { environmentId: target.environmentId, threadId: target.threadId },
        ...(target.view === "inbox" ? { search: { view: "inbox" } } : {}),
      };
  }
}

export function timelineEntryMatchesDeepLink(
  entry: TimelineEntry,
  request: ThreadDeepLinkRequest,
): boolean {
  if (request.kind === "preview") {
    return entry.kind === "html-render" && entry.htmlRender.attachmentId === request.attachmentId;
  }
  if (entry.kind === "message") return entry.message.id === request.messageId;
  return (
    (entry.kind === "sent-message" || entry.kind === "proposed-plan") &&
    entry.id === request.messageId
  );
}

export function timelineRowMatchesDeepLink(
  row: MessagesTimelineRow,
  request: ThreadDeepLinkRequest,
): boolean {
  if (request.kind === "preview") {
    return row.kind === "html-render" && row.htmlRender.attachmentId === request.attachmentId;
  }
  if (row.kind === "message") return row.message.id === request.messageId;
  return (
    (row.kind === "sent-message" || row.kind === "proposed-plan") && row.id === request.messageId
  );
}

const jumpHistoryAtom = createThreadJumpHistoryAtom(
  environmentThreadDetails.stateAtom,
  threadEnvironment.loadEarlierHistory,
);

export function threadLinkLocation(location: ParsedLocation) {
  const { messageId, previewAttachmentId, openInbox } = readThreadDeepLinkSearch(
    location.searchStr,
  );
  if (messageId === null && previewAttachmentId === null && !openInbox) return null;
  return {
    key: location.state.threadJumpActivation ?? location.state.__TSR_key ?? location.href,
    pathname: location.pathname,
    searchStr: location.searchStr,
  };
}

export function threadJumpFromLocation(
  location: ReturnType<typeof threadLinkLocation>,
  ref: ScopedThreadRef,
): ThreadDeepLinkRequest | null {
  // The next location can reach the outgoing chat before its route params change.
  if (!location || !isThreadRoutePathname(location.pathname, ref)) return null;
  const { messageId, previewAttachmentId } = readThreadDeepLinkSearch(location.searchStr);
  const { key } = location;
  if (previewAttachmentId !== null) {
    return { ...ref, kind: "preview", key, attachmentId: previewAttachmentId };
  }
  return messageId === null ? null : { ...ref, kind: "message", key, messageId };
}

export function consumeThreadJump(router: AnyRouter, request: ThreadDeepLinkRequest) {
  const location = router.latestLocation;
  if (threadJumpFromLocation(threadLinkLocation(location), request)?.key !== request.key) return;
  const params = new URLSearchParams(location.searchStr);
  params.delete("preview");
  params.delete("message");
  const search = params.size > 0 ? `?${params}` : "";
  const hash = location.hash ? `#${location.hash}` : "";
  return router.navigate({
    href: `${location.pathname}${search}${hash}`,
    replace: true,
    resetScroll: false,
    state: ({ threadJumpActivation: _activation, ...state }) => state,
  });
}

export function useThreadDeepLink(request: ThreadDeepLinkRequest | null) {
  const router = useRouter();
  const messages = useMessages();
  const history = useAtomValue(jumpHistoryAtom(request));
  const consumed = useRef<string | null>(null);
  const settle = useStableCallback((jump: ThreadDeepLinkRequest, failure?: string) => {
    if (consumed.current === jump.key) return;
    const navigation = consumeThreadJump(router, jump);
    if (!navigation) return;
    consumed.current = jump.key;
    if (failure) toastManager.add({ type: "info", title: messages(failure) });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- settle failed searches in the router even when the chat has no timeline rows
  useEffect(() => {
    if (request && history._tag === "failed") settle(request, history.message);
  }, [history, request, settle]);
  return { request: history._tag === "found" ? request : null, settle };
}
