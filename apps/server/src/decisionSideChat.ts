import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DecisionInboxItem } from "@t3tools/contracts/decisionInbox";
import {
  isEligibleHumanRulingMessage,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import {
  formatComposerContextReference,
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import type { RemoteCardRecord } from "./decisionInboxRemote.ts";
import { isPersonSession, senderOf } from "./orchestration-v2/messageSender.ts";

export interface SideChatScope {
  readonly threadId: ThreadId;
  readonly environmentId: string;
}

export interface SideChatAnswer extends SideChatScope {
  readonly messageId: string;
  readonly delegated: boolean;
  readonly contentDigest: string;
  readonly choice?: string;
  readonly rows?: Readonly<Record<string, string>>;
}

const isCardContext = Schema.is(
  Schema.Struct({
    itemId: Schema.NonEmptyString,
    project: Schema.NonEmptyString,
    title: Schema.NonEmptyString,
    prompt: Schema.NonEmptyString,
  }),
);

const affirmatives = new Set(
  (
    "ok okay okey okie okidoki okiedokie okeydokey k kk kay yes y ya yep yea yeah yup yip sure surething absolutely " +
    "affirmative agreed approve approved alright allright fine soundsgood looksgood lgtm goahead doit go yessir ofcourse yesplease " +
    "ja japp javisst jo okej visst gärna einverstanden jawohl klar sí si vale claro deacuerdo oui ouais daccord biensûr " +
    "はい うん ええ 了解 了解です オーケー いいよ そうです ネ 네 예 응 그래 좋아 좋아요 알겠어 알겠습니다 ᄋᄋ ᄋᄏ " +
    "tak jasne dobrze zgoda sim certo tá beleza estábem да ага ок окей хорошо ладно конечно согласен согласна давай " +
    "好 好的 是 是的 行 可以 对 對 嗯 好啊 没问题 沒問題 同意 好吧 确认 確認 نعم हाँ evet igen ใช่ vâng"
  ).split(" "),
);

function bareAgreement(text: string) {
  const words = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]/gu, "")
    .replace(/[\ufe0e\ufe0f]/gu, "");
  return (
    !words ||
    affirmatives.has(words) ||
    /^(?:y+e+[asp]+h*|ye+a+h*|yu+p+|o+k+(?:a+y+)?|k+|yesyes|okok)$/u.test(words)
  );
}

function received(message: OrchestrationV2ConversationMessage) {
  const stamp = senderOf(message);
  return stamp?.receivedAt === undefined
    ? DateTime.toEpochMillis(message.createdAt)
    : Date.parse(stamp.receivedAt);
}

function fromPerson(message: OrchestrationV2ConversationMessage) {
  const stamp = senderOf(message);
  const session = stamp?.sentBy;
  return (
    isEligibleHumanRulingMessage(message) &&
    !message.senderThreadId &&
    !message.linkedSender &&
    !message.htmlCardAction &&
    !message.notification &&
    !message.delegatedCompletion &&
    !message.idleCompaction &&
    !message.delivery?.sender &&
    !stamp?.answer &&
    !!stamp?.receivedAt &&
    !!session &&
    isPersonSession(session) &&
    !!session.proofKeyThumbprint?.trim() &&
    (stamp.edits ?? []).every(
      (edit) =>
        edit.typedByPerson === true &&
        edit.by?.sessionId === session.sessionId &&
        edit.by.proofKeyThumbprint === session.proofKeyThumbprint &&
        isPersonSession(edit.by),
    )
  );
}

// Both clients append a single reference to the first local message. The stored record, never
// tool arguments or a pasted chip, identifies the attachment and survives a server restart.
function attachedCard(message: OrchestrationV2ConversationMessage) {
  const records = message.context?.records;
  const record = records?.[0];
  if (
    records?.length !== 1 ||
    record?.kind !== "decision" ||
    !("payload" in record) ||
    !isCardContext(record.payload) ||
    !fromPerson(message)
  )
    return;
  const { project, itemId, title, prompt } = record.payload;
  if (
    record.contextId !== toKindScopedComposerContextId("decision", project + ":" + itemId) ||
    record.label !== sanitizeComposerContextLabel(title, "decision")
  )
    return;
  const reference = formatComposerContextReference(record);
  const suffix = "\n\n" + reference;
  if (message.text !== reference && !message.text.endsWith(suffix)) return;
  const words = message.text === reference ? "" : message.text.slice(0, -suffix.length);
  if (
    words !== words.trimEnd() ||
    words.includes("t3-context:") ||
    words.includes("Help me think through this decision.") ||
    words.includes("<t3-context")
  )
    return;
  return { project, itemId, title, prompt, words };
}

export function readSideChatMessages(
  thread: OrchestrationV2AppThread,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
) {
  if (
    !thread.lineage.sideChat ||
    thread.deletedAt ||
    thread.archivedAt ||
    thread.handoff?.state === "departing" ||
    thread.handoff?.state === "departed"
  )
    return;
  // createdAt can move when a message is promoted. Never promote an older answer past a
  // newer, ineligible message (including an agent relay), or break a timestamp tie by id.
  const local = messages
    .filter((message) => message.threadId === thread.id && message.role === "user")
    .toSorted((a, b) => received(a) - received(b));
  const opening = local[0];
  if (!opening || !(received(opening) >= DateTime.toEpochMillis(thread.createdAt))) return;
  const card = attachedCard(opening);
  if (!card) return;
  const latest = local.at(-1)!;
  const preceding = local.at(-2);
  const words = (latest === opening ? card.words : latest.text).trim();
  const eligible =
    (!preceding || received(latest) > received(preceding)) &&
    fromPerson(latest) &&
    !latest.attachments.length &&
    words.length > 0 &&
    !bareAgreement(words) &&
    (latest === opening ||
      (senderOf(latest)?.typedByPerson === true && !latest.context?.records.length));
  return {
    project: card.project,
    itemId: card.itemId,
    latest: eligible
      ? {
          messageId: latest.id,
          words,
          receivedAt: received(latest),
          opening: latest === opening ? card : undefined,
        }
      : undefined,
    receivedAt: (id: string) => {
      const message = local.find((candidate) => candidate.id === id);
      return message && fromPerson(message) ? received(message) : undefined;
    },
  };
}

export function currentSideChatTerms(
  item: DecisionInboxItem,
  record: RemoteCardRecord,
  message: NonNullable<NonNullable<ReturnType<typeof readSideChatMessages>>["latest"]>,
) {
  if (record.contentChangedAt != null) {
    const changed =
      typeof record.contentChangedAt === "number"
        ? record.contentChangedAt
        : Date.parse(record.contentChangedAt);
    return Number.isFinite(changed) && changed <= message.receivedAt;
  }
  const opening = message.opening;
  if (!opening) return true;
  // Older clients store rendered options, with no digest. The app's instruction and secret
  // handling reminder follow the final choice block. Neither is part of the person's words.
  const options = item.choices
    .map((choice) =>
      [
        choice.label + ":",
        ...choice.options.map(
          (option) =>
            "- " +
            option.label +
            (choice.suggest === option.id ? " (recommended)" : "") +
            (option.outcome ? ": " + option.outcome : ""),
        ),
      ].join("\n"),
    )
    .join("\n\n");
  const prompt = opening.prompt.split("\n\nHard rule: Never ask the user").at(0) ?? "";
  const beforeInstruction =
    prompt.split("\n\nWork on the user's note and feedback for this decision.")[0] ?? "";
  return opening.title === item.title && beforeInstruction.endsWith("\n\n" + options);
}

export function boundTo(record: RemoteCardRecord, scope: SideChatScope) {
  return (
    record.sideChatRef?.threadId === scope.threadId &&
    record.sideChatRef.environmentId === scope.environmentId
  );
}
