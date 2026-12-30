import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DecisionInboxItem } from "@t3tools/contracts/decisionInbox";
import {
  isEligibleHumanRulingMessage,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import {
  formatComposerContextReference,
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { DECISION_SIDE_CHAT_STARTERS } from "@t3tools/shared/decisionInbox";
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

const filler = new Set(
  [
    "ok okay okey okie okidoki okiedokie okeydokey k kk kay yes y ya yep yea yeah yup yip sure surething absolutely",
    "affirmative agreed agree approve approved alright allright fine soundsgood looksgood lgtm goahead doit go yessir ofcourse yesplease",
    "thumbsup thumbs up sounds good looks great cool awesome perfect correct right confirmed confirm ship it please thanks thank you",
    "then ahead do so that this works work for to me i with of course thing very much all well indeed now proceed no nope nah nay",
    "ja japp javisst jo okej visst gärna självklart bra tack precis kör nej einverstanden jawohl klar genau passt in ordnung bitte danke gut richtig nein",
    "sí si vale claro de acuerdo deacuerdo está bien perfecto gracias por favor correcto dale listo oui ouais daccord d accord c est bien sûr biensûr ça marche merci parfait non",
    "はい うん ええ 了解 了解です オーケー オッケー オッケイ いいよ そうです お願いします 承知しました わかりました 分かりました いいです 大丈夫です もちろん いいえ",
    "네 넵 예 응 그래 좋아 좋아요 좋습니다 알겠어 알겠습니다 맞아요 물론 ᄋᄋ ᄋᄏ 아니요",
    "tak jasne dobrze zgoda oczywiście pewnie proszę dzięki dziękuję nie sim certo tá beleza estábem esta bem com certeza obrigado obrigada pode não",
    "да ага ок окей хорошо ладно конечно согласен согласна давай договорились верно точно спасибо пожалуйста нет",
    "好 好的 是 是的 行 可以 对 對 嗯 好啊 没问题 沒問題 同意 好吧 确认 確認 没错 沒錯 当然 當然 谢谢 謝謝 不",
    "نعم हाँ हां evet igen ใช่ vâng tamam ναι כן بله",
  ]
    .join(" ")
    .split(" "),
);

function tokens(text: string) {
  return (
    text
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[\ufe0e\ufe0f\p{Cf}]/gu, "")
      .replace(/\+\s*1(?!\d)|:thumbs?_?up:|:skin-tone-\d:/gu, " ")
      .match(/[\p{L}\p{N}\p{M}]+/gu) ?? []
  );
}

function isFiller(word: string) {
  return (
    filler.has(word) ||
    /^(?:y+e+[asp]+h*|ye+a+h*|yu+p+|o+k+(?:a+y+)?|k+|(?:yes|ok|oui|ja|да|好[的啊吧]?|是的?|嗯|对|네|넵|응|はい|うん)+)$/u.test(
      word,
    )
  );
}

function bareAgreement(text: string) {
  const words = tokens(text);
  return words.every(isFiller) || isFiller(words.join(""));
}

const ordinals = [
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
  "ninth",
  "tenth",
];
const generic = new Set([
  "the",
  "an",
  "and",
  "or",
  "one",
  "option",
  "choice",
  "pick",
  "use",
  "choose",
  "take",
  "want",
  "on",
  "a",
]);

// Short direct replies need evidence for the selected option, even outside the agreement list.
// A delegated pick need not repeat the card.
export function matchesSideChatChoice(
  item: DecisionInboxItem,
  values: Readonly<Record<string, string>>,
  text: string,
) {
  const words = tokens(text);
  if (words.length > 8) return true;
  return item.choices.some((choice) => {
    const index = choice.options.findIndex((option) => option.id === values[choice.key]);
    const option = choice.options[index];
    if (!option) return false;
    const terms = new Set(
      tokens([choice.label, option.id, option.label, option.outcome].join(" ")),
    );
    return words.some(
      (word) =>
        word === ordinals[index] ||
        word.replace(/(st|nd|rd|th)$/u, "") === String(index + 1) ||
        (terms.has(word) &&
          !isFiller(word) &&
          (!generic.has(word) ||
            word === option.id.toLowerCase() ||
            word === option.label.toLowerCase())),
    );
  });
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
  runs: ReadonlyArray<OrchestrationV2Run>,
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
  const queued = new Set(
    runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
  );
  const eligible = (message: OrchestrationV2ConversationMessage) => {
    const words = (message === opening ? card.words : message.text).trim();
    if (
      queued.has(message.id) ||
      !fromPerson(message) ||
      message.attachments.length ||
      !words ||
      bareAgreement(words) ||
      DECISION_SIDE_CHAT_STARTERS.some((starter) => starter === words) ||
      (message !== opening &&
        (senderOf(message)?.typedByPerson !== true || message.context?.records.length))
    )
      return;
    return {
      messageId: message.id,
      words,
      receivedAt: received(message),
      opening: message === opening ? card : undefined,
    };
  };
  const latest = local.at(-1)!;
  const preceding = local.at(-2);
  return {
    project: card.project,
    itemId: card.itemId,
    latest: preceding && !(received(latest) > received(preceding)) ? undefined : eligible(latest),
    earlierMessageIds: () =>
      local
        .filter((message) => received(message) < received(latest) && eligible(message))
        .map((message) => message.id),
  };
}

export function currentSideChatTerms(
  item: DecisionInboxItem,
  record: RemoteCardRecord,
  message: NonNullable<NonNullable<ReturnType<typeof readSideChatMessages>>["latest"]>,
) {
  const changed = record.contentChangedAt;
  if (
    typeof changed !== "number" ||
    !Number.isSafeInteger(changed) ||
    changed < 0 ||
    !(changed <= message.receivedAt)
  )
    return false;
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
  const beforeInstruction = opening.prompt
    .replace(/\n\nHard rule: Never ask the user [^\n]+logging its value\.$/u, "")
    .replace(
      /\n\nWork on the user's note and feedback for this decision\. [^\n]+once finished\.$/u,
      "",
    );
  return opening.title === item.title && beforeInstruction.endsWith("\n\n" + options);
}

export function boundTo(record: RemoteCardRecord, scope: SideChatScope) {
  return (
    record.sideChatRef?.threadId === scope.threadId &&
    record.sideChatRef.environmentId === scope.environmentId
  );
}
