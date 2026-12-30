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
import { truncate } from "@t3tools/shared/String";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import type { EditSnapshot, PersonEdit, RemoteCardRecord } from "./decisionInboxRemote.ts";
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
    "ok okay okey okie okidoki okiedokie okeydokey kk kay yes ya yep yea yeah yup yip sure surething absolutely",
    "affirmative agreed agree approve approved alright allright fine soundsgood looksgood lgtm goahead doit go yessir ofcourse yesplease",
    "thumbsup thumbs up sounds good looks great cool awesome perfect correct confirmed confirm it please thanks thank you",
    "do so works course well indeed proceed no nope nah nay",
    "love nice done excellent not",
    "ja japp javisst jo okej visst gärna självklart bra tack precis kör nej einverstanden jawohl klar genau passt in ordnung bitte danke gut richtig nein",
    "sí si vale claro de acuerdo deacuerdo está bien perfecto gracias por favor correcto dale listo oui ouais daccord accord est bien sûr biensûr ça marche merci parfait non bon très je suis hazlo adelante estoy alles klingt tudo concordo låter gör det",
    "はい うん ええ 了解 了解です オーケー オッケー オッケイ いいよ そうです お願いします 承知しました わかりました 分かりました いいです 大丈夫です もちろん いいえ いいですね それでお願いします",
    "네 넵 예 응 그래 좋아 좋아요 좋습니다 알겠어 알겠습니다 맞아요 물론 ᄋᄋ ᄋᄏ 아니요 그렇게 해 좋네요",
    "tak jasne dobrze zgoda oczywiście pewnie proszę dzięki dziękuję nie sim certo tá beleza estábem esta bem com certeza obrigado obrigada pode não",
    "да ага ок окей хорошо ладно конечно согласен согласна давай договорились верно точно спасибо пожалуйста нет отлично сделай это",
    "好 好的 是 是的 行 可以 对 對 嗯 好啊 没问题 沒問題 同意 好吧 确认 確認 没错 沒錯 当然 當然 谢谢 謝謝 不 可以的 就这样",
    "نعم हाँ हां ठीक है evet igen ใช่ vâng tamam ναι כן بله",
  ]
    .join(" ")
    .split(" "),
);

function tokens(text: string): readonly string[] {
  const normalized = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\ufe0e\ufe0f\p{Cf}]/gu, "")
    .replace(/\b[cd]['’](?=est\b|accord\b)/gu, "")
    .replace(/n['’]t\b/gu, " not")
    .replace(/['’](?:s|m|re)\b/gu, "")
    .replace(/\+\s*1(?!\d)|:thumbs?_?up:|:skin-tone-\d:/gu, " ");
  return normalized.match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
}

function isFiller(word: string) {
  return (
    filler.has(word) ||
    /^(?:y+e+[asp]+h*|ye+a+h*|yu+p+|o+k+(?:a+y+)?|k{2,}|(?:yes|ok|oui|ja|да|好[的啊吧]?|是的?|嗯|对|네|넵|응|はい|うん)+)$/u.test(
      word,
    )
  );
}

// These complete ordinary agreements but can also name a choice on their own.
const neutral = new Set(
  "then work right all now ahead that this for to me with of thing very much is let send ship make problem idea".split(
    " ",
  ),
);

function optionText(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/’/gu, "'")
    .replace(/\s+/gu, " ")
    .replace(/[.!。…]+$/u, "");
}

function exactOption(choice: DecisionInboxItem["choices"][number], text: string) {
  const normalized = optionText(text);
  return choice.options.filter((option) =>
    [option.id, option.label].some((value) => optionText(value) === normalized),
  );
}

function bareAgreement(text: string, item?: DecisionInboxItem) {
  const words = tokens(text);
  const phrase = words.join(" ");
  if (words.length === 1 && (neutral.has(phrase) || /^[iky]$/u.test(phrase))) {
    // The first read locates the card. Get and the final read can check its actual labels.
    return (
      item !== undefined && !item.choices.some((choice) => exactOption(choice, text).length === 1)
    );
  }
  return (
    words.every((word) => isFiller(word) || neutral.has(word) || word === "i") ||
    isFiller(words.join("")) ||
    phrase === "sounds like a plan" ||
    phrase === "w porządku"
  );
}

export function isSideChatQuestion(text: string, words = tokens(text)) {
  return (
    /[?？؟]/u.test(text) ||
    /^(?:what|whats|which|why|whys|how|hows|who|whos|where|wheres|when|is|are|does|did|can|could|should|explain|wdyt)$/u.test(
      words[0] ?? "",
    )
  );
}

// Match a whole request. A verb inside a question, a deferral or a request about
// another object cannot authorize withdrawal.
const closeCommand =
  /^(?:(yes|yeah|yep|ok|okay|no|nope|yes please|please|pls|(?:please )?go ahead and|let's|lets|just)(?:, ?| ))?(close|withdraw|cancel|dismiss|drop|archive|kill|abort|scratch|forget|skip)(?: (it|this|that|(?:this|that|the) one|(?:(?:this|that|the) )?(card|request|decision)))?(?: now)?$/u;
const closeRequests = [
  /^(laisse tomber) cette carte$/u,
  /^(?:never ?mind|nvm|(?:i |we )?(?:don't|dont|do not) need(?: this| it| this card)?(?: anymore)?|(?:this is |it's |it is )?(?:no longer (?:needed|relevant)|not needed(?: anymore)?|(?:already )?(?:handled|resolved|taken care of)|already done))$/u,
  /^(?:bitte )?(?:(?:die|diese) karte )?(schließen|zurückziehen|abbrechen|verwerfen|archivieren)$/u,
  /^(?:(?:bitte )?(schließ|schließe) (?:das|die karte|diese karte)(?: bitte)?|(?:schon )?erledigt)$/u,
  /^(?:(?:por favor )?(cierra|retira|cancela|descarta|archiva)(?: esto| (?:la|esta) tarjeta)?|ya está resuelto|ya no hace falta)(?: por favor)?$/u,
  /^(ciérrala|ciérralo)(?: por favor)?$/u,
  /^(?:(?:s'il te plaît )?(ferme|retire|annule|archive)(?: ça| (?:la|cette) carte|-la)?|laisse tomber|déjà réglé|plus besoin)(?: s'il te plaît)?$/u,
  /^(?:(?:(?:これ|このカード|カード)を)?(閉じて|取り下げて|キャンセルして|却下して|アーカイブして)(?:ください)?|解決済み|もう不要です)$/u,
  /^(閉じる)$/u,
  /^(?:(?:(?:이 카드|카드|이거)(?:를)? )?(닫아|취소해|취소|철회해|보관해)(?: 줘|줘| 주세요|주세요|요)?|이미 해결됨|이미 처리했어)$/u,
  /^(?:(zamknij|wycofaj|anuluj|odrzuć|zarchiwizuj)(?: to| tę kartę)?(?: proszę)?|już załatwione|już niepotrzebne)$/u,
  /^(?:(feche|fecha|retire|cancele|cancela|dispense|arquive)(?: isso| (?:o|este|esse) cartão)?|já resolvido|não preciso mais)(?: por favor)?$/u,
  /^(?:(?:пожалуйста )?(закройте|закрой|отзови|отмени|отклони|архивируй)(?: это| (?:эту )?карточку)?|уже решено|больше не нужно)$/u,
  /^(?:(stäng|avbryt|avvisa|arkivera|dra tillbaka)(?: det| detta| kortet| det här kortet)?|redan klart|behövs inte längre)$/u,
  /^(?:(?:请|請)?(关闭|關閉|撤回|取消|忽略|归档|歸檔)(?:这张卡片?|這張卡片?|这个|這個|卡片|它)?|已处理|已處理|已解决|已解決|不需要了|不用了)$/u,
];

// Stems only veto ambiguous requests. Only a whole command above can authorize withdrawal.
const cancelAction = /^(?:cancel|annul|anul|abbrech|avbryt|отмен)|キャンセル|취소|取消/u;
const closeActions = [
  cancelAction,
  /^(?:clos(?:e[sd]?|ing)$|ci[eé]rr|cerr|fech|ferm|schließ|zamk|stäng|закр)|閉じ|닫|关闭|關閉/u,
  /^(?:withdraw|withdrew|retir|zurückzieh|wycof|dra tillbaka|отозв|отзов)|取り下げ|철회|撤回/u,
  /^(?:archiv|arquiv|zarchiw|arkiver|архив)|アーカイブ|보관|归档|歸檔/u,
  /^(?:dismiss|descart|dispens|verwerf|odrzuc|odrzuć|avvis|отклон)|却下|忽略/u,
  /^(?:drop(?:s|ped|ping)?|delet(?:e[sd]?|ing)|remov(?:e[sd]?|ing))$/u,
  /^abort(?:s|ed|ing)?$/u,
  /^kill(?:s|ed|ing)?$/u,
];

function cardMentions(item: DecisionInboxItem, word: string) {
  const action = closeActions.find((pattern) => pattern.test(word));
  const mentions = (value: string) => {
    const words = tokens(value.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2"));
    return (
      words.some((token) => token === word || action?.test(token)) ||
      (word.includes(" ") && words.join(" ").includes(word))
    );
  };
  return (
    mentions(item.title) ||
    item.choices.some(
      (choice) =>
        mentions(choice.label) ||
        choice.options.some(
          (option) => mentions(option.id) || mentions(option.label) || mentions(option.outcome),
        ),
    )
  );
}

const statusStop = new Set(["already", "this", "longer", "anymore"]);
const settled = /^(?:done|handled|resolved|taken)$/u;

function statusFitsOption(item: DecisionInboxItem, directive: string) {
  const status = tokens(directive).filter((word) => word.length > 3 && !statusStop.has(word));
  return item.choices.some((choice) =>
    choice.options.some((option) =>
      tokens(option.id + " " + option.label).some((token) =>
        status.some(
          (word) =>
            token.slice(0, 4) === word.slice(0, 4) || (settled.test(token) && settled.test(word)),
        ),
      ),
    ),
  );
}

function withdrawal(text: string) {
  if (/\p{Cf}/u.test(text)) return;
  const request = text
    .normalize("NFC")
    .toLowerCase()
    .trim()
    .replace(/’/gu, "'")
    .replace(/\s+/gu, " ")
    .replace(/[.!。…]+$/u, "")
    .replace(/,? (?:please|pls|thanks|thank you|thx)$/u, "");
  const direct = withdrawalDirective(request);
  if (direct) return direct;
  const reason =
    / (?:i paid|(?:i |we |it's |it is )?already (?:paid(?: another way)?|handled|done|resolved|taken care of)(?: it| this)?|(?:i |we )?(?:don't|dont|do not) need (?:it|this)(?: anymore)?|no longer needed|not needed|resolved)$/u.exec(
      request,
    );
  if (!reason) return;
  const prefix = request.slice(0, reason.index);
  const directive = prefix.replace(/(?:[,.:;!]| [-–—])$/u, "");
  const match = withdrawalDirective(directive);
  // "Cancel no longer needed" authorizes neither a withdrawal nor a fuzzy pick of Cancel.
  return match && prefix === directive ? "ambiguous" : match;
}

function withdrawalDirective(directive: string) {
  const named = /^(never ?mind|nvm)(?:, ?close)? (this|the) card$/u.exec(directive);
  if (named) return { directive, verb: named[1], card: "card", explicit: named[2] === "this" };
  const command = closeCommand.exec(directive);
  if (command) {
    const [, lead, verb, target, card] = command;
    if (!verb || (lead && !target) || (verb === "skip" && !card)) return;
    return { directive, lead, verb, card, explicit: target?.startsWith("this ") && !!card };
  }
  for (const pattern of closeRequests) {
    const match = pattern.exec(directive);
    if (match) {
      return {
        directive,
        verb: match[1],
        card: undefined,
        explicit:
          /diese karte|esta tarjeta|cette carte|このカード|이 카드|tę kartę|est[ea] cartão|esse cartão|эту карточку|det här kortet|[这這][张張]卡/u.test(
            match[0],
          ),
      };
    }
  }
}

export function isSideChatCloseRequest(
  text: string,
  item?: DecisionInboxItem,
  options?: { readonly followUp?: boolean },
) {
  const request = withdrawal(text);
  if (!request || request === "ambiguous") return false;
  // After the opener, the person may be dropping their last question.
  if (options?.followUp && !request.card && !request.explicit) {
    const action = request.verb ?? request.directive;
    if (/^(?:never ?mind|nvm|laisse tomber|forget|scratch|abort|drop)\b/u.test(action))
      return false;
    if (
      cancelAction.test(action) &&
      !/karte|tarjeta|carte|カード|카드|cartão|карточку|kortet|卡片/u.test(request.directive)
    )
      return false;
  }
  if (!item) return true;
  const command = request.lead
    ? request.directive.slice(request.lead.length).replace(/^,? */u, "")
    : request.directive;
  if (
    item.choices.some((choice) =>
      [text, request.directive, command, command.replace(/ now$/u, "")].some(
        (words) => exactOption(choice, words).length,
      ),
    )
  )
    return false;
  if (request.explicit) return true;
  // "The card" may be the bank card being cancelled.
  if (request.card) return !cardMentions(item, request.card);
  return request.verb
    ? !cardMentions(item, request.verb)
    : !statusFitsOption(item, request.directive);
}

// Only a complete handoff authorizes a pick. Indifference is a lead-in, never
// something to strip from the middle of a discussion.
function delegatedPick(text: string, item?: DecisionInboxItem) {
  const request = text.replace(/(?:[🙏👍👏🙂😊🙌🤝❤][\ufe0f\p{Emoji_Modifier}]*)+$/u, "").trimEnd();
  const normalized = request.normalize("NFKC").toLowerCase().replace(/’/gu, "'");
  // "I'm not sure it's your call" questions the handoff. A pause starts a new clause.
  if (/\b(?:know|mind|not[\s-]+sure|idk)[^\S\r\n]+(?:it'?s|your|up\s+to|what)\b/u.test(normalized))
    return false;
  const phrase = normalized
    .replace(/\b(know|sure|idk) *[:;]/gu, "$1 ")
    .replace(/[,.!。、…–—\s-]+/gu, " ")
    .trim()
    .replace(/^(?:(?:ok|okay|yes|yeah|yep|sure|please|pls|just|hey) )+/u, "")
    .replace(
      /^(?:(?:i )?(?:don't|dont|do not) (?:really )?(?:care|mind|know)|(?:it )?(?:doesn't|doesnt|does not) matter|(?:i'm |i am )?not sure|idk|fuck it) /u,
      "",
    )
    .replace(/^(?:please |pls |just )+/u, "")
    .replace(/ (?:please|pls|thanks|thank you|thx)$/u, "");
  const handoff = (value: string) =>
    optionText(value)
      .replace(/^(?:(?:it'?s|let'?s|you|just|please|pls|ok|okay|yes|yeah|yep|sure|hey)[, ]+)+/u, "")
      .replace(/ for me$/u, "")
      .trim();
  const command = handoff(phrase);
  if (
    item?.choices.some(
      (choice) =>
        [text, request, phrase].some((words) => exactOption(choice, words).length) ||
        choice.options.some(
          ({ id, label }) => handoff(id) === command || handoff(label) === command,
        ),
    )
  )
    return false;
  return (
    /^(?:can|could|would|will) you (?:just |please )?(?:pick|choose|decide)(?: one)?(?: for me)?[?؟]?$/u.test(
      phrase,
    ) ||
    /^(?:(?:you )?(?:pick|choose|decide)(?: one)?(?: for me)?|(?:it'?s )?(?:your call|up to you)|your pick|pick whichever|whatever you recommend|(?:do )?whatever you think(?: is best)?|surprise me|dealer'?s choice)$/u.test(
      phrase,
    ) ||
    /^(?:(?:(?:let'?s )?go with|use|take) your (?:rec|recommendation|suggestion)|(?:do|go with) what you (?:recommend|suggest))$/u.test(
      phrase,
    ) ||
    /^(?:(?:wähl|wähle|entscheide)(?: du| für mich)?|deine wahl|deine entscheidung|elige(?: tú| por mí)?|tú decides|choisis|décide|à toi de choisir|(?:ty )?(?:wybierz|zdecyduj)|twój wybór|escolha|escolhe|decida|você decide|(?:выбери|реши)(?: за меня)?|на твой выбор|välj|bestäm|du väljer|du bestämmer)$/u.test(
      phrase,
    ) ||
    /^(?:選んで|決めて|お?任せ(?:します|ます|る)|(?:골라|정해|결정해)(?: ?줘)?|你选|你来选|你来决定|帮我选|你决定|你選|你來選|你來決定|幫我選)$/u.test(
      phrase,
    )
  );
}

const numbers = ["one", "two", "three", "four", "five"];
const numberPrefixes = new Set(["option", "choice", "number", "pick", "take", "use", "choose"]);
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
]);

export function matchesSideChatChoice(
  item: DecisionInboxItem,
  values: Readonly<Record<string, string>>,
  text: string,
  delegated = false,
) {
  const request = withdrawal(text);
  if ((!request && isSideChatEditRequest(text)) || mixedSideChatEdit(text)) return false;
  if (request && (request === "ambiguous" || delegated || request.verb === request.directive))
    return false;
  if (delegated) return delegatedPick(text, item);
  const words = tokens(text);
  if (words.includes("not") || words.includes("never")) return false;
  if (isSideChatQuestion(text, words)) return false;
  return item.choices.every((choice) => {
    const index = choice.options.findIndex((option) => option.id === values[choice.key]);
    const option = choice.options[index];
    if (!option) return false;
    // A full label like "Cancel request" is a pick. Never infer one from a withdrawal.
    if (request?.verb && optionText(option.label) !== optionText(text)) return false;
    const exact = exactOption(choice, text);
    if (exact.length) return exact.length === 1 && exact[0] === option;
    const terms = (candidate: typeof option) =>
      tokens([candidate.id, candidate.label, candidate.outcome].join(" "));
    const distinct = new Set(terms(option));
    for (const other of choice.options) {
      if (other === option) continue;
      for (const term of terms(other)) distinct.delete(term);
    }
    return words.some(
      (word, position) =>
        (item.choices.length === 1 &&
          (word === ordinals[index] ||
            (word === numbers[index] &&
              (position === 0 || numberPrefixes.has(words[position - 1]!))) ||
            word.replace(/(st|nd|rd|th)$/u, "") === String(index + 1))) ||
        (distinct.has(word) &&
          !isFiller(word) &&
          !neutral.has(word) &&
          (word === "a"
            ? position === words.length - 1 || words[position - 1] === "option"
            : !generic.has(word) ||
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
  item?: DecisionInboxItem,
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
    const words = message === opening ? card.words : message.text;
    const trimmed = words.trim();
    const stamp = senderOf(message);
    if (
      queued.has(message.id) ||
      !fromPerson(message) ||
      message.attachments.length ||
      !trimmed ||
      (bareAgreement(trimmed, item) && !delegatedPick(trimmed)) ||
      DECISION_SIDE_CHAT_STARTERS.some((starter) => starter === trimmed) ||
      (message !== opening && (stamp?.typedByPerson !== true || message.context?.records.length))
    )
      return;
    return {
      messageId: message.id,
      words,
      paired:
        stamp?.sentBy?.method === "dpop-access-token" &&
        (stamp.sentBy.subject === "one-time-token" || stamp.sentBy.subject === "cloud-connect") &&
        !stamp.spokenUnseen,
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

// The attachment stores formatAskHomeDecisionPrompt text. The content digest omits
// displayed terms such as the reason, stakes and facts.
function sideChatCardPrompt(item: DecisionInboxItem) {
  const desk = item.desk?.trim();
  const status = item.statusSummary?.trim();
  const details = [`Item: ${item.itemId} (${item.project})`];
  if (desk) details.push(`Desk: ${desk}`);
  details.push(`Kind: ${item.kind}, ${item.urgency}${item.dueBy ? `, due ${item.dueBy}` : ""}`);
  if (status) details.push(`Status: ${status}`);
  if (item.why) details.push(`Why: ${item.why}`);
  if (item.stakes) details.push(`Stakes: ${item.stakes}`);
  if (item.reversible) {
    const { value, why } = item.reversible;
    details.push(`Reversible: ${value ? "yes" : "no"}${why ? `, ${why}` : ""}`);
  }
  if (item.assumes?.length) details.push(`Assumes: ${item.assumes.join("; ")}`);
  if (item.refs.length) details.push(`Refs: ${item.refs.join(", ")}`);

  const sections = [
    "Help me think through this decision. Don't answer it or act on it for me.",
    `## ${item.title.replace(/\s+/gu, " ").trim()}`,
    details.join("\n"),
  ];
  if (item.facts?.length) {
    sections.push("Facts:\n" + item.facts.map(({ k, v }) => `- ${k}: ${v}`).join("\n"));
  }
  if (item.body.trim()) sections.push(truncate(item.body, 2_000));
  for (const choice of item.choices) {
    const options = choice.options.map((option) => {
      const recommended = choice.suggest === option.id ? " (recommended)" : "";
      return `- ${option.label}${recommended}${option.outcome ? `: ${option.outcome}` : ""}`;
    });
    sections.push([`${choice.label}:`, ...options].join("\n"));
  }
  if (item.rows) {
    sections.push(
      `${item.rows.label}:\n${item.rows.items.map((row) => `- ${row.label}`).join("\n")}`,
    );
  }
  if (item.guard) sections.push(`Exact ${item.guard.class} specifics:\n${item.guard.specifics}`);
  return sections.join("\n\n");
}

// Quick notes predate the wake instruction, and older clients omitted the secret reminder.
// Match whole suffixes so a similar paragraph in the card is still checked.
const originalNote =
  "\n\nWork on the user's note and feedback for this decision. Investigate or draft what they asked for, then reply concisely with what you found or recommend so they can decide.";
const noteWithWake =
  originalNote +
  " If decision annotation or wake tools are available, record your summary and wake the card once finished.";
const secretReminder =
  "\n\nHard rule: Never ask the user to type a password, passcode, OTP, API key, or secret in chat, and never accept or run a command with a secret typed in chat (chat messages are persisted in transcripts). If the user offers to type one, stop them before they send it, never use it, and direct them to `request_secret`, the composer Add Secret action, or an interactive terminal pane instead. When the user proactively attaches a secret file reference via Add Secret, consume it from that file path without ever echoing, printing, or logging its value.";
const sideChatPromptEndings = new Set([
  "",
  originalNote,
  noteWithWake,
  secretReminder,
  noteWithWake + secretReminder,
]);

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
  if (opening.title !== item.title) return false;
  const prompt = sideChatCardPrompt(item);
  return (
    opening.prompt.startsWith(prompt) &&
    sideChatPromptEndings.has(opening.prompt.slice(prompt.length))
  );
}

export function boundTo(record: RemoteCardRecord, scope: SideChatScope) {
  return (
    record.sideChatRef?.threadId === scope.threadId &&
    record.sideChatRef.environmentId === scope.environmentId
  );
}

export const SideChatEditPatch = Schema.Struct({
  title: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(90))),
  statusSummary: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(150))),
  why: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)),
  facts: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          label: Schema.NonEmptyString.check(Schema.isMaxLength(80)),
          value: Schema.NonEmptyString.check(Schema.isMaxLength(1000)),
        }),
      ),
    ),
  ),
  dropChoice: Schema.optionalKey(Schema.NonEmptyString),
});
const isEditPatch = Schema.is(SideChatEditPatch);
export type SideChatEditPatch = typeof SideChatEditPatch.Type;

export interface SideChatEdit extends SideChatScope {
  readonly messageId: string;
  readonly contentDigest: string;
}

const editVerb =
  /^(?:change|edit|update|set|rewrite|shorten|rename|replace|fix|add|remove|delete|drop|clear|revise|reword|correct|trim|make)\b/u;
const removeVerb = /^(?:remove|delete|drop|clear)\b/u;

function editWords(text: string) {
  return optionText(text)
    .replace(/^(?:please |just )+/u, "")
    .replace(/,? please$/u, "");
}

export function isSideChatEditRequest(text: string) {
  const words = editWords(text);
  return editVerb.test(words) || /^(?:undo|take back|revert|restore|put .+ back)\b/u.test(words);
}

// A quoted replacement can itself be a question or a command.
function editCommand(text: string) {
  return editWords(text.replace(/"[^"]*"|“[^”]*”|‘[^’]*’|(?<!\w)'[^']*'(?!\w)/gu, "«value»"));
}

export function mixedSideChatEdit(text: string) {
  const command = editCommand(text);
  return (
    /\b(?:go with|pick|choose|select|vote for|opt for|approve|answer|submit|close|withdraw|cancel the card|use option|take option)\b/u.test(
      command,
    ) &&
    /\b(?:change|edit|drop|remove|delete|update|rename|shorten|set|clear|undo|restore)\b/u.test(
      command,
    )
  );
}

function namedOption(options: readonly { id: string; label: string }[], name: string) {
  const target = optionText(name).replace(/^(?:the )?(?:option|choice) /u, "");
  if (
    /^(?:it|this|that|one|(?:the |this |that )?(?:one|card|request|decision|option|choice))$/u.test(
      target,
    )
  )
    return;
  const position = /^[a-z]$/u.test(target) ? target.charCodeAt(0) - 97 : ordinals.indexOf(target);
  const matches = options.filter(
    ({ id, label }, index) =>
      index === position || optionText(id) === target || optionText(label) === target,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function canDrop(item: DecisionInboxItem, id: string, command: string) {
  const question = item.choices[0];
  if (!question || item.rows || item.choices.length !== 1 || question.key !== "choice")
    return false;
  const name = /^(?:drop|remove|delete) (.+)$/u.exec(command)?.[1];
  if (!name || namedOption(question.options, name)?.id !== id) return false;
  const real = question.options.filter(
    (option) =>
      ![option.id, option.label].some((value) => /^(?:later|skip)$/u.test(optionText(value))),
  );
  return real.length >= 3 && real.some((option) => option.id === id);
}

export function newestOpenEdit(edits: readonly PersonEdit[]) {
  const takenBack = new Set<string>();
  for (let index = edits.length - 1; index >= 0; index--) {
    const edit = edits[index]!;
    if (edit.takesBack !== undefined) takenBack.add(edit.takesBack);
    else if (!takenBack.has(edit.saidInChat.messageId)) return edit;
  }
}

export function matchesSideChatTakeBackEdit(text: string, edit?: PersonEdit) {
  const command = editWords(text);
  if (/^(?:undo|take back|revert) (?:that|the|my|the last|my last|this) edit$/u.test(command))
    return true;
  const { before, after } = edit ?? {};
  if (/^(?:undo|revert|take back) (?:that|the|my) title change$/u.test(command))
    return !edit || (!!before && !!after && before.title !== after.title);
  const option =
    /^(?:put (?:option|choice) (.+) back|restore (?:option|choice) (.+)|undo dropping (.+))$/u.exec(
      command,
    );
  const name = option?.[1] ?? option?.[2] ?? option?.[3];
  if (!name || /[?？؟]|\b(?:not|never|later|tomorrow|and|or)\b/u.test(name)) return false;
  if (!edit) return /^[\p{L}\p{N}_-]+$/u.test(name);
  if (!isSnapshot(before) || !isSnapshot(after)) return false;
  const target = namedOption(
    before.choices.map(({ value, label }) => ({ id: value, label })),
    name,
  );
  return !!target && !after.choices.some(({ value }) => value === target.id);
}

const links =
  /(?:https?:\/\/|www\.)[^\s<>"“”]+|(?<![\w.+-])[\w.+-]+@[\w.-]+\.\w+|(?<![\w.-])(?:[\w-]+\.)+[a-z]{2,}(?:\/[^\s<>"“”]*)?/giu;
const dates =
  /\b(?:(?:\d{1,2}(?:st|nd|rd|th)? +)?(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\.? +\d{1,2}(?:st|nd|rd|th)?)?(?:,? +\d{4})?|monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|today|yesterday)\b/giu;
const quantities =
  /(?:(?:\p{Sc}|USD|EUR|GBP|CAD|AUD|JPY) *)?[+-]?\p{N}+(?:[.,:/-]\p{N}+)*(?:%|[km]\b| *(?:\p{Sc}|USD|EUR|GBP|CAD|AUD|JPY|dollars?|euros?|pounds?))?/giu;

function details(text: string) {
  const normalized = text.normalize("NFKC");
  return [links, dates, quantities]
    .flatMap((pattern) => normalized.match(pattern) ?? [])
    .map((detail) => detail.replace(/[.,!?)]+$/u, ""));
}

const isFact = Schema.is(Schema.Struct({ k: Schema.String, v: Schema.String }));

// Mapping for display trims strings and skips malformed entries. A full-list write must preserve both.
export function sameEditFacts(
  raw: RemoteCardRecord["facts"],
  displayed: DecisionInboxItem["facts"],
) {
  if (raw === undefined) return !displayed?.length;
  return (
    Array.isArray(raw) &&
    raw.length === (displayed?.length ?? 0) &&
    raw.every(
      (fact, index) =>
        isFact(fact) && fact.k === displayed?.[index]?.k && fact.v === displayed?.[index]?.v,
    )
  );
}

function factChangeAllowed(
  item: DecisionInboxItem,
  next: SideChatEditPatch["facts"],
  clauses: readonly string[],
  grounded: (value: string) => boolean,
) {
  const current = item.facts ?? [];
  const clear = clauses.some((part) =>
    /^(?:clear|delete|remove|drop) (?:all )?(?:the )?facts$/u.test(part),
  );
  if (!next?.length && clear) return current.length > 0;
  if (!next) return false;
  const byLabel = new Map(current.map(({ k, v }) => [k, v]));
  const labels = new Set(next.map(({ label }) => label));
  if (byLabel.size !== current.length || labels.size !== next.length) return false;
  const kept = current.filter(({ k }) => labels.has(k));
  let index = 0;
  let changed = false;
  const named = (label: string, remove: boolean) =>
    clauses.some((part) => {
      if (!editVerb.test(part) || removeVerb.test(part) !== remove) return false;
      if (part.startsWith("drop ") && !/\bfact\b/u.test(part)) return false;
      const subject = part
        .replace(editVerb, "")
        .trim()
        .replace(/^(?:the |a )/u, "")
        .replace(/^facts?[: ]+ */u, "")
        .split(/ (?:to|with|as) |[:=]/u)[0]!
        .replace(/ fact$/u, "");
      return (
        subject === label.toLowerCase() &&
        (/\bfacts?\b/u.test(part) || !/^(?:title|why|status|summary|option|choice)$/u.test(subject))
      );
    });
  for (const { k } of current) {
    if (labels.has(k)) continue;
    if (!named(k, true)) return false;
    changed = true;
  }
  for (const { label, value } of next) {
    if (!label.trim() || !value.trim()) return false;
    if (byLabel.has(label) && kept[index++]?.k !== label) return false;
    if (byLabel.get(label) === value) continue;
    if (!named(label, false) || !grounded(label) || !grounded(value)) return false;
    changed = true;
  }
  return changed;
}

export function matchesSideChatEdit(
  item: DecisionInboxItem,
  patch: SideChatEditPatch,
  text: string,
) {
  const command = editCommand(text);
  if (
    !editVerb.test(command) ||
    mixedSideChatEdit(text) ||
    /[?？؟]|\b(?:not|never|don't|dont|later|tomorrow|maybe|unless|if|instead|or)\b/u.test(
      command,
    ) ||
    !isEditPatch(patch) ||
    !Object.keys(patch).length ||
    Object.keys(patch).some((key) => !Object.hasOwn(SideChatEditPatch.fields, key))
  )
    return false;
  const clauses = command.split(/(?:, *|; *| and )(?:and )?(?:also )?/u);
  const replacement = /\b(?:to|as|with)\s+["“‘'](.+)["”’']\s*[.!]?\s*$/iu.exec(text);
  const sources = [
    text,
    item.title,
    item.body,
    item.why,
    item.statusSummary,
    item.stakes,
    item.dueBy,
    ...item.refs,
    ...(item.assumes ?? []),
    ...(item.facts ?? []).flatMap(({ k, v }) => [k, v]),
    ...item.choices.flatMap((choice) => [
      choice.label,
      ...choice.options.flatMap(({ label, outcome }) => [label, outcome]),
    ]),
  ];
  const known = new Set(sources.flatMap((value) => (value ? details(value) : [])));
  const grounded = (value: string) => details(value).every((detail) => known.has(detail));
  const fields = {
    title: /^(?:title|headline)\b/u,
    statusSummary: /^(?:status(?: summary)?|summary|statussummary)\b/u,
    why: /^(?:why|reason|rationale)\b/u,
  };
  for (const field of ["title", "statusSummary", "why"] as const) {
    const value = patch[field];
    if (value === undefined) continue;
    if (value === null ? !item[field] : !value.trim() || value === item[field] || !grounded(value))
      return false;
    if (
      !clauses.some((part) => {
        const verb = editVerb.exec(part)?.[0] ?? editVerb.exec(command)![0];
        const subject = part
          .replace(editVerb, "")
          .trim()
          .replace(/^(?:the |this |card |the card's )+/u, "");
        if (!fields[field].test(subject) || removeVerb.test(verb) !== (value === null))
          return false;
        if (value === null) return !subject.replace(fields[field], "").trim();
        return clauses.length !== 1 || !replacement || value === replacement[1];
      })
    )
      return false;
  }
  if (patch.facts !== undefined && !factChangeAllowed(item, patch.facts, clauses, grounded))
    return false;
  if (
    patch.dropChoice !== undefined &&
    !clauses.some((part) => canDrop(item, patch.dropChoice!, part))
  )
    return false;
  return true;
}

const isSnapshot = Schema.is(
  Schema.Struct({
    title: Schema.String,
    statusSummary: Schema.optional(Schema.String),
    why: Schema.optional(Schema.String),
    facts: Schema.optional(Schema.Array(Schema.Struct({ k: Schema.String, v: Schema.String }))),
    choices: Schema.Array(Schema.Struct({ value: Schema.String, label: Schema.String })),
  }),
);

export function sideChatEditReceipt(edit: PersonEdit, reversible: boolean, recovered: boolean) {
  const { before, after } = edit;
  if (!isSnapshot(before) || !isSnapshot(after)) return;
  const lines: string[] = [];
  const quoted = (text: string | undefined) =>
    text === undefined ? "cleared" : JSON.stringify(text);
  const change = (name: string, oldValue?: string, newValue?: string) => {
    if (oldValue !== newValue)
      lines.push(name + ": " + quoted(oldValue) + " → " + quoted(newValue));
  };
  change("Title", before.title, after.title);
  change("Status", before.statusSummary, after.statusSummary);
  change("Why", before.why, after.why);
  const facts = (snapshot: EditSnapshot) => new Map(snapshot.facts?.map(({ k, v }) => [k, v]));
  const oldFacts = facts(before);
  const newFacts = facts(after);
  for (const [key, value] of oldFacts) {
    if (!newFacts.has(key)) lines.push("Removed fact " + quoted(key) + ": " + quoted(value));
    else change("Fact " + quoted(key), value, newFacts.get(key));
  }
  for (const [key, value] of newFacts) {
    if (!oldFacts.has(key)) lines.push("Added fact " + quoted(key) + ": " + quoted(value));
  }
  for (const option of before.choices) {
    if (!after.choices.some(({ value }) => value === option.value))
      lines.push("Dropped option: " + quoted(option.label));
  }
  for (const option of after.choices) {
    if (!before.choices.some(({ value }) => value === option.value))
      lines.push("Restored option: " + quoted(option.label));
  }
  if (!lines.length) return;
  if (recovered)
    lines.unshift(edit.takesBack ? "Take-back already recorded." : "Edit already recorded.");
  if (before.title !== after.title || (edit.takesBack && !reversible))
    lines.push("Answer this one on the card.");
  lines.push("Call decision_show now and quote the receipt.");
  return { message: lines.join("\n") };
}
