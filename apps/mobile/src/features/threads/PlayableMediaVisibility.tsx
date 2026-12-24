import { useViewabilityAmount } from "@legendapp/list/react-native";
import type { ThreadFeedEntry } from "@t3tools/client-runtime/work-log/thread-feed";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { VIDEO_FILE_EXTENSIONS, videoMimeType } from "@t3tools/shared/video";
import { useCallback, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";

import { inlineFilePreviewKind } from "../../lib/filePreview";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import type { GroupedThreadFeedRow } from "./pending-thread-feed";
import { ThreadMediaRetainContext, ThreadMediaVisibleContext } from "./ThreadMarkdownVideo";

const PLAYABLE_MEDIA_MARKDOWN_REGEX = new RegExp(
  `(?:\\.(?:${VIDEO_FILE_EXTENSIONS.join("|")}|mp3|wav|ogg|oga|flac|aac|m4a|opus|aiff|webm-audio|weba)(?:[?#)\\]"'\\s>]|$)|data:(?:video|audio)/)`,
  "i",
);

function markdownMayContainPlayableMedia(text: string): boolean {
  return text.includes("![") && PLAYABLE_MEDIA_MARKDOWN_REGEX.test(text);
}

function hasPlayableAttachment(
  attachments:
    | ReadonlyArray<ChatAttachment | QueuedThreadMessage["attachments"][number]>
    | undefined,
): boolean {
  if (!attachments || attachments.length === 0) return false;
  for (const attachment of attachments) {
    if (
      attachment.type === "file" ||
      videoMimeType(attachment) !== null ||
      inlineFilePreviewKind(attachment) !== null ||
      voiceMessageDuration(attachment) !== null
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Only video and audio players read ThreadMediaVisibleContext / ThreadMediaRetainContext.
 * Skipping media viewability tracking on other rows avoids per-frame viewability callbacks
 * and React state updates on every row entering or leaving the viewport during fast scrolls.
 */
export function rowMayContainPlayableMedia(
  entry: GroupedThreadFeedRow,
  expandedWorkRows: Record<string, boolean>,
): boolean {
  switch (entry.type) {
    case "message":
      return (
        entry.message.streaming ||
        hasPlayableAttachment(entry.message.attachments) ||
        hasPlayableAttachment(entry.pendingMessage?.attachments) ||
        markdownMayContainPlayableMedia(entry.message.text)
      );
    case "guest-pending":
      return hasPlayableAttachment(entry.message.attachments);
    case "sent-message":
      return markdownMayContainPlayableMedia(entry.text);
    case "activity-group":
      return entry.activities.some(
        (activity) =>
          (activity.prominent || expandedWorkRows[activity.id]) &&
          activity.workEntry.itemType === "reasoning",
      );
    default:
      return false;
  }
}

function ActiveMediaVisibility(props: {
  readonly rowId: string;
  readonly setRetainedRowId: Dispatch<SetStateAction<string | null>>;
  readonly children: ReactNode;
}) {
  const { rowId, setRetainedRowId } = props;
  const [visible, setVisible] = useState(false);
  useViewabilityAmount<ThreadFeedEntry>(
    useCallback((token) => setVisible(token.sizeVisible > 0), []),
  );
  const retain = useCallback(
    (retained: boolean) =>
      setRetainedRowId((current) => (retained ? rowId : current === rowId ? null : current)),
    [rowId, setRetainedRowId],
  );
  return (
    <ThreadMediaRetainContext value={retain}>
      <ThreadMediaVisibleContext value={visible}>{props.children}</ThreadMediaVisibleContext>
    </ThreadMediaRetainContext>
  );
}

export function PlayableMediaVisibility(props: {
  readonly entry: GroupedThreadFeedRow;
  readonly expandedWorkRows: Record<string, boolean>;
  readonly rowId: string;
  readonly setRetainedRowId: Dispatch<SetStateAction<string | null>>;
  readonly children: ReactNode;
}) {
  if (!rowMayContainPlayableMedia(props.entry, props.expandedWorkRows)) {
    return props.children;
  }
  return (
    <ActiveMediaVisibility rowId={props.rowId} setRetainedRowId={props.setRetainedRowId}>
      {props.children}
    </ActiveMediaVisibility>
  );
}
