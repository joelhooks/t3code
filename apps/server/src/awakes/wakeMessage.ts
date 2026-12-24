import { MessageId } from "@t3tools/contracts/baseSchemas";

const PREFIX = "message:awakes:";

/** One firing keeps one message id, however many times it is sent. */
export const wakeMessageId = (watchId: string, key: string): MessageId =>
  MessageId.make(`${PREFIX}${watchId}:${key}`);

/** Titles the notice of a wake that a restart left waiting for a person. */
export const WAKE_PAUSED_TITLE = "Wake paused";

/** Titles the notice of a wake that left the queue for its watch to keep until a person acts. */
export const WAKE_SET_ASIDE_TITLE = "Wake set aside";

const REPEAT_WARNING =
  "This wake may have reached you before. If you already acted on it, don't repeat it.";

export const warnsOfRepeat = (text: string): boolean => text.startsWith(REPEAT_WARNING);

/** First, so an agent reads it before it acts on the rest. */
export const withRepeatWarning = (text: string): string =>
  warnsOfRepeat(text) ? text : `${REPEAT_WARNING}\n\n${text}`;

/** Whether a watch sent this message. */
export const isWakeMessageId = (messageId: string): boolean => messageId.startsWith(PREFIX);
