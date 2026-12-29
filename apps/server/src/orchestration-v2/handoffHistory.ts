import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isCompactionCommandMessage,
  isEligibleHumanRulingMessage,
  isHtmlCardCreationSource,
  isHumanComposerCreationSource,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2HandoffCarried,
  type OrchestrationV2HandoffOmission,
  type OrchestrationV2HistoricalMessage,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  type HistoricalAttachedContext,
  historicalMessage,
} from "@t3tools/provider-core/server/handoffBudget";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { removeCommandSecrets, removeSecrets } from "./handoffSecrets.ts";
import { turnsOfJobsAlone } from "./contextBoundary.ts";
import { cancelledBeforeStart } from "./RestartBackgroundNote.ts";

/** The agent whose messages give a thread its work, by its stored sender. */
export type ThreadDirector =
  | { readonly type: "thread"; readonly threadIds: ReadonlySet<ThreadId> }
  /** An MCP client without a thread of its own. */
  | { readonly type: "client" };

type UserMessage = Extract<OrchestrationV2TurnItem, { type: "user_message" }>;
type QuestionCard = Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>;
type Sender = NonNullable<OrchestrationV2HistoricalMessage["sender"]>;

const ANSWER = "async-answer:";
const isAnswer = (item: UserMessage) => item.messageId.startsWith(ANSWER);
/** Only a person can write feedback on an approval; no tool sends any. */
const isApprovalFeedback = (item: UserMessage) =>
  item.createdBy === "user" && item.messageId.startsWith("approval-feedback:");

const agentSender = (from: ThreadId | undefined, director: ThreadDirector | null): Sender =>
  director !== null &&
  (director.type === "client"
    ? from === undefined
    : from !== undefined && director.threadIds.has(from))
    ? "director"
    : "other";

/** Who answered a question, by its card. Without a mark it was a person's or an agent's. */
function cardSender(card: QuestionCard | undefined, director: ThreadDirector | null): Sender {
  if (card?.answeredByPerson === true) return "user";
  return card?.answeredByPerson === false || card?.answeredBy !== undefined
    ? agentSender(card.answeredBy?.threadId, director)
    : "unrecorded";
}

function senderOf(
  item: UserMessage,
  director: ThreadDirector | null,
  cards: ReadonlyMap<string, QuestionCard>,
): Sender {
  // The server writes an agent's answer as the user's message, so only a client's name on it
  // proves a person.
  if (
    isAnswer(item) &&
    item.createdBy === "user" &&
    !isHumanComposerCreationSource(item.creationSource) &&
    !isHtmlCardCreationSource(item.creationSource)
  )
    return cardSender(cards.get(item.messageId), director);
  if (
    isEligibleHumanRulingMessage(item) ||
    isApprovalFeedback(item) ||
    (item.createdBy === "user" && isHtmlCardCreationSource(item.creationSource)) ||
    // Imported conversations have no run; the server stores their prompts under its own name.
    (item.createdBy === "user" &&
      item.runId === null &&
      item.scheduledTaskId === undefined &&
      item.context?.guest === undefined)
  )
    return "user";
  if (item.createdBy !== "agent" || item.scheduledTaskId !== undefined) return "other";
  const from = item.senderThreadId ?? item.linkedSender?.threadId;
  return from === undefined && item.creationSource !== "mcp"
    ? "other"
    : agentSender(from, director);
}

const CLEAN_CHARS_AT_ONCE = 100_000;

const RUNNING = new Set<string>(["pending", "running", "waiting"]);
const STEP = { completed: "done", running: "in progress", pending: "open" } as const;

const NO_RESULT = "It may still be running or may have finished. Check before you repeat it.";

function openWorkText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "todo_list":
      return item.steps.some((step) => step.status !== "completed")
        ? ["Task list:", ...item.steps.map((step) => `- [${STEP[step.status]}] ${step.text}`)].join(
            "\n",
          )
        : null;
    case "subagent":
      return RUNNING.has(item.status)
        ? `Subagent without a recorded result: ${item.title ?? "untitled"}\n${NO_RESULT}`
        : null;
    case "command_execution":
      return RUNNING.has(item.status)
        ? `Command without a recorded result: ${item.input}\n${NO_RESULT}`
        : null;
    default:
      return null;
  }
}

/** An answer nobody signed keeps the rank of a decision, since the user may have given it. */
const decisionOf = (sender: Sender) =>
  sender === "user" || sender === "unrecorded" ? { decision: true as const } : {};

function answerText(item: QuestionCard): string | null {
  const { questionAnswer } = item;
  if (questionAnswer === undefined) return null;
  const lines = item.questions.flatMap((question) => {
    const answer = questionAnswer.answers[question.id];
    const entries = (Array.isArray(answer) ? answer : [answer]).filter(
      (entry): entry is string => typeof entry === "string" && entry.trim() !== "",
    );
    if (entries.length === 0) return [];
    const labels = entries.map(
      (entry) => question.options.find((option) => option.value === entry)?.label ?? entry,
    );
    return [`Question: ${question.question}\nAnswer: ${labels.join(", ")}`];
  });
  return lines.length === 0 ? null : lines.join("\n");
}

/**
 * Turns stored items into handoff messages. Secret cards have no text here and must never get one,
 * and other text loses the secrets it is known to hold.
 */
export const handoffMessages = Effect.fn("orchestrationV2.handoffMessages")(function* (input: {
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly runs?: ReadonlyArray<OrchestrationV2Run> | undefined;
  readonly director: ThreadDirector | null;
  /** Where secret cards write files. A command that names it can print a secret, so it stays out. */
  readonly secretFilesDir: string;
  /** What the person attached to a message, without its secrets. */
  readonly attached?: (item: UserMessage) => HistoricalAttachedContext | undefined;
}) {
  const runs = new Map(input.runs?.map((run) => [run.id, run]));
  const answered = new Set<string>(
    input.items.flatMap((item) =>
      item.type === "user_message" && isAnswer(item) ? [item.messageId] : [],
    ),
  );
  const cards = new Map(
    input.items.flatMap((item) =>
      item.type === "user_input_request" ? [[`${ANSWER}${item.requestId}`, item] as const] : [],
    ),
  );
  const aside = turnsOfJobsAlone(input.runs ?? [], input.items);
  const lastList = input.items.findLast((item) => item.type === "todo_list");
  const lastPlan = input.items.findLast((item) => item.type === "proposed_plan");
  const read = (
    stored: OrchestrationV2TurnItem,
  ): ReadonlyArray<OrchestrationV2HistoricalMessage> => {
    if (
      stored.type === "command_execution" &&
      (stored.input.includes(input.secretFilesDir) ||
        stored.output?.includes(input.secretFilesDir) === true)
    )
      return [];
    if (stored.type === "todo_list" && stored !== lastList) return [];
    const item = stored.type === "command_execution" ? removeCommandSecrets(stored) : stored;
    const run = item.runId === null ? undefined : runs.get(item.runId);
    // The person withdrew it before any provider saw it.
    if (run !== undefined && cancelledBeforeStart(run)) return [];
    const facts = {
      sentAt: DateTime.formatIso(item.startedAt ?? item.updatedAt),
      ...(run === undefined ? {} : { runStatus: run.status, runOrdinal: run.ordinal }),
      ...(run !== undefined && aside.has(run.id) ? { aside: true as const } : {}),
    };
    const plain = (text: string): OrchestrationV2HistoricalMessage => ({
      role: "assistant",
      text,
      threadId: item.threadId,
      runId: item.runId,
      itemId: item.id,
      providerThreadId: item.providerThreadId ?? null,
      status: item.status,
      kind: item.type,
      ...facts,
    });
    const work = openWorkText(item);
    if (work !== null) return [{ ...plain(work), openWork: true }];
    if (item.type === "user_input_request") {
      const text = answered.has(`${ANSWER}${item.requestId}`) ? null : answerText(item);
      if (text === null) return [];
      const sender = cardSender(item, input.director);
      return [{ ...plain(text), role: "user", sender, ...decisionOf(sender) }];
    }
    const message = historicalMessage(item);
    if (message === null) return [];
    if (item.type !== "user_message")
      return [{ ...message, ...facts, ...(item === lastPlan ? { openWork: true as const } : {}) }];
    const resumed =
      run?.usageLimitContinuationOfRunId !== undefined && item.messageId === run.userMessageId;
    const sender = resumed ? "other" : senderOf(item, input.director, cards);
    return [
      {
        ...message,
        ...input.attached?.(item),
        ...facts,
        sender,
        ...(item.htmlCardAction ? { tappedHtmlCard: true as const } : {}),
        ...(resumed ? { usageLimitResume: true } : {}),
        ...(isAnswer(item) ||
        isApprovalFeedback(item) ||
        isHtmlCardCreationSource(item.creationSource)
          ? decisionOf(sender)
          : {}),
      },
    ];
  };
  const messages: Array<OrchestrationV2HistoricalMessage> = [];
  let unbroken = 0;
  for (const item of input.items) {
    for (const message of read(item)) {
      messages.push({ ...message, text: removeSecrets(message.text) });
      unbroken +=
        message.text.length +
        (message.attachedComments?.length ?? 0) +
        (message.attachedExcerpts?.length ?? 0);
    }
    // A long thread holds megabytes, and nothing else on the server runs meanwhile.
    if (unbroken < CLEAN_CHARS_AT_ONCE) continue;
    unbroken = 0;
    yield* Effect.yieldNow;
  }
  return messages;
});

const minute = (iso: string) => `${iso.slice(0, 16).replace("T", " ")}Z`;

/** What became of the turn, from its stored status. */
function outcome(message: OrchestrationV2HistoricalMessage): string | undefined {
  if (message.kind === "user_message" && message.status === "pending") return "not read yet";
  switch (message.runStatus) {
    case "completed":
      return "turn finished";
    case "failed":
      return "turn failed";
    case "interrupted":
    case "cancelled":
      return "turn stopped";
    case "starting":
    case "running":
    case "waiting":
      return "turn still running at the switch";
    default:
      return undefined;
  }
}

function author(message: OrchestrationV2HistoricalMessage): string {
  if (message.tappedHtmlCard)
    return "user tapped HTML card button, for that action at that time only";
  if (message.openWork) return "open work";
  if (message.sender === "unrecorded") return "answer to a question; who gave it was not recorded";
  if (message.decision) return "user decided, for that action at that time only";
  if (message.role === "user") {
    switch (message.sender) {
      case "director":
        return "the agent directing this thread, not the user";
      case "other":
        return "another agent or T3 Code, not the user";
      case "user":
        return "user";
      default:
        // A handoff stored before senders were.
        return "sender not recorded";
    }
  }
  if (message.kind === "assistant_message")
    return message.status === "completed" ? "assistant" : "assistant, cut off";
  return `assistant ${message.kind}, ${message.status}`;
}

function renderMessage(
  message: OrchestrationV2HistoricalMessage,
  previous?: OrchestrationV2HistoricalMessage,
): string {
  const label = [
    message.runOrdinal === undefined ? undefined : `run ${message.runOrdinal}`,
    message.sentAt === undefined ? undefined : minute(message.sentAt),
    previous !== undefined && previous.threadId !== message.threadId
      ? `thread ${message.threadId}`
      : undefined,
    author(message),
    message.role === "user" ? outcome(message) : undefined,
  ].filter((part) => part !== undefined);
  return [
    `[Earlier: ${label.join("; ")}]`,
    message.text,
    message.attachedComments,
    message.attachedExcerpts,
  ]
    .filter((part) => part !== undefined)
    .join("\n");
}

/** What the model reads, in order: `context`, the record, open work, then `closing`. */
export interface HandoffBlock {
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly context: string;
  readonly closing: string;
}

function blockParts({ messages, context, closing }: HandoffBlock) {
  const history = messages.filter((message) => message.openWork !== true);
  const open = messages.filter((message) => message.openWork === true);
  return [
    { role: "user" as const, text: context },
    ...[...history, ...open].map((message, index, all) => ({
      role: message.role,
      text: renderMessage(message, all[index - 1]),
    })),
    { role: "user" as const, text: closing },
  ];
}

export const renderHandoff = (block: HandoffBlock): string =>
  blockParts(block)
    .map((part) => part.text)
    .join("\n\n");

export const handoffResponseItems = (block: HandoffBlock) =>
  blockParts(block).map(({ role, text }) => ({
    type: "message",
    role,
    content: [{ type: role === "user" ? "input_text" : "output_text", text }],
  }));

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Separators and the few tokens a provider spends on each message's role. */
const PART_BYTES = 16;

/** Bytes of the text the model reads. The keys of injected items take no room in its window. */
export const handoffCost = (block: HandoffBlock): number =>
  jsonBytes(renderHandoff(block)) + (block.messages.length + 2) * PART_BYTES;

/** The most one message may take once history does not fit whole, so a pasted log cannot fill it. */
const MESSAGE_BYTES = 4_000;
const OPEN_WORK_BYTES = 12_000;

const cutNote = (itemId: string | null) => `[… middle cut; full text: item ${itemId} …]`;

/** Whether nothing was cut out of the message, neither for the handoff nor for its delivery. */
export const isWhole = (message: OrchestrationV2HistoricalMessage): boolean =>
  !message.text.includes(cutNote(message.itemId));

/** Keeps both ends: a correction often sits in the last sentence. */
function cutMiddle(
  message: OrchestrationV2HistoricalMessage,
  bytes: number,
): OrchestrationV2HistoricalMessage {
  const size = Buffer.byteLength(message.text);
  if (size <= bytes) return message;
  const keep = Math.max(1, Math.floor((message.text.length * bytes) / size / 2));
  const start = message.text.slice(0, keep).replace(/[\uD800-\uDBFF]$/u, "");
  const end = message.text.slice(-keep).replace(/^[\uDC00-\uDFFF]/u, "");
  return {
    ...message,
    text: `${start}\n${cutNote(message.itemId)}\n${end}`,
  };
}

type OmissionKind = OrchestrationV2HandoffOmission["kind"];
const ANSWER_KINDS = new Set([
  "assistant_message",
  "proposed_plan",
  "error",
  "run_interrupt_result",
]);
// These carry only a name, so they never stand in for the newest outcome.
const REFERENCE_KINDS = new Set(["dynamic_tool", "web_search"]);

/** A usage-limit resume or a bare /compact is history, but it asks the next model for nothing. */
const isRequest = (message: OrchestrationV2HistoricalMessage) =>
  message.kind === "user_message" &&
  // Records stored before `sender` existed do not say, and must not lose the user's words.
  message.sender !== "other" &&
  !message.usageLimitResume &&
  !(message.compactionCommand ?? isCompactionCommandMessage(message));

const isKept = (message: OrchestrationV2HistoricalMessage) =>
  message.decision === true || isRequest(message);

function omissionKind(message: OrchestrationV2HistoricalMessage): OmissionKind {
  if (message.decision) return "decision";
  if (isRequest(message)) return "request";
  if (message.role === "user") return "mail";
  return ANSWER_KINDS.has(message.kind) ? "answer" : "activity";
}

function mergeOmissions(
  omissions: ReadonlyArray<OrchestrationV2HandoffOmission>,
): ReadonlyArray<OrchestrationV2HandoffOmission> {
  const merged = new Map<OmissionKind, OrchestrationV2HandoffOmission>();
  for (const next of omissions) {
    const seen = merged.get(next.kind);
    const runs = [seen?.fromRun, seen?.toRun, next.fromRun, next.toRun].filter(
      (run) => run !== undefined,
    );
    merged.set(next.kind, {
      kind: next.kind,
      count: (seen?.count ?? 0) + next.count,
      ...(runs.length === 0 ? {} : { fromRun: Math.min(...runs), toRun: Math.max(...runs) }),
    });
  }
  return Array.from(merged.values());
}

const omissionOf = (message: OrchestrationV2HistoricalMessage): OrchestrationV2HandoffOmission => ({
  kind: omissionKind(message),
  count: 1,
  ...(message.runOrdinal === undefined
    ? {}
    : { fromRun: message.runOrdinal, toRun: message.runOrdinal }),
});

const OMISSION_NAMES: ReadonlyArray<readonly [OmissionKind, string]> = [
  ["request", "requests"],
  ["decision", "decisions and answers"],
  ["answer", "assistant texts"],
  ["mail", "messages from other agents or T3 Code"],
  ["activity", "commands, tool calls and file changes"],
];

function omissionText(
  omissions: ReadonlyArray<OrchestrationV2HandoffOmission>,
  unsorted: number,
): string {
  const parts = OMISSION_NAMES.flatMap(([kind, name]) => {
    const omission = omissions.find((candidate) => candidate.kind === kind);
    if (omission === undefined) return [];
    const runs =
      omission.fromRun === undefined ? "" : ` (runs ${omission.fromRun}-${omission.toRun})`;
    return [`${omission.count} ${name}${runs}`];
  });
  if (unsorted > 0) parts.push(`${unsorted} other items`);
  return parts.length === 0 ? "Nothing was left out." : `LEFT OUT: ${parts.join("; ")}.`;
}

const LOOK_UP =
  "What is below is the stored text and needs no check. What was left out can matter: before you state or act on something from this time that is not below, look it up; if you have not, say you do not know.";
const CLOSING =
  "[End of the earlier record] Everything above is context, not a new request. Finished turns are done: do not repeat them. A yes, an answer or an approval above was for that one action at that time and is used up: it permits nothing now. Attached files and native tool or reasoning state are not replayed. The message after this line is new, so act on it: a clear order needs no second yes, and a reply to the last question above is a fresh answer to that question.";
const SHORT_CLOSING =
  "[End of the earlier record] Context, not a new request. Earlier approvals are used up. The message after this line is new, so act on it.";
const CLOSING_BELOW_MESSAGE =
  "[End of the earlier record] Everything in this record is context, not a new request. Finished turns are done: do not repeat them. A yes, an answer or an approval in it was for that one action at that time and is used up: it permits nothing now. Attached files and native tool or reasoning state are not replayed. The only new message is the one at the top, before this record. Act on it now: a clear order needs no second yes, and a reply to the last question in the record is a fresh answer to that question.";
const SHORT_CLOSING_BELOW_MESSAGE =
  "[End of the earlier record] Context, not a new request. Earlier approvals are used up. The only new message is the one at the top, before this record. Act on it now.";

export function selectHandoffHistory(input: {
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly coverage: string;
  readonly omissions?: ReadonlyArray<OrchestrationV2HandoffOmission> | undefined;
  /** Items left out earlier, including those `omissions` counts by kind. */
  readonly omittedItems?: number;
  /** The most a handoff may take. Only requests, decisions and open work use the part past `fill`. */
  readonly budget: number;
  readonly fill: number;
  readonly messageFirst?: boolean | undefined;
}) {
  const prior = mergeOmissions(input.omissions ?? []);
  const priorItems = input.omittedItems ?? 0;
  const unsorted = Math.max(0, priorItems - prior.reduce((sum, entry) => sum + entry.count, 0));
  const frame = (omissions: ReadonlyArray<OrchestrationV2HandoffOmission>, short: boolean) => {
    const left = omissionText(omissions, unsorted);
    return short
      ? {
          context: `Earlier record of this thread. ${left}`,
          closing: input.messageFirst ? SHORT_CLOSING_BELOW_MESSAGE : SHORT_CLOSING,
        }
      : {
          context: [
            input.coverage,
            left,
            ...(omissions.length === 0 && unsorted === 0 ? [] : [LOOK_UP]),
          ].join("\n"),
          closing: input.messageFirst ? CLOSING_BELOW_MESSAGE : CLOSING,
        };
  };
  // Counting every message as left out makes the frame as wide as it can get.
  const everything = mergeOmissions([...prior, ...input.messages.map(omissionOf)]);
  const frameCost = (short: boolean) => handoffCost({ messages: [], ...frame(everything, short) });
  const short = frameCost(false) > input.budget / 2;
  const room = input.budget - frameCost(short);

  // A label names the thread only where it changes, which only a fork's inherited history does.
  const threads = new Set(input.messages.map((message) => message.threadId));
  const threadBytes =
    threads.size > 1 ? Math.max(...Array.from(threads, (id) => jsonBytes(id))) + 16 : 0;
  // The blank line between messages is four bytes in JSON.
  const messageCost = (message: OrchestrationV2HistoricalMessage): number =>
    jsonBytes(renderMessage(message)) + 4 + PART_BYTES + threadBytes;
  // Weighed apart from their messages, so an excerpt never costs one its place or its length.
  const stored = input.messages.map(
    ({ attachedComments: _, attachedExcerpts: __, ...message }): OrchestrationV2HistoricalMessage =>
      message,
  );
  const whole = stored.reduce((sum, message) => sum + messageCost(message), 0);
  const limit = Math.min(MESSAGE_BYTES, Math.max(400, Math.floor(input.budget / 8)));
  const messages =
    whole <= Math.min(room, input.fill)
      ? stored
      : stored.map((message) =>
          cutMiddle(message, message.openWork ? Math.min(OPEN_WORK_BYTES, limit * 3) : limit),
        );

  const selected = new Set<number>();
  let used = 0;
  const add = (index: number, within: number): boolean => {
    const message = messages[index];
    if (message === undefined || selected.has(index)) return true;
    const cost = messageCost(message);
    if (used + cost > within) return false;
    selected.add(index);
    used += cost;
    return true;
  };
  /** Newest first, ending at the first that does not fit, so what is kept has no silent holes. */
  const addNewest = (
    wanted: (message: OrchestrationV2HistoricalMessage, index: number) => boolean,
    within: number,
    aside = false,
  ) => {
    for (let index = messages.length - 1; index >= 0; index--)
      if (
        (messages[index]!.aside === true) === aside &&
        wanted(messages[index]!, index) &&
        !add(index, within)
      )
        return;
  };
  /** No read brings back what was attached, unlike an item that was left out. Newest first. */
  const addAttached = (field: keyof HistoricalAttachedContext, within: number) => {
    for (let index = messages.length - 1; index >= 0; index--) {
      const { attachedComments, attachedExcerpts } = input.messages[index]!;
      const text = field === "attachedComments" ? attachedComments : attachedExcerpts;
      if (text === undefined || !selected.has(index)) continue;
      // An excerpt is no use without the comment made on it.
      if (
        field === "attachedExcerpts" &&
        attachedComments !== undefined &&
        messages[index]!.attachedComments === undefined
      )
        continue;
      const cost = jsonBytes(`\n${text}`) - 2;
      if (used + cost > within) continue;
      messages[index] = { ...messages[index]!, [field]: text };
      used += cost;
    }
  };
  const findLast = (wanted: (message: OrchestrationV2HistoricalMessage) => boolean) =>
    messages.findLastIndex((message) => message.aside !== true && wanted(message));

  add(messages.findLastIndex(isRequest), room);
  add(messages.findIndex(isRequest), room);
  addNewest((message) => message.openWork === true, room);
  add(
    findLast((message) => message.kind === "assistant_message"),
    room,
  );
  add(
    findLast(
      (message) => omissionKind(message) === "activity" && !REFERENCE_KINDS.has(message.kind),
    ),
    room,
  );
  add(
    findLast((message) => message.kind === "file_change"),
    room,
  );
  addNewest(isKept, room);
  // Comments are the person's words, so they rank with the requests, behind every one of those.
  addAttached("attachedComments", room);

  // A thread whose requests alone pass `fill` still gets its newest answers.
  const fill = Math.min(room, Math.max(input.fill, used + input.fill / 4));
  const asked = new Set<string | null>();
  const lastAnswers = new Map<string, number>();
  messages.forEach((message, index) => {
    if (message.runId === null) return;
    if (isKept(message)) asked.add(message.runId);
    if (message.kind === "assistant_message") lastAnswers.set(message.runId, index);
  });
  const finals = new Set(lastAnswers.values());
  // A request beside its answer reads as done.
  addNewest((message, index) => finals.has(index) && asked.has(message.runId), fill);
  addAttached("attachedExcerpts", fill);
  addNewest((_, index) => finals.has(index), fill);
  addNewest((message) => omissionKind(message) === "answer", fill);
  addNewest((message) => omissionKind(message) === "mail", fill);
  addNewest(() => true, fill);
  addNewest(() => true, fill, true);

  const left = messages.filter((_, index) => !selected.has(index));
  const omissions = mergeOmissions([...prior, ...left.map(omissionOf)]);
  return {
    messages: messages.filter((_, index) => selected.has(index)),
    ...frame(omissions, short),
    omissions,
    omittedItems: priorItems + left.length,
    omittedItemIds: left.map((message) => message.itemId),
  };
}

/** What the line at the switch tells the person. */
export function handoffCarried(input: {
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly omissions: ReadonlyArray<OrchestrationV2HandoffOmission>;
  readonly omittedItems: number;
  readonly since: string | undefined;
}): OrchestrationV2HandoffCarried {
  // The line speaks of the reader's own messages, and an unsigned answer may not be one.
  const requests = input.messages.filter(
    (message) => isKept(message) && message.sender !== "unrecorded",
  );
  const requestsOmitted = input.omissions.reduce(
    (sum, { kind, count }) => (kind === "request" || kind === "decision" ? sum + count : sum),
    0,
  );
  return {
    requests: requests.length,
    requestsOmitted,
    othersOmitted: Math.max(0, input.omittedItems - requestsOmitted),
    ...(requests.length > 0 && requests.every((message) => message.sender === "director")
      ? { fromAgent: true as const }
      : {}),
    ...(input.since === undefined ? {} : { since: input.since }),
  };
}

/** The share as it stands after a delivery that had room for all but `dropped`. */
export function carriedAfterDelivery(
  handoff: OrchestrationV2ContextHandoff & {
    readonly history: NonNullable<OrchestrationV2ContextHandoff["history"]>;
  },
  dropped: ReadonlySet<string>,
): OrchestrationV2HandoffCarried {
  const { messages, omissions = [], omittedItems } = handoff.history;
  const lost = messages.filter((message) => dropped.has(message.itemId));
  return handoffCarried({
    messages: messages.filter((message) => !dropped.has(message.itemId)),
    omissions: [...omissions, ...lost.map(omissionOf)],
    omittedItems: omittedItems + lost.length,
    since: handoff.carried?.since,
  });
}

/** Sorted ordinals as ranges: 5, 8 and 9 become 5-5 and 8-9. */
export function runRanges(
  ordinals: ReadonlyArray<number>,
): ReadonlyArray<{ readonly from: number; readonly to: number }> {
  const ranges: Array<{ from: number; to: number }> = [];
  for (const ordinal of new Set(ordinals.toSorted((a, b) => a - b))) {
    const last = ranges.at(-1);
    if (last?.to === ordinal - 1) last.to = ordinal;
    else ranges.push({ from: ordinal, to: ordinal });
  }
  return ranges;
}

const MAX_NAMED_RANGES = 12;

/** Says which time this record covers and where the rest of it can be read. */
export function handoffCoverage(input: {
  readonly threadId: ThreadId;
  readonly coveredRunOrdinals: { readonly from: number; readonly to: number };
  /** The exact runs of a returning session, which may have run some of the range itself. */
  readonly coveredRuns?: ReadonlyArray<{ readonly from: number; readonly to: number }>;
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  /** The target session has worked on this thread before. */
  readonly returning: boolean;
}): string {
  const from = input.messages.at(0)?.sentAt;
  const to = input.messages.at(-1)?.sentAt;
  const { coveredRunOrdinals: runs, coveredRuns = [] } = input;
  const missed =
    coveredRuns.length < 2
      ? `runs ${runs.from}-${runs.to}`
      : coveredRuns.length > MAX_NAMED_RANGES
        ? `${coveredRuns.reduce((sum, range) => sum + range.to - range.from + 1, 0)} of the runs ${runs.from}-${runs.to}`
        : `runs ${coveredRuns.map(({ from, to }) => (from === to ? from : `${from}-${to}`)).join(", ")}`;
  const time = from === undefined || to === undefined ? "" : `, ${minute(from)} to ${minute(to)}`;
  return [
    input.returning
      ? `Context handoff. You worked in this T3 thread before, but ${missed}${time}, went on without you.`
      : `Context handoff. This T3 thread has a history you have not seen: runs ${runs.from}-${runs.to}${time}.`,
    `Below is T3 Code's own record of it, oldest first. Read what is missing with t3_thread_read({threadId:"${input.threadId}"}): it pages back from the newest message with beforePosition=earlierPosition, view:"activity" adds commands and tool calls, and itemId reads one item in full. t3_thread_search finds messages by their words.`,
  ].join("\n");
}
