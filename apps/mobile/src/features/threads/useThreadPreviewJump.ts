import { useNavigation } from "@react-navigation/native";
import type { ThreadStructureVisibleTurnItem } from "@t3tools/client-runtime/state/models";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import { MessageId, type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { htmlRenderFileName, type HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import { useEffect, useEffectEvent, useRef, useSyncExternalStore } from "react";

import { useQuietVisibleTurnItems } from "../../state/use-thread-detail";
import type { ThreadContentPresentation } from "./threadContentPresentation";
import type { ThreadFeedHistoryControls } from "./ThreadFeed";
import {
  finishThreadPreviewJump,
  pendingThreadPreviewJump,
  subscribeThreadMessageJump,
} from "@t3tools/client-runtime/thread-message-jump";

export interface UseThreadPreviewJumpOptions {
  readonly selectedThreadKey: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly selectedThreadDetailRef: ScopedThreadRef | null;
  readonly selectedThreadFeed: ReadonlyArray<ThreadFeedEntry> | undefined;
  readonly contentPresentationKind: ThreadContentPresentation["kind"];
  readonly historyControls: ThreadFeedHistoryControls | undefined;
}

export function findMatchedPreviewRender(input: {
  readonly attachmentId: string;
  readonly selectedThreadFeed: ReadonlyArray<ThreadFeedEntry> | undefined;
  readonly quietVisibleTurnItems: ReadonlyArray<ThreadStructureVisibleTurnItem>;
}): HtmlRenderReference | null {
  if (input.selectedThreadFeed !== undefined) {
    for (const entry of input.selectedThreadFeed) {
      if (entry.type === "html-render" && entry.render.attachmentId === input.attachmentId) {
        return entry.render;
      }
    }
    return null;
  }
  for (const { item } of input.quietVisibleTurnItems) {
    if (item.type !== "dynamic_tool" || item.status !== "completed") continue;
    const render = htmlRenderFromToolItem(item);
    if (render?.attachmentId === input.attachmentId) return render;
  }
  return null;
}

export function useThreadPreviewJump(options: UseThreadPreviewJumpOptions): {
  readonly jumpToMessageId: MessageId | null;
  readonly onJumpedToPreview: () => void;
} {
  const {
    selectedThreadKey,
    environmentId,
    threadId,
    selectedThreadDetailRef,
    selectedThreadFeed,
    contentPresentationKind,
    historyControls,
  } = options;
  const navigation = useNavigation();
  const previewJump = useSyncExternalStore(subscribeThreadMessageJump, () =>
    pendingThreadPreviewJump(selectedThreadKey),
  );
  // Subscribe to turn items only while a preview jump is pending so normal tool-call streaming
  // does not re-render ThreadDetailScreen.
  const quietVisibleTurnItems = useQuietVisibleTurnItems(
    previewJump !== null && selectedThreadFeed === undefined ? selectedThreadDetailRef : null,
  );
  const matchedPreviewRender =
    previewJump === null
      ? null
      : findMatchedPreviewRender({
          attachmentId: previewJump.attachmentId,
          selectedThreadFeed,
          quietVisibleTurnItems,
        });
  const previewHistoryPagesRef = useRef<{ requestKey: string; pages: number }>({
    requestKey: "",
    pages: 0,
  });
  const loadEarlierForPreview = useEffectEvent(() => {
    historyControls?.onLoadEarlier();
  });
  const openedPreviewRequestKeyRef = useRef<string | null>(null);
  const jumpHistoryUnloaded =
    historyControls !== undefined &&
    (historyControls.hasMoreHistory ||
      historyControls.gaps.length > 0 ||
      historyControls.hasDeferredTurnWork);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pages earlier history until a ?preview= html_render card loads, or ends the preview jump
  useEffect(() => {
    if (
      previewJump === null ||
      matchedPreviewRender !== null ||
      contentPresentationKind !== "ready"
    ) {
      return;
    }
    if (historyControls?.loading) return;
    const tracker = previewHistoryPagesRef.current;
    if (tracker.requestKey !== previewJump.requestKey) {
      previewHistoryPagesRef.current = { requestKey: previewJump.requestKey, pages: 0 };
    }
    if (
      !jumpHistoryUnloaded ||
      historyControls?.error !== null ||
      previewHistoryPagesRef.current.pages >= 10
    ) {
      finishThreadPreviewJump(selectedThreadKey, previewJump.requestKey);
      return;
    }
    previewHistoryPagesRef.current = {
      requestKey: previewJump.requestKey,
      pages: previewHistoryPagesRef.current.pages + 1,
    };
    loadEarlierForPreview();
  }, [
    contentPresentationKind,
    historyControls?.error,
    historyControls?.loading,
    jumpHistoryUnloaded,
    matchedPreviewRender,
    previewJump,
    selectedThreadKey,
  ]);

  const onJumpedToPreview = () => {
    if (previewJump !== null && matchedPreviewRender !== null) {
      finishThreadPreviewJump(selectedThreadKey, previewJump.requestKey);
      if (openedPreviewRequestKeyRef.current !== previewJump.requestKey) {
        openedPreviewRequestKeyRef.current = previewJump.requestKey;
        navigation.navigate("ThreadAttachment", {
          environmentId: String(environmentId),
          threadId: String(threadId),
          attachmentId: matchedPreviewRender.attachmentId,
          name: htmlRenderFileName(matchedPreviewRender.title),
          mimeType: "text/html",
          sizeBytes: "0",
          htmlRender: "1",
        });
      }
    }
  };

  return {
    jumpToMessageId:
      matchedPreviewRender !== null ? MessageId.make(matchedPreviewRender.attachmentId) : null,
    onJumpedToPreview,
  };
}
