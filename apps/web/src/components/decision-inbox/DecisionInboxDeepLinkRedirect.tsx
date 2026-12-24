import { matchesAnchoredThread } from "@t3tools/client-runtime/cartridges";
import { parseScopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

import { useHomeThread } from "~/lib/homeThread";
import { useVisibleThreadShells } from "~/state/entities";
import { useEnvironmentShellStatus } from "~/state/shell";
import { buildThreadRouteParams } from "~/threadRoutes";
import { openDecisionInboxPanel, requestPendingDecisionInboxItem } from "./decisionInboxStore";

export function DecisionInboxDeepLinkRedirect(props: {
  readonly environmentId: string;
  readonly itemId?: string | undefined;
}) {
  const navigate = useNavigate();
  const environmentId = EnvironmentId.make(props.environmentId);
  const itemId = props.itemId?.trim() || null;
  const { homeThreadId, anchoredThreadIds } = useHomeThread();
  const threads = useVisibleThreadShells();
  const shellStatus = useEnvironmentShellStatus(environmentId);
  const redirectedKeyRef = useRef<string | null>(null);

  const matchingHomeThread =
    anchoredThreadIds === null
      ? null
      : (threads.find(
          (thread) =>
            thread.environmentId === environmentId &&
            thread.deletedAt === null &&
            matchesAnchoredThread(thread, anchoredThreadIds),
        ) ?? null);

  const configuredHomeThreadId = (() => {
    if (!homeThreadId) return null;
    const scoped = parseScopedThreadKey(homeThreadId);
    if (scoped !== null) {
      return scoped.environmentId === environmentId ? scoped.threadId : null;
    }
    return ThreadId.make(homeThreadId);
  })();

  const fallbackThread =
    shellStatus === "live"
      ? (threads.find(
          (thread) => thread.environmentId === environmentId && thread.deletedAt === null,
        ) ?? null)
      : null;

  const targetThreadRef =
    matchingHomeThread !== null
      ? scopeThreadRef(matchingHomeThread.environmentId, matchingHomeThread.id)
      : configuredHomeThreadId !== null
        ? scopeThreadRef(environmentId, configuredHomeThreadId)
        : fallbackThread !== null
          ? scopeThreadRef(fallbackThread.environmentId, fallbackThread.id)
          : null;

  const redirectKey = `${environmentId}:${itemId ?? ""}`;
  const readyToRedirect = targetThreadRef !== null || shellStatus === "live";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the Home thread's Inbox panel and redirects /inbox/:environmentId/:itemId onto that thread route
  useEffect(() => {
    if (!readyToRedirect || redirectedKeyRef.current === redirectKey) return;
    redirectedKeyRef.current = redirectKey;
    requestPendingDecisionInboxItem(environmentId, itemId);
    if (targetThreadRef !== null) {
      openDecisionInboxPanel(targetThreadRef);
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(targetThreadRef),
        replace: true,
      });
      return;
    }
    void navigate({ to: "/", replace: true });
  }, [environmentId, itemId, navigate, readyToRedirect, redirectKey, targetThreadRef]);

  return null;
}
