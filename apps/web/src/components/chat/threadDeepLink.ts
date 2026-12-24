import { useAtomValue } from "@effect/atom-react";
import { parseDeepLinkTarget, type DeepLinkTarget } from "@t3tools/client-runtime/deep-links";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { MessageId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { htmlRenderFromToolItem, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";

import type { TimelineEntry } from "../../session-logic";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

export type ThreadDeepLinkRequest =
  | {
      readonly kind: "message";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
    }
  | {
      readonly kind: "preview";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly attachmentId: string;
    };

export type ThreadDeepLinkHistory =
  | { readonly _tag: "loading" }
  | { readonly _tag: "found" }
  | { readonly _tag: "exhausted" };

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
        search: { message: target.messageId },
      };
    case "thread-preview":
      return {
        to: "/$environmentId/$threadId",
        params: { environmentId: target.environmentId, threadId: target.threadId },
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

type ThreadDetail<K extends keyof typeof environmentThreadDetails> = Atom.Type<
  ReturnType<(typeof environmentThreadDetails)[K]>
>;

interface DeepLinkThreadSnapshot {
  readonly found: boolean;
  readonly hasMoreHistory: boolean;
  readonly deferredTurnFolds: number;
  readonly loadFailed?: true;
}

function deepLinkThreadSnapshot(input: {
  readonly thread: ThreadDetail<"quietThreadAtom">;
  readonly history: ThreadDetail<"historyAtom">;
  readonly status: ThreadDetail<"statusAtom">;
  readonly error: ThreadDetail<"errorAtom">;
  readonly kind: "message" | "preview";
  readonly targetId: string;
}): DeepLinkThreadSnapshot | null {
  if (input.history.loading) return null;
  if (input.thread === null) {
    if (input.status === "deleted") {
      return { found: false, hasMoreHistory: false, deferredTurnFolds: 0 };
    }
    return input.error === null
      ? null
      : { found: false, hasMoreHistory: false, deferredTurnFolds: 0, loadFailed: true };
  }
  const found = input.thread.projection.visibleTurnItems.some(({ item }) => {
    if (input.kind === "preview") {
      return (
        item.type === "dynamic_tool" &&
        item.status === "completed" &&
        htmlRenderFromToolItem(item)?.attachmentId === input.targetId
      );
    }
    if (item.type === "assistant_message" || item.type === "user_message") {
      return item.messageId === input.targetId;
    }
    if (item.type === "proposed_plan") {
      return item.id === input.targetId;
    }
    return (
      item.type === "dynamic_tool" &&
      item.id === input.targetId &&
      item.status === "completed" &&
      sentMessageFromToolItem(item) !== undefined
    );
  });
  const deferredTurnFolds = input.thread.projection.visibleTurnItems.filter(
    (row) => row.item.deferredWork?.deferredTurn === true,
  ).length;
  return {
    found,
    hasMoreHistory:
      input.history.hasMoreHistory ||
      (input.history.gaps?.length ?? 0) > 0 ||
      deferredTurnFolds > 0,
    deferredTurnFolds,
  };
}

function waitForSettledSnapshot(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<DeepLinkThreadSnapshot | null>,
  signal: AbortSignal,
): Promise<DeepLinkThreadSnapshot | null> {
  return new Promise((resolve) => {
    let unsubscribe: (() => void) | null = null;
    let settled = false;
    const finish = (value: DeepLinkThreadSnapshot | null) => {
      if (settled) return;
      settled = true;
      unsubscribe?.();
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => finish(null);
    const check = (value: DeepLinkThreadSnapshot | null) => {
      if (value !== null) finish(value);
    };
    signal.addEventListener("abort", onAbort);
    unsubscribe = registry.subscribe(atom, check);
    if (settled) unsubscribe();
    else check(registry.get(atom));
  });
}

const MAX_DEEP_LINK_PAGES = 10;

interface DeepLinkHistoryKey {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly kind: "message" | "preview";
  readonly targetId: string;
}

const deepLinkHistoryAtom = Atom.family(
  ({ key, environmentId, threadId, kind, targetId }: DeepLinkHistoryKey) => {
    const ref = { environmentId, threadId };
    const threadAtom = environmentThreadDetails.quietThreadAtom(ref);
    const historyAtom = environmentThreadDetails.historyAtom(ref);
    const statusAtom = environmentThreadDetails.statusAtom(ref);
    const errorAtom = environmentThreadDetails.errorAtom(ref);
    const settledAtom = Atom.make((get) =>
      deepLinkThreadSnapshot({
        thread: get(threadAtom),
        history: get(historyAtom),
        status: get(statusAtom),
        error: get(errorAtom),
        kind,
        targetId,
      }),
    );
    return Atom.make((get): ThreadDeepLinkHistory => {
      const controller = new AbortController();
      get.addFinalizer(() => controller.abort());
      void (async () => {
        let attempts = 0;
        let folds = Number.POSITIVE_INFINITY;
        while (!controller.signal.aborted) {
          const snapshot = await waitForSettledSnapshot(
            get.registry,
            settledAtom,
            controller.signal,
          );
          if (snapshot === null || controller.signal.aborted) return;
          if (snapshot.found) {
            get.setSelf({ _tag: "found" });
            return;
          }
          if (snapshot.loadFailed || !snapshot.hasMoreHistory) {
            get.setSelf({ _tag: "exhausted" });
            return;
          }
          if (snapshot.deferredTurnFolds >= folds) attempts += 1;
          folds = snapshot.deferredTurnFolds;
          if (attempts >= MAX_DEEP_LINK_PAGES) {
            get.setSelf({ _tag: "exhausted" });
            return;
          }
          const result = await runAtomCommand(
            get.registry,
            threadEnvironment.loadEarlierHistory,
            {
              environmentId,
              input:
                kind === "message"
                  ? { threadId, throughEntryId: targetId, detach: true }
                  : { threadId },
            },
            { label: "load deep-linked thread history", reportFailure: false },
          );
          if (controller.signal.aborted) return;
          if (
            result._tag === "Failure" ||
            result.value._tag === "error" ||
            result.value._tag === "noop"
          ) {
            get.setSelf({ _tag: "exhausted" });
            return;
          }
        }
      })();
      return { _tag: "loading" };
    }).pipe(Atom.withLabel(`thread-deep-link:history:${key}`));
  },
);

const NO_DEEP_LINK_HISTORY_ATOM = Atom.make<ThreadDeepLinkHistory>({ _tag: "loading" });

export function useThreadDeepLinkHistory(
  request: ThreadDeepLinkRequest | null,
): ThreadDeepLinkHistory {
  return useAtomValue(
    request === null
      ? NO_DEEP_LINK_HISTORY_ATOM
      : deepLinkHistoryAtom({
          key: request.key,
          environmentId: request.environmentId,
          threadId: request.threadId,
          kind: request.kind,
          targetId: request.kind === "message" ? request.messageId : request.attachmentId,
        }),
  );
}
