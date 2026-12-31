import { useAtomValue } from "@effect/atom-react";
import type { createThreadJumpHistoryAtom } from "@t3tools/client-runtime/state/threads";
import {
  finishThreadMessageJump,
  pendingThreadJump,
  subscribeThreadMessageJump,
  watchThreadJump,
} from "@t3tools/client-runtime/thread-message-jump";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { htmlRenderFileName } from "@t3tools/shared/htmlRender";
import { useEffect, useSyncExternalStore } from "react";

import { scopedThreadKey } from "../../lib/scopedEntities";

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
  const notice =
    jump?.deepLink && history._tag === "failed"
      ? { key: jump.key, message: history.message }
      : null;
  const noticeKey = notice?.key;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismiss this link's toast without clearing a newer jump
  useEffect(() => {
    if (noticeKey === undefined) return;
    const timer = setTimeout(() => finishThreadMessageJump(threadKey, noticeKey), 4_000);
    return () => clearTimeout(timer);
  }, [noticeKey, threadKey]);

  const onJumped = (): ReactNavigation.RootParamList["ThreadAttachment"] | undefined => {
    if (
      !jump?.deepLink ||
      history._tag !== "found" ||
      !finishThreadMessageJump(threadKey, jump.key)
    )
      return;
    if (history.render) {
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
