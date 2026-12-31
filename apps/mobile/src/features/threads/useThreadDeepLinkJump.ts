import { useAtomValue } from "@effect/atom-react";
import type { createThreadJumpHistoryAtom } from "@t3tools/client-runtime/state/threads";
import {
  finishThreadMessageJump,
  pendingThreadJump,
  subscribeThreadMessageJump,
  watchThreadJump,
} from "@t3tools/client-runtime/thread-message-jump";
import { threadFeedEntryMatchesSource } from "@t3tools/client-runtime/work-log/thread-feed";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { htmlRenderFileName } from "@t3tools/shared/htmlRender";
import { msg } from "gt-react-native";
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";

import { scopedThreadKey } from "../../lib/scopedEntities";
import type { ThreadFeedRow } from "./pending-thread-feed";

export function useThreadDeepLinkJump(
  { environmentId, threadId }: ScopedThreadRef,
  jumpHistoryAtom: ReturnType<typeof createThreadJumpHistoryAtom>,
) {
  const threadKey = scopedThreadKey(environmentId, threadId);
  const jump = useSyncExternalStore(subscribeThreadMessageJump, () => pendingThreadJump(threadKey));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release only the jump this screen took over when the thread closes
  useEffect(() => (jump ? watchThreadJump(threadKey, jump.key) : undefined), [jump, threadKey]);
  const history = useAtomValue(
    jumpHistoryAtom(
      jump?.deepLink ? { ...jump.target, key: jump.key, environmentId, threadId } : null,
    ),
  );
  const [notice, setNotice] = useState<{ key: string; message: string } | null>(null);
  if (jump && jump.key !== notice?.key) {
    if (jump.deepLink && history._tag === "failed") {
      setNotice({ key: jump.key, message: history.message });
    } else if (notice) {
      setNotice(null);
    }
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- consume the failed jump immediately and keep only its toast until dismissal
  useEffect(() => {
    if (!notice) return;
    finishThreadMessageJump(threadKey, notice.key);
    const timer = setTimeout(() => setNotice(null), 4_000);
    return () => clearTimeout(timer);
  }, [notice, threadKey]);

  const onJumped = (
    result: "landed" | "missing",
  ): ReactNavigation.RootParamList["ThreadAttachment"] | undefined => {
    if (!jump) return;
    if (jump.deepLink && result === "missing") {
      setNotice({ key: jump.key, message: msg("This is no longer in the chat.") });
      return;
    }
    if (!finishThreadMessageJump(threadKey, jump.key) || !jump.deepLink) return;
    if (history._tag === "found" && history.render) {
      return {
        environmentId,
        threadId,
        attachmentId: history.render.attachmentId,
        name: htmlRenderFileName(history.render.title),
        mimeType: "text/html",
        sizeBytes: "0",
        htmlRender: "1",
      };
    }
  };

  return {
    jump,
    jumpToMessageId:
      jump?.deepLink && history._tag === "found"
        ? jump.target.kind === "message"
          ? jump.target.messageId
          : MessageId.make(jump.target.attachmentId)
        : null,
    notice,
    onJumped,
  };
}

export function useThreadJumpLanding(input: {
  key: string | undefined;
  messageId: MessageId | null;
  presented: ReadonlyArray<ThreadFeedRow>;
  waiting: boolean;
  onMissing: (() => void) | undefined;
  land: (index: number) => (() => void) | undefined;
}) {
  const { key, messageId, presented, waiting } = input;
  const index =
    messageId === null
      ? null
      : presented.findIndex((entry) => threadFeedEntryMatchesSource(entry, messageId));
  const readyIndex = index === -1 && waiting ? null : index;
  const landJump = useEffectEvent((row: number) => {
    if (row === -1 && input.onMissing) return input.onMissing();
    return input.land(row);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scroll the native list after the commit that revealed the row or confirmed it is missing
  useEffect(() => {
    if (readyIndex !== null) return landJump(readyIndex);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A repeat tap at the same index must still land.
  }, [messageId, readyIndex, key]);
}
