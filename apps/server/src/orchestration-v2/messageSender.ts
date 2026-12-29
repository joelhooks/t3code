import { ServerAuthSessionMethod } from "@t3tools/contracts/auth";
import {
  type ComposerClaims,
  isEligibleHumanRulingMessage,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  OrchestrationV2ConversationMessageJson,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ProviderUserInputAnswers } from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";

/**
 * The server's own record of who sent a message, for readers of its database. No contract names it:
 * clients never send or receive it. In memory it hangs on the message or command under a symbol,
 * which JSON and schema encoders skip, so a new way out leaks nothing by default. Only the codecs
 * here write it, as `senderStamp` in the stored JSON.
 */
const SENDER = Symbol("t3/orchestration-v2/messageSender");

const SenderSession = Schema.Struct({
  sessionId: Schema.String,
  /** How the session proves itself, and what it was issued for. */
  method: ServerAuthSessionMethod,
  subject: Schema.String,
  /** What the client called itself when it signed in; not proof of the device. */
  deviceType: Schema.optionalKey(Schema.String),
  /** Present only when the session is bound to a device key, which signed this connection. */
  proofKeyThumbprint: Schema.optionalKey(Schema.String),
});
type SenderSession = typeof SenderSession.Type;

const MessageAnswer = Schema.Struct({
  to: Schema.Literals(["question", "approval"]),
  /** Whose words the reply is, where the answers show it. The question's text is always the agent's. */
  input: Schema.optionalKey(Schema.Literals(["picked", "typed", "both"])),
});
type MessageAnswer = typeof MessageAnswer.Type;

/**
 * The client's own word that the text came from its message box, by typing, pasting or dictation.
 * Not that these are the person's exact words: a model may have cleaned up what was dictated.
 */
const TypedByPerson = Schema.optionalKey(Schema.Literal(true));

export const MessageSender = Schema.Struct({
  version: Schema.Literal(1),
  /** The client session the message came in on. Absent for everything else. */
  sentBy: Schema.optionalKey(SenderSession),
  /**
   * When `sentBy` first reached this server, by the server's clock. Present exactly when `sentBy` is,
   * and never rewritten, unlike the message's `createdAt`, which moves when the server places the
   * message again. Not part of the session, which an edit names too.
   */
  receivedAt: Schema.optionalKey(Schema.String),
  /** First Send on the client's clock. Unlike receivedAt, this time is unverified and can be any date. */
  tappedAt: Schema.optionalKey(Schema.String),
  spokenUnseen: Schema.optionalKey(Schema.Literal(true)),
  /** About the text as `sentBy` sent it, before any edit. */
  typedByPerson: TypedByPerson,
  /**
   * Oldest first. `by` is absent when the edit did not come in on a client session. An edit's
   * `typedByPerson` covers only what it changed, so the present text is vouched for when the message
   * and every one of its edits have it. A list that would grow past `MAX_EDITS` starts with one entry
   * for all the older ones: `earlier` counts them, and it names no editor and vouches for nothing.
   */
  edits: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        at: Schema.String,
        by: Schema.optionalKey(SenderSession),
        typedByPerson: TypedByPerson,
        earlier: Schema.optionalKey(Schema.Number),
      }),
    ),
  ),
  /** The message is a reply the server wrote out from an answered request. */
  answer: Schema.optionalKey(MessageAnswer),
});
export type MessageSender = typeof MessageSender.Type;

interface SenderCarrier {
  readonly [SENDER]?: MessageSender;
}

export const senderOf = (value: object): MessageSender | undefined =>
  (value as SenderCarrier)[SENDER];

/** Spread into a message or command made from `source`, where its fields are copied by name. */
export const carrySender = (source: object): SenderCarrier => {
  const sender = senderOf(source);
  return sender === undefined ? {} : { [SENDER]: sender };
};

/** The client session a command or first message came in on, and when. */
export type ClientSender = Pick<
  AuthenticatedSession,
  "sessionId" | "method" | "subject" | "deviceType" | "proofKeyThumbprint"
> & {
  /** Read before the command waits for anything, or an old message would look newer than it is. */
  readonly receivedAt: DateTime.Utc;
};

/**
 * False for the sessions this server issues to programs, which it stores as "bot". On a browser's
 * cookie "bot" is only a guess from its user agent, and some phones have it in their name.
 */
export const isPersonSession = ({
  deviceType,
  method,
}: Pick<SenderSession, "deviceType" | "method">): boolean =>
  deviceType !== "bot" || method === "browser-session-cookie";

const BY_PERSON = Symbol("t3/orchestration-v2/sentByPerson");

/** Holds `CommandSentByPerson` for this one command, so nothing its dispatch starts inherits it. */
export const withPersonMark = <C extends object>(command: C, sentByPerson: boolean): C =>
  sentByPerson ? { ...command, [BY_PERSON]: true } : command;

export const isMarkedByPerson = (command: object): boolean =>
  (command as { readonly [BY_PERSON]?: true })[BY_PERSON] === true;

type ComposerMessage = Pick<
  Extract<OrchestrationV2Command, { type: "message.dispatch" }>,
  | "createdBy"
  | "creationSource"
  | "scheduledTaskId"
  | "context"
  | "senderThreadId"
  | "linkedSender"
  | "htmlCardAction"
>;

export function acceptsComposerClaims(message: ComposerMessage): boolean {
  return (
    isEligibleHumanRulingMessage(message) &&
    !message.htmlCardAction &&
    !message.senderThreadId &&
    !message.linkedSender
  );
}

function validTapTime(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 24) return false;
  const time = DateTime.make(value);
  return Option.isSome(time) && DateTime.formatIso(time.value) === value;
}

export const withClientSender = <A extends object>(
  value: A,
  client: ClientSender,
  claims?: ComposerClaims,
): A => {
  const { sessionId, method, subject, deviceType, proofKeyThumbprint, receivedAt } = client;
  const { tappedAt, typedByPerson, spokenUnseen } = isPersonSession(client) ? (claims ?? {}) : {};
  const sender: MessageSender = {
    version: 1,
    sentBy: {
      sessionId,
      method,
      subject,
      ...(deviceType === undefined || deviceType === "unknown" ? {} : { deviceType }),
      ...(proofKeyThumbprint === undefined ? {} : { proofKeyThumbprint }),
    },
    receivedAt: DateTime.formatIso(receivedAt),
    ...(validTapTime(tappedAt) ? { tappedAt } : {}),
    // An unseen transcript can never vouch for the text, even if a client sends both claims.
    ...(spokenUnseen ? { spokenUnseen: true } : typedByPerson ? { typedByPerson: true } : {}),
  };
  return { ...value, [SENDER]: sender };
};

const FROM_CLIENT = Symbol("t3/orchestration-v2/fromClient");

/** Unlike a sender, this is about one command: neither a message nor what follows it up keeps it. */
export const withClientMark = <A extends object>(value: A): A => ({
  ...value,
  [FROM_CLIENT]: true,
});
const isFromClient = (value: object): boolean =>
  (value as { readonly [FROM_CLIENT]?: true })[FROM_CLIENT] === true;
export const carryClientMark = (source: object): object =>
  isFromClient(source) ? { [FROM_CLIENT]: true } : {};

/**
 * The id a client chose for the message this command adds. A message is stored under its id alone,
 * so taking one that exists would replace that message and its sender. The server reuses ids for its
 * own follow-ups; those carry no client mark, and no field of a command can stand in for it.
 */
export const messageIdFromClient = (
  command: OrchestrationV2ServerCommand,
): MessageId | undefined => {
  switch (command.type) {
    case "message.dispatch":
      return isFromClient(command) ? command.messageId : undefined;
    case "thread.create":
      return command.initialMessage !== undefined && isFromClient(command.initialMessage)
        ? command.initialMessage.messageId
        : undefined;
    case "thread.metadata.update":
      return isFromClient(command) ? command.continuation?.messageId : undefined;
    default:
      return undefined;
  }
};

export const MESSAGE_ID_TAKEN =
  "A message with this id already exists, so this one was not saved. The earlier message is unchanged. If this was a retry, the first send arrived: check the thread. To send something new, use a new message id.";

/** Marks what a client sent, and stamps what puts a person's words in a thread. */
export const stampCommand = <C extends OrchestrationV2Command>(
  received: C,
  client: ClientSender | undefined,
): C => {
  if (client === undefined) return received;
  const command = withClientMark(received);
  switch (command.type) {
    // A guest's words are not the sender's.
    case "message.dispatch":
      return command.guestMessageId === undefined
        ? withClientSender(command, client, acceptsComposerClaims(command) ? command : undefined)
        : command;
    case "queued-run.edit":
    case "runtime-request.respond":
    case "delegated_task.request":
      return withClientSender(command, client);
    default:
      return command;
  }
};

/** An editor that keeps switching sources would otherwise add to the message without end. */
const MAX_EDITS = 20;

const capEdits = (edits: NonNullable<MessageSender["edits"]>): typeof edits => {
  const [oldest, next, ...rest] = edits;
  return edits.length <= MAX_EDITS || oldest === undefined || next === undefined
    ? edits
    : [{ at: next.at, earlier: (oldest.earlier ?? 1) + 1 }, ...rest];
};

/** The edited message's stamp: its sender stays, and `command`'s session joins the edits. */
export const editedSender = (
  message: OrchestrationV2ConversationMessage,
  command: Extract<OrchestrationV2Command, { readonly type: "queued-run.edit" }>,
  now: DateTime.Utc,
): SenderCarrier => {
  const sender = senderOf(message) ?? { version: 1 };
  const by = senderOf(command)?.sentBy;
  const typedByPerson = by !== undefined && isPersonSession(by) && command.typedByPerson === true;
  const edits = sender.edits ?? [];
  const last = edits.at(-1);
  // A run of edits by one editor is one entry, so an editor in a loop cannot grow the message.
  // One nobody vouched for stays apart: the text it left may still be in the message.
  const repeats =
    last !== undefined &&
    last.by?.sessionId === by?.sessionId &&
    (last.typedByPerson === true) === typedByPerson;
  return {
    [SENDER]: {
      ...sender,
      edits: capEdits([
        ...(repeats ? edits.slice(0, -1) : edits),
        {
          at: DateTime.formatIso(now),
          ...(by === undefined ? {} : { by }),
          ...(typedByPerson ? { typedByPerson } : {}),
        },
      ]),
    },
  };
};

interface AnsweredQuestion {
  readonly id: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly value?: string | undefined }>;
  readonly initialAnswer?: string | undefined;
}

/**
 * Words that match what the agent offered count as picked, typed or not. Undefined when it cannot
 * be told: a reworked prefill, or files, whose paths are added to the answers.
 */
const answerInput = (
  questions: ReadonlyArray<AnsweredQuestion>,
  answers: ProviderUserInputAnswers | undefined,
  filesByQuestionId: Readonly<Record<string, ReadonlyArray<unknown>>> | undefined,
): MessageAnswer["input"] => {
  const inputs = new Set<"picked" | "typed">();
  for (const { id, options, initialAnswer } of questions) {
    const prefill = initialAnswer?.trim() || undefined;
    if ((filesByQuestionId?.[id]?.length ?? 0) > 0) return undefined;
    const answer = answers?.[id];
    // Only a checklist sends an empty list; its reply reads "None selected".
    if (Array.isArray(answer) && answer.length === 0) inputs.add("picked");
    for (const entry of Array.isArray(answer) ? answer : [answer]) {
      if (typeof entry !== "string" || entry.trim() === "") continue;
      const words = entry.trim();
      const offered =
        words === prefill ||
        options.some((option) => option.value?.trim() === words || option.label.trim() === words);
      if (!offered && prefill !== undefined) return undefined;
      inputs.add(offered ? "picked" : "typed");
    }
  }
  return inputs.size === 2 ? "both" : inputs.values().next().value;
};

/** The stamp of the message the server writes for an answered question. */
export const questionReplySender = (
  command: Extract<OrchestrationV2Command, { readonly type: "runtime-request.respond" }>,
  questions: ReadonlyArray<AnsweredQuestion>,
  answers: ProviderUserInputAnswers | undefined,
): SenderCarrier => {
  const input = answerInput(questions, answers, command.attachmentsByQuestionId);
  return {
    [SENDER]: {
      version: 1,
      ...senderOf(command),
      answer: { to: "question", ...(input === undefined ? {} : { input }) },
    },
  };
};

/** The stamp of the message the server writes for a declined approval's feedback, always typed. */
export const approvalReplySender = (command: object): SenderCarrier => ({
  [SENDER]: {
    version: 1,
    ...senderOf(command),
    answer: { to: "approval", input: "typed" },
  },
});

const StoredMessage = Schema.fromJsonString(
  OrchestrationV2ConversationMessageJson.mapFields((fields) => ({
    ...fields,
    senderStamp: Schema.optional(Schema.Unknown),
  })),
);
const encodeStored = Schema.encodeEffect(StoredMessage);
const decodeStored = Schema.decodeUnknownEffect(StoredMessage);
const decodeSender = Schema.decodeUnknownOption(MessageSender);

// A stamp this server cannot read counts as none; it never costs the message.
const readStored = (stamp: unknown): SenderCarrier => {
  const sender = stamp === undefined ? Option.none() : decodeSender(stamp);
  return Option.isNone(sender) ? {} : { [SENDER]: sender.value };
};

export const encodeMessagePayload = (message: OrchestrationV2ConversationMessage) =>
  encodeStored({ ...message, senderStamp: senderOf(message) });

export const decodeMessagePayload = (payloadJson: unknown) =>
  decodeStored(payloadJson).pipe(
    Effect.map((stored): OrchestrationV2ConversationMessage => {
      if (stored.senderStamp === undefined) return stored;
      const { senderStamp, ...message } = stored;
      return { ...message, ...readStored(senderStamp) };
    }),
  );

/** `payload` is the event's encoded payload, on its way into the event log. */
export const withStoredSender = (event: OrchestrationV2DomainEvent, payload: object): object => {
  const senderStamp = event.type === "message.updated" ? senderOf(event.payload) : undefined;
  return senderStamp === undefined ? payload : { ...payload, senderStamp };
};

/** `payload` is the event's stored payload, which the event codec read without its stamp. */
export const withLoadedSender = (
  event: OrchestrationV2DomainEvent,
  payload: unknown,
): OrchestrationV2DomainEvent => {
  if (event.type !== "message.updated") return event;
  const { senderStamp } = payload as { readonly senderStamp?: unknown };
  return senderStamp === undefined
    ? event
    : { ...event, payload: { ...event.payload, ...readStored(senderStamp) } };
};
