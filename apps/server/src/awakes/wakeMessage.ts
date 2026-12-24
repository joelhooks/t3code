import { MessageId } from "@t3tools/contracts/baseSchemas";

const PREFIX = "message:awakes:";

/** One firing keeps one message id, however many times it is sent. */
export const wakeMessageId = (watchId: string, key: string): MessageId =>
  MessageId.make(`${PREFIX}${watchId}:${key}`);

/** Whether a watch sent this message. */
export const isWakeMessageId = (messageId: string): boolean => messageId.startsWith(PREFIX);
