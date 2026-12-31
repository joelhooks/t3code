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

import type { PersonEdit, RemoteCardRecord } from "./decisionInboxRemote.ts";
import { chatAnswerRefusals, permanentAnswerGuidance } from "./decisionInboxSource.ts";
import { isPersonSession, senderOf } from "./orchestration-v2/messageSender.ts";

export interface SideChatScope {
  readonly threadId: ThreadId;
  readonly environmentId: string;
}

export const SIDE_CHAT_ANSWER_LIMIT = 4_000;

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
    cardRevision: Schema.optionalKey(Schema.Number),
    contentDigest: Schema.optionalKey(Schema.String),
    contentChangedAt: Schema.optionalKey(Schema.Number),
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

export function isNonUndoableDecision(item: DecisionInboxItem) {
  return (
    item.kind === "decision" &&
    !item.guard &&
    item.reversible?.value !== true &&
    item.choices.length > 0 &&
    (item.status === "open" || item.status === "deferred")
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

const numbers = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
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

const politeLead = /^(?:yes|ok|okay|please|just|sure),? /u;
const selectionLead = /^(?:go with|pick|choose|make it) /u;
const trailingEmoji = /(?:[🙏👍👏🙂😊🙌🤝❤✅🚀🔥💯🎉][\ufe0f\p{Emoji_Modifier}]*)+$/u;

function exactLabelPick(choice: DecisionInboxItem["choices"][number], text: string) {
  const direct = optionText(text);
  const noEmoji = direct.replace(trailingEmoji, "").trimEnd();
  const noThanks = noEmoji.replace(/,? (?:please|thanks|thank you)$/u, "");
  // A lead or suffix can be part of a longer label. Stop at the first matching form.
  for (const stage of new Set([direct, noEmoji, noThanks, noThanks.replace(/,? today$/u, "")])) {
    const plain = stage.replace(politeLead, "");
    for (const name of new Set([
      stage,
      stage.replace(selectionLead, ""),
      plain,
      plain.replace(selectionLead, ""),
    ])) {
      if (choice.options.some((option) => optionText(option.label) === name))
        return exactOption(choice, name);
    }
  }
}

function numberPosition(word: string) {
  if (/^[1-9]\d*(?:st|nd|rd|th)?$/u.test(word)) return Number.parseInt(word, 10) - 1;
  return Math.max(numbers.indexOf(word), ordinals.indexOf(word));
}

// A number in a reason or an instruction about something else cannot authorize a pick.
function selectionTarget(text: string) {
  return optionText(text)
    .replace(/^[👍✅][\ufe0f\p{Emoji_Modifier}]* */u, "")
    .replace(/ (?::\)|haha|lol)$/u, "")
    .replace(trailingEmoji, "")
    .trimEnd()
    .replace(
      /^(?:(?:ya|yeah|yea|yep|yup|yes|ok|okay|k|kk|sure|alright|right|fine|great|cool|perfect|please|pls|just|definitely|def|hmm|um|well|so|hey|hi|aye|i think|i'd say|i say),? )+/u,
      "",
    )
    .replace(/^(?:let'?s|i'll|i will|i'd|i would|i'?m|we'll|we|i) /u, "")
    .replace(/^(?:rather|like to|want to) /u, "")
    .replace(
      /^(?:(?:run|roll|stick|proceed|go forward|move forward) with|(?:go|going)(?: ahead)?(?: with| for)?|do|pick|choose|select|take|have|use|make it|vot(?:e|ing)(?: for)?|(?:put|mark) me down for|count me in for|want|like|prefer|opt for|approved?|confirm) /u,
      "",
    )
    .replace(
      /^(?:(?:my|the|final) )?(?:answer|pick|vote|choice|option)(?: is|:) |^final answer /u,
      "",
    )
    .replace(
      /(?:,| [-–—]| because| since) (?:it's|it is|that's) (?:cheaper|safer|faster|better|easier|simpler|more reliable)$/u,
      "",
    )
    .replace(
      /(?:[,.]? (?:please|pls|plz|(?:and )?thanks|thank you|thx|ty|cheers|it is|(?:sounds|looks|is|seems) (?:good|great|fine|best|perfect)|works|makes sense|feels right|is the (?:one|clear one|winner|way to go)|is my (?:pick|choice)|wins|for me|for now|for sure|now|today|then|i think|obviously|of course|lgtm|all the way|yes|ok|let's go|go ahead|final answer))+$/u,
      "",
    )
    .replace(
      /^(?:the )?(?:(?:option|choice|number|answer|item|button|column|num|nr|opt\.?)(?: number)?[ -](?:the )?|no\. ?)?#? ?/u,
      "",
    )
    .replace(/ (?:one|option|choice|item)$/u, "")
    .replace(/^(?:\((\d+)\)|["'“](\d+)["'”]|\*\*(\d+)\*\*|(\d+)[)~])$/u, "$1$2$3$4");
}

// Match whole quantities and units. "3 year" names "3 years", never "1 year" or "30 years".
function labelTerms(text: string): readonly string[] {
  return (
    optionText(text)
      .replace(/(?<=\d),(?=\d{3}\b)/gu, "")
      .replace(/%/gu, " percent ")
      .replace(/\b(day|year|week|month|seat|column)s\b/gu, "$1")
      .replace(
        /\b(?:january|february|march|april|june|july|august|september|october|november|december)\b/gu,
        (month) => month.slice(0, 3),
      )
      .match(/\d+(?:\.\d+)?|[\p{L}\p{M}]+/gu) ?? []
  ).map((term) => (numbers.includes(term) ? String(numbers.indexOf(term) + 1) : term));
}

function isNumberTerm(term: string) {
  return /^\d/u.test(term) || ordinals.includes(term);
}

function namesNumberedLabel(terms: readonly string[], label: readonly string[]) {
  // A shortened label can omit words, as in "drop Node 18" for "Drop support for Node 18".
  let next = 0;
  for (const word of label) {
    if (word === terms[next]) next++;
  }
  return next === terms.length;
}

export function sideChatChoiceLabel(
  item: DecisionInboxItem,
  values: Readonly<Record<string, string>>,
) {
  return item.choices
    .map(({ key, label, options }) => {
      const option = options.find(({ id }) => id === values[key])!;
      return key === "choice" ? option.label : label + ": " + option.label;
    })
    .join(", ");
}

const affirmativeAnswer =
  /^(?:(?:we've|we have) (?:discussed|talked about) this(?: (?:so )?many (?:fucking )?times)?,? and every (?:single )?time )?(?:my|the) answer is (?:(?:still|always) )?(?:(?:fucking|definitely|absolutely|emphatically) )?yes$/u;

// Get and Answer must resolve the same complete message without inferring a pick
// from a word in a discussion, an outcome or a condition.
function nonUndoablePick(item: DecisionInboxItem, text: string) {
  if (text.length > SIDE_CHAT_ANSWER_LIMIT) return;
  const choice = item.choices.length === 1 ? item.choices[0] : undefined;
  const named = (name: string) => {
    if (!choice) return;
    const matches = exactOption(choice, name);
    if (!matches.length) return;
    // A numeric id can point at a different option than its position. Stop on ambiguity.
    const position = choice.options[numberPosition(name)];
    return matches.length === 1 && (!position || matches[0] === position) ? matches[0] : null;
  };
  const phrase = optionText(text);
  if (phrase === "later" || (/\byes\b/u.test(phrase) && /\bno\b/u.test(phrase))) return;
  const request = phrase.replace(/,? please$/u, "");
  const polite = request.replace(/^yes, /u, "");
  const selection = polite.replace(
    /^(?:(?:let'?s )?go with|pick|choose|select|let'?s do|i want|use|take|make it) /u,
    "",
  );
  if (delegatedPick(text, item)) return "delegated";
  // "Take one" asks for a single option. "Take option one" identifies its position.
  if (selection !== polite && selection === "one") return;
  const direct = named(phrase);
  if (direct !== undefined) return direct;
  if (!choice) return;

  if (affirmativeAnswer.test(phrase) || /^(?:absolutely|hell|fuck) yes$/u.test(phrase)) {
    const yes = exactOption(choice, "yes");
    if (
      choice.options.length === 2 &&
      yes.length === 1 &&
      optionText(yes[0]!.label) === "yes" &&
      choice.options.some(({ label }) => optionText(label) === "no")
    )
      return yes[0];
    return;
  }

  if (polite !== request && exactOption(choice, "yes").length) return;
  const target = selection.replace(/^(?:option|number) /u, "");
  // A wrapper can be part of the label, as in "Use now please" for "Use now".
  for (const name of new Set([request, polite, selection, target])) {
    if (name === phrase) continue;
    const option = named(name);
    if (option !== undefined) return option;
  }

  const ordinal = /^(?:the )?(\w+) one$/u.exec(target)?.[1];
  const position = ordinal && ordinals.includes(ordinal) ? ordinal : target;
  const byPosition = choice.options[numberPosition(position)];
  if (byPosition && resolveOption(choice.options, position, true) === byPosition) return byPosition;
}

export function nonUndoableAnswerGuidance(item: DecisionInboxItem, words?: string) {
  if (words && nonUndoablePick(item, words)) {
    if (item.reversible?.value === false) return permanentAnswerGuidance;
    return `Skip further tools. Reply only with the chosen label in "${chatAnswerRefusals.not_undoable("<option>")}"`;
  }
  const conversation =
    "Respond to the substance only, using tools as needed. Omit all card status and decision or recording disclaimers, even negative ones. Do not ask them to choose. For a deferral, reply with one short sentence about the timing alone.";
  if (words && isSideChatQuestion(words))
    return (
      "Answer the question directly. If they ask about skipping a change, explain the alternative and its tradeoffs. Do not offer to close the card. " +
      conversation
    );
  return (
    'Do not submit an answer. Only for an attempted pick that is unclear, conditional, contradictory or unverified, reply exactly "Which option do you mean?" A tentative choice naming a specific option counts as an attempted pick. ' +
    "Otherwise this is ordinary conversation. Ruling something out, describing a constraint, waiting or wanting to think are not attempts to pick. " +
    conversation
  );
}

export function matchesSideChatChoice(
  item: DecisionInboxItem,
  values: Readonly<Record<string, string>>,
  text: string,
  delegated = false,
) {
  if (isNonUndoableDecision(item)) {
    const pick = nonUndoablePick(item, text);
    if (pick === "delegated") return delegated;
    return !!pick && !delegated && pick.id === values[item.choices[0]!.key];
  }
  const request = withdrawal(text);
  if (request && (request === "ambiguous" || delegated || request.verb === request.directive))
    return false;
  if (delegated) return delegatedPick(text, item);
  const words = tokens(text);
  if (words.includes("not") || words.includes("never") || /[👎❌]/u.test(text)) return false;
  if (isSideChatQuestion(text, words)) return false;
  const negativePhrase =
    /^(?:no(?!\.)|nope|nah)\b.+| (?:looks? wrong|is (?:wrong|bad|a no)|(?:drop|remove) it)$/u.test(
      optionText(text),
    );
  const target = item.choices.length === 1 ? selectionTarget(text) : undefined;
  return item.choices.every((choice) => {
    const index = choice.options.findIndex((option) => option.id === values[choice.key]);
    const option = choice.options[index];
    if (!option) return false;
    const labels = exactLabelPick(choice, text);
    if (labels && (labels.length !== 1 || labels[0] !== option)) return false;
    if (target) {
      if (
        numberPosition(target) >= 0 ||
        (/^[a-z]$/u.test(target) && exactOption(choice, target).length)
      )
        return resolveOption(choice.options, target, true) === option;
      if (labels && numberPosition(optionText(option.label)) >= 0) return false;
    }
    // A full label like "Cancel request" is a pick. Never infer one from a withdrawal.
    if (labels) return true;
    if (negativePhrase) return false;
    if (request?.verb) return false;
    if (!request && pickEditParts(text, item).some(({ part }) => isSideChatEditRequest(part, item)))
      return false;
    const exact = exactOption(choice, text);
    if (exact.length) return exact.length === 1 && exact[0] === option;
    if (target) {
      const terms = labelTerms(target);
      if (terms.some(isNumberTerm)) {
        const candidates = choice.options.map(({ label }) => labelTerms(label));
        const named = choice.options.filter(
          ({ id }, i) => optionText(id) === target || namesNumberedLabel(terms, candidates[i]!),
        );
        if (named.length) return named.length === 1 && named[0] === option;
        // A unit left over from an unmatched quantity is not evidence for a pick.
        if (candidates.some((label) => label.some(isNumberTerm))) return false;
      }
    }
    const { distinct } = distinctOptionTerms(choice)[index]!;
    return matchesDistinctTerms(
      option,
      distinct,
      words.filter((word) => numberPosition(word) < 0),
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
  const { project, itemId, title } = record.payload;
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
  return { ...record.payload, words };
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
  const eligible = (message: OrchestrationV2ConversationMessage, decision?: DecisionInboxItem) => {
    const words = message === opening ? card.words : message.text;
    const trimmed = words.trim();
    const stamp = senderOf(message);
    if (
      queued.has(message.id) ||
      !fromPerson(message) ||
      message.attachments.length ||
      !trimmed ||
      (words.length > SIDE_CHAT_ANSWER_LIMIT && decision && isNonUndoableDecision(decision)) ||
      (bareAgreement(trimmed, decision) &&
        !delegatedPick(trimmed) &&
        !(decision && isNonUndoableDecision(decision) && nonUndoablePick(decision, trimmed))) ||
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
  const latestFor = (decision?: DecisionInboxItem) =>
    preceding && !(received(latest) > received(preceding)) ? undefined : eligible(latest, decision);
  return {
    project: card.project,
    itemId: card.itemId,
    latest: latestFor(item),
    latestFor,
    earlierMessageIds: () =>
      local
        .filter((message) => received(message) < received(latest) && eligible(message, item))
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
  mode: "write" | "acknowledge" = "write",
) {
  const changed = record.contentChangedAt;
  if (
    changed == null
      ? mode === "write"
      : !Number.isSafeInteger(changed) || changed < 0 || !(changed <= message.receivedAt)
  )
    return false;
  const opening = message.opening;
  if (!opening) return true;
  if (
    opening.title !== item.title ||
    (opening.cardRevision !== undefined && opening.cardRevision !== record.cardRevision) ||
    (opening.contentDigest !== undefined && opening.contentDigest !== record.contentDigest) ||
    (opening.contentChangedAt !== undefined && opening.contentChangedAt !== changed)
  )
    return false;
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

const invalidEditCharacter = /[\p{Cf}\p{Cc}\p{Zl}\p{Zp}]/u;
const editText = Schema.NonEmptyString.check(
  Schema.makeFilter(
    (value) =>
      !invalidEditCharacter.test(value) ||
      "Use a single line without control or invisible characters.",
  ),
);

export const SideChatEditPatch = Schema.Struct({
  title: Schema.optionalKey(editText.check(Schema.isMaxLength(90))),
  statusSummary: Schema.optionalKey(editText.check(Schema.isMaxLength(150))),
  why: Schema.optionalKey(Schema.NullOr(editText)),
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
  /^(?:change|edit|update|set|rewrite|shorten|tighten|rename|replace|fix|add|remove|delete|drop|clear|revise|reword|correct|trim|make)\b/u;
const removeVerb = /^(?:remove|delete|drop|clear)\b/u;

function editWords(text: string) {
  return optionText(text)
    .replace(/^(?:(?:please|just|ok|okay),? )+/u, "")
    .replace(/,? please$/u, "");
}

const cardField = /\b(?:title|headline|status(?:summary)?|summary|why|reason|rationale|facts?)\b/u;
const optionAction =
  /\b(?:(drop|remove|delete|clear|get rid of|scrap|lose|kill|nix|cross out|skip|omit|exclude|cut|toss|ditch|nuke|pull|strike|scratch|bin|trash|leave out|rule out|eliminate|except|(?:everything|anything|all) but|anything other than)|rename|reword|shorten|change|replace|update|edit|fix|add)\b/gu;
const positionMarkers = new Set(["option", "choice", "number"]);
const isWordChar = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);

function startsWithName(words: string, value: string) {
  const name = optionText(value);
  return words === name || words.startsWith(name + " ");
}

function multiWordLabelSpans(words: string, item: DecisionInboxItem) {
  const spans: Array<readonly [number, number]> = [];
  for (const { options } of item.choices) {
    for (const { label } of options) {
      const name = optionText(label);
      if (!name.includes(" ")) continue;
      let from = 0;
      while (from <= words.length - name.length) {
        const at = words.indexOf(name, from);
        if (at < 0) break;
        const end = at + name.length;
        if (!isWordChar(words[at - 1]) && !isWordChar(words[end])) spans.push([at, end]);
        from = at + 1;
      }
    }
  }
  return spans;
}

function pickEditParts(text: string, item: DecisionInboxItem) {
  const command = text
    .trim()
    .toLowerCase()
    .replace(/[.!。…]+$/u, "")
    .replace(/^(?:(?:please|just|ok|okay),? )+/u, "")
    .replace(/,? please$/u, "");
  const labelSpans = multiWordLabelSpans(command, item);
  const masked = command.replace(quotedValue, (quote) => "#".repeat(quote.length));
  const parts = [];
  let start = 0;
  let joined = false;
  for (const separator of masked.matchAll(clauseBreak)) {
    const at = separator.index;
    const end = at + separator[0].length;
    // Never split a multi-word option label that contains "and" (e.g. "Fix bugs and ship").
    if (labelSpans.some(([from, to]) => at >= from && end <= to)) continue;
    parts.push({ part: command.slice(start, at).trim(), joined });
    joined = /\band\b/u.test(separator[0]);
    start = end;
  }
  parts.push({ part: command.slice(start).trim(), joined });
  return parts;
}

function mentionsOptionPosition(index: number, words: readonly string[], isRemoval: boolean) {
  return words.some((word, position) => {
    if (numberPosition(word) !== index) return false;
    const prev = words[position - 1] ?? "";
    const next = words[position + 1] ?? "";
    if (positionMarkers.has(prev) || positionMarkers.has(next)) return true;
    if (isRemoval) {
      return (
        (position === 0 || (position === 1 && prev === "the")) &&
        /^(?:|now|right|today|please|pls|thanks|because|one|item|thing|button|from|for)$/u.test(
          next,
        )
      );
    }
    return false;
  });
}

function distinctOptionTerms(choice: DecisionInboxItem["choices"][number]) {
  const all = choice.options.map((option) =>
    tokens([option.id, option.label, option.outcome].join(" ")),
  );
  return choice.options.map((option, index) => {
    const distinct = new Set(all[index]);
    for (let other = 0; other < all.length; other++) {
      if (other === index) continue;
      for (const term of all[other]!) distinct.delete(term);
    }
    return { option, distinct, label: optionText(option.label) };
  });
}

function matchesDistinctTerms(
  option: DecisionInboxItem["choices"][number]["options"][number],
  distinct: ReadonlySet<string>,
  words: readonly string[],
) {
  return words.some(
    (word, position) =>
      distinct.has(word) &&
      !isFiller(word) &&
      !neutral.has(word) &&
      (word === "a"
        ? position === words.length - 1 || words[position - 1] === "option"
        : !generic.has(word) ||
          word === option.id.toLowerCase() ||
          word === option.label.toLowerCase()),
  );
}

function isSideChatEditRequest(text: string, item: DecisionInboxItem) {
  const words = optionText(text).replace(politeLead, "").replace(selectionLead, "");
  const labelSpans = multiWordLabelSpans(words, item);
  const insideLabel = (start: number, end: number) =>
    labelSpans.some(([from, to]) => start >= from && end <= to);
  const undoLead = /^(?:undo|take back|revert|restore|put .+ back)\b/u.exec(words);
  if (undoLead && !insideLabel(0, undoLead[0].length)) return true;

  const prepared = item.choices.map((choice) => distinctOptionTerms(choice));
  const exclusion =
    /\btake (.+?) off\b|^(.+?)(?: is|'s)? out(?: (?:pls|please|now|right now|because .+))?$/u.exec(
      words,
    );
  if (exclusion && !insideLabel(exclusion.index, exclusion.index + exclusion[0].length)) {
    const target = exclusion[1] ?? exclusion[2]!;
    const terms = tokens(target);
    if (
      prepared.some((entries) =>
        entries.some(
          ({ option, distinct }, index) =>
            mentionsOptionPosition(index, terms, true) ||
            startsWithName(target, option.label) ||
            startsWithName(target, option.id) ||
            matchesDistinctTerms(option, distinct, terms),
        ),
      )
    )
      return true;
  }
  let checked = 0;
  for (const action of words.matchAll(optionAction)) {
    const start = action.index ?? 0;
    const end = start + action[0].length;
    // A longer label owns its verb, but "Cross out" alone can still act on another option.
    if (labelSpans.some(([from, to]) => start >= from && end <= to && (start > from || end < to)))
      continue;
    if (++checked > 24) break;
    const verbWord = action[0];
    if (verbWord === "clear" && words.endsWith("the ", start) && words.slice(end) === " one")
      continue;
    const isRemoval = action[1] !== undefined;
    const target = words.slice(end, end + 120).trim();
    const direct = (
      verbWord === "clear" ? target.replace(/^(?:out|off|away) /u, "") : target
    ).replace(/^(?:the )?(?:(?:option|choice) )?/u, "");
    const terms = verbWord === "clear" ? tokens(direct).slice(0, 1) : tokens(target);
    const matched: Array<{ readonly label: string }> = [];
    let positional = false;
    for (const entries of prepared) {
      for (let index = 0; index < entries.length; index++) {
        const entry = entries[index]!;
        const byPosition =
          item.choices.length === 1 && mentionsOptionPosition(index, terms, isRemoval);
        positional ||= byPosition;
        if (
          matchesDistinctTerms(entry.option, entry.distinct, terms) ||
          byPosition ||
          startsWithName(direct, entry.option.label) ||
          startsWithName(direct, entry.option.id)
        ) {
          matched.push(entry);
        }
      }
    }
    if (matched.length > 0) {
      // A shortened pick like "let's drop support" for "Drop support for Node 18" matches only its own multi-word label.
      const ownShortPick =
        !positional &&
        !/\b(?:options?|choices?|card|list)\b/u.test(target) &&
        !direct.startsWith(verbWord + " ") &&
        matched.every(({ label }) => label.startsWith(verbWord + " "));
      if (!ownShortPick) return true;
    }
  }
  const verb = editVerb.exec(words)?.[0];
  if (!verb || insideLabel(0, verb.length)) return false;
  const { subject } = editSubject(words.slice(verb.length).trim());
  return (
    cardField.test(subject) ||
    item.facts?.some(({ k }) => optionText(k) === subject) ||
    (removeVerb.test(verb) && item.choices.some(({ options }) => namedOption(options, subject)))
  );
}

function explicitEdit(words: string) {
  const cleaned = words.replace(/\b(?:change|changed) my (?:mind|choice|answer|vote|pick)\b/gu, "");
  return (
    /\b(?:edits?|edited|dropping|removals?)\b/u.test(cleaned) ||
    /\b(?:title|headline|status(?:summary)?|summary|why|reason|rationale|facts?) changes?\b/u.test(
      cleaned,
    ) ||
    (/\b(?:options?|choices?)\b/u.test(cleaned) &&
      /\b(?:put .+ back|restore[ds]?|drop(?:ped)?|changes?|changed|remove[ds]?|rename[ds]?|reword(?:ed)?|add(?:ed)?)\b/u.test(
        cleaned,
      ))
  );
}

const selfAlwaysEdit =
  /\bi(?:'ve| have)? (?:just |already |accidentally )?(?:edited|renamed|rewrote|reworded|shortened|tightened)\b/u;
const selfFieldEdit =
  /\bi(?:'ve| have)? (?:just |already |accidentally )?(?:changed|updated|fixed|set|added|cleared|removed|deleted|dropped)\b/u;
const selfOptionDrop =
  /\bi(?:'ve| have)? (?:just |already |accidentally )?(?:dropped|removed|deleted) (?!my\b|your\b|his\b|her\b|our\b|their\b|it\b|that\b|this\b|a\b|an\b|the (?:ball|call|phone|link|file|email)\b)[a-z0-9]/u;
const shortFillerClause =
  /^(?:sorry|oops|wait|actually|please|hmm|uh|well|ok|okay|yes|yeah|no|never mind|nvm)$/u;

function neighborNamesEdit(clause: string) {
  const withoutConfusion = clause.replace(
    /\b(?:your|their|its|the desk'?s) edits? (?:confused|misled|tripped|threw)\b/gu,
    "",
  );
  if (explicitEdit(withoutConfusion)) return true;
  const cleaned = withoutConfusion.replace(
    /\bi (?:changed|change) my (?:mind|choice|answer|vote|pick)\b/gu,
    "",
  );
  return (
    selfAlwaysEdit.test(cleaned) ||
    (selfFieldEdit.test(cleaned) &&
      (cardField.test(cleaned) || /\b(?:options?|choices?)\b/u.test(cleaned))) ||
    selfOptionDrop.test(cleaned)
  );
}

function adjacentPart(
  parts: ReadonlyArray<{ readonly part: string }>,
  index: number,
  step: -1 | 1,
) {
  for (let i = index + step; i >= 0 && i < parts.length; i += step) {
    const part = parts[i]!.part;
    if (!shortFillerClause.test(part)) return part;
  }
  return "";
}

const undoAction =
  /\b(?:undo|take (?:(?:it|that|this|(?:my |the |that |this )?(?:answer|pick|vote|choice)) )?back|revert|restore|put .+ back|(?:cancel|change) my (?:answer|pick|vote|choice))\b/u;

const editedChoice =
  /\b(?:answer|pick|vote|choice)(?:'s)?(?: (?:that|which))? (?:(?:(?:i|you|we)(?:'ve| have)?|was|got) (?:just |already |accidentally )?(?:dropped|removed|deleted|renamed|reworded|edited|changed|added)|(?:(?:title|label|wording|status|reason) )?(?:changes?|edits?|removals?|renames?|drops?))\b(?! my mind)/u;

export function namesSideChatEdit(text: string, bareUndoIsAmbiguous: boolean) {
  const words = editWords(text);
  if (words === "undo") return bareUndoIsAmbiguous;
  const parts = editParts(words);
  let foundUndo = false;
  for (const [index, { part }] of parts.entries()) {
    const start = part.search(undoAction);
    if (start < 0) {
      if (
        foundUndo &&
        ((/^i meant?\b/u.test(part) && (explicitEdit(part) || cardField.test(part))) ||
          (/^(?:the|my|that|this) .*(?:edit|change|removal)$/u.test(part) && explicitEdit(part)))
      )
        return true;
      continue;
    }
    foundUndo = true;
    const beforeUndo = part.slice(0, start).trim();
    const afterStart = part.slice(start);
    const [directive = "", trailing = ""] = afterStart.split(/\s+(?:because|since|as|so)\s+/u, 2);
    if (
      /^(?:(?:undo|take back|revert|change|cancel) (?:my |the |that |this )?(?:answer|pick|vote|choice)|take (?:my |the |that |this )?(?:answer|pick|vote|choice) back)\b(?! (?:changes?|edits?|removals?)\b)/u.test(
        directive,
      ) &&
      !editedChoice.test(directive)
    )
      continue;
    if (editedChoice.test(directive)) return true;
    if (
      /^(?:(?:undo|revert|take back) (?:it|that|this)|take (?:it|that|this) back)$/u.test(directive)
    ) {
      if (
        neighborNamesEdit(beforeUndo) ||
        neighborNamesEdit(trailing) ||
        neighborNamesEdit(adjacentPart(parts, index, -1)) ||
        neighborNamesEdit(adjacentPart(parts, index, 1))
      )
        return true;
      continue;
    }
    if (explicitEdit(directive) || cardField.test(directive)) return true;
  }
  return !foundUndo && (explicitEdit(words) || cardField.test(words));
}

// Mask each quote at its original length so separators inside it stay part of the value.
const quotedValue = /"[^"]*"|“[^”]*”|‘[^’]*’|(?<!\w)'[^']*'(?!\w)/gu;
const clauseBreak = /(?:,(?!\d) *(?:and )?|; *|[.!] +| and | then )(?:(?:also|then) )?/gu;

function editParts(text: string) {
  const command = text
    .trim()
    .toLowerCase()
    .replace(/[.!。…]+$/u, "")
    .replace(/^(?:(?:please|just|ok|okay),? )+/u, "")
    .replace(/,? please$/u, "");
  const masked = command.replace(quotedValue, (quote) => "#".repeat(quote.length));
  const parts = [];
  let start = 0;
  let joined = false;
  for (const separator of masked.matchAll(clauseBreak)) {
    parts.push({ part: command.slice(start, separator.index).trim(), joined });
    joined = /\band\b/u.test(separator[0]);
    start = separator.index + separator[0].length;
  }
  parts.push({ part: command.slice(start).trim(), joined });
  return parts;
}

export function mixedSideChatEdit(text: string, item: DecisionInboxItem) {
  const parts = editParts(text);
  return (
    parts.some(({ part }) => isSideChatEditRequest(part, item)) &&
    parts.some(
      ({ part }) =>
        /^(?:go with|pick|choose|select|vote for|opt for|approve|answer|submit|close|withdraw|cancel the card|archive|use|take(?! back\b)|let['’]s do|ship)\b/u.test(
          part,
        ) ||
        item.choices.some((choice) => namedOption(choice.options, part.replace(/ it is$/u, ""))),
    )
  );
}

function namedOption(options: readonly { id: string; label: string }[], name: string) {
  const target = optionText(name).replace(/^(?:the )?(?:option|choice|number(?= \d)) /u, "");
  if (
    /^(?:it|this|that|one|(?:the |this |that )?(?:one|card|request|decision|option|choice))$/u.test(
      target,
    )
  )
    return;
  return resolveOption(options, target);
}

function resolveOption(
  options: readonly { id: string; label: string }[],
  target: string,
  picking = false,
) {
  const numericPosition = numberPosition(target);
  const position = /^[a-z]$/u.test(target) ? target.charCodeAt(0) - 97 : numericPosition;
  const number = ordinals.includes(target) ? target : String(numericPosition + 1);
  const matches = options.filter(
    ({ id, label }, index) =>
      index === position ||
      optionText(id) === target ||
      optionText(label) === target ||
      (numericPosition >= 0 &&
        (optionText(id) === number ||
          numbers[numericPosition] === optionText(id) ||
          labelTerms(label).includes(number))),
  );
  const match = matches[0];
  if (!match || matches.length !== 1) return;
  // A partial label can veto a conflicting removal, never authorize one.
  if (
    picking ||
    options[position] === match ||
    optionText(match.id) === target ||
    optionText(match.label) === target
  )
    return match;
}

function canDrop(item: DecisionInboxItem, id: string, clause: EditClause) {
  const question = item.choices[0];
  if (!question || item.rows || item.choices.length !== 1 || question.key !== "choice")
    return false;
  if (
    !/^(?:drop|remove|delete)$/u.test(clause.verb) ||
    namedOption(question.options, clause.subject)?.id !== id
  )
    return false;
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
    if (edit.takesBack != null) takenBack.add(edit.takesBack);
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
  /(?:(?:(?:ca?|us|a|nz)\$|\p{Sc}|USD|EUR|GBP|CAD|AUD|JPY) *)?[+-]?\p{N}+(?:[.,:/-]\p{N}+)*(?: *(?:%|(?:thousand|million|billion|trillion|k|m|b|bn|percent)\b))?(?: *(?:\p{Sc}|USD|EUR|GBP|CAD|AUD|JPY|dollars?|euros?|pounds?))?/giu;

function details(text: string) {
  const normalized = text.normalize("NFKC").toLowerCase();
  return [links, dates, quantities]
    .flatMap((pattern) => normalized.match(pattern) ?? [])
    .filter((detail) => detail !== "may")
    .map((detail) => detail.replace(/[.,!?)]+$/u, ""));
}

const isFact = Schema.is(Schema.Struct({ k: Schema.String, v: Schema.String }));

// Mapping for display trims strings and skips malformed entries. A full-list write must preserve both.
export function sameEditFacts(
  raw: RemoteCardRecord["facts"],
  displayed: DecisionInboxItem["facts"],
) {
  if (raw == null) return !displayed?.length;
  return (
    Array.isArray(raw) &&
    raw.length === (displayed?.length ?? 0) &&
    raw.every(
      (fact, index) =>
        isFact(fact) && fact.k === displayed?.[index]?.k && fact.v === displayed?.[index]?.v,
    )
  );
}

type EditClause = { verb: string; subject: string; replacement?: string };

function literal(text: string) {
  return text
    .trim()
    .toLowerCase()
    .replace(/[.!?,;。！？…]+$/u, "")
    .replace(/^(?:"(.*)"|“(.*)”|‘(.*)’|'(.*)')$/su, "$1$2$3$4")
    .replace(/[.!?,;。！？…]+$/u, "");
}

function editSubject(target: string) {
  const delimiter = / (?:to|as|with) | *: */u.exec(target);
  const subject = target
    .slice(0, delimiter?.index)
    .trim()
    .replace(/^(?:(?:the |this )?card['’]s |the |this |a )/u, "");
  return { subject, delimiter };
}

function editClauses(text: string) {
  const clauses: EditClause[] = [];
  let shared: string | undefined;
  for (const { part, joined } of editParts(text)) {
    const verb = editVerb.exec(part)?.[0];
    const action = verb ?? (joined ? shared : undefined);
    if (!action) return;
    const target = part.slice(verb?.length ?? 0).trim();
    const { subject, delimiter } = editSubject(target);
    if (!subject || /[?？؟\n\r"“”‘]/u.test(subject)) return;
    const clause: EditClause = { verb: action, subject };
    shared = action;
    if (delimiter) {
      const value = target.slice(delimiter.index + delimiter[0].length).trim();
      const quoted = value.match(quotedValue)?.[0] === value;
      if (
        !value ||
        (!quoted &&
          /[?？؟\n\r"“”‘]|(?<!\w)'|'(?!\w)|\b(?:if|unless|once|after|except|but|instead|or)\b/u.test(
            value,
          ))
      )
        return;
      if (!quoted) shared = undefined;
      clause.replacement = value;
    }
    clauses.push(clause);
  }
  return clauses;
}

function matchesValue({ verb, replacement }: EditClause, value: string | null, current?: string) {
  if (removeVerb.test(verb)) return value === null && replacement === undefined;
  if (!value?.trim()) return false;
  return replacement === undefined
    ? !!current?.trim() && /^(?:shorten|rewrite|reword|fix|tighten)$/u.test(verb)
    : !!literal(replacement) && literal(replacement) === literal(value);
}

function factChangeAllowed(
  item: DecisionInboxItem,
  next: SideChatEditPatch["facts"],
  clause: EditClause,
  label: string,
  grounded: (value: string) => boolean,
) {
  const current = item.facts ?? [];
  const before = current.find(({ k }) => optionText(k) === label);
  const after = next?.find((fact) => optionText(fact.label) === label);
  if (!before && (!after || clause.verb !== "add")) return false;
  // A whole-list patch may carry untouched facts that predate the single-line rule.
  if (
    after &&
    (invalidEditCharacter.test(after.label) ||
      invalidEditCharacter.test(after.value) ||
      !grounded(after.label) ||
      !grounded(after.value) ||
      !after.label.trim())
  )
    return false;
  if (before && after && (before.k !== after.label || before.v === after.value)) return false;
  if (!matchesValue(clause, after?.value ?? null, before?.v)) return false;
  // A facts patch replaces the list. Every other entry must survive in order.
  const expected = current.filter((fact) => fact !== before);
  const rest = (next ?? []).filter((fact) => fact !== after);
  if (before && after && current.indexOf(before) !== next?.indexOf(after)) return false;
  return (
    expected.length === rest.length &&
    expected.every(({ k, v }, i) => rest[i]?.label === k && rest[i]?.value === v)
  );
}

function editTarget(item: DecisionInboxItem, clause: EditClause) {
  const { subject, verb } = clause;
  const field = /^(?:title|headline)$/u.test(subject)
    ? "title"
    : /^(?:status(?: summary)?|summary|statussummary)$/u.test(subject)
      ? "statusSummary"
      : /^(?:why|reason|rationale)$/u.test(subject)
        ? "why"
        : /^(?:all (?:the )?)?facts$/u.test(subject)
          ? "facts"
          : undefined;
  const label = subject.replace(/^facts? +/u, "").replace(/ fact$/u, "");
  const explicitFact = label !== subject;
  const count = (item.facts ?? []).filter(({ k }) => optionText(k) === label).length;
  const option =
    !explicitFact &&
    removeVerb.test(verb) &&
    item.choices.some((choice) => namedOption(choice.options, subject));
  if (count > 1 || (count && (field || option)) || (field && option)) return;
  if (explicitFact || count) return { key: "facts", label } as const;
  if (field) return { key: field } as const;
  if (option) return { key: "dropChoice" } as const;
}

export function matchesSideChatEdit(
  item: DecisionInboxItem,
  patch: SideChatEditPatch,
  text: string,
) {
  if (
    !isEditPatch(patch) ||
    item.choices.some((choice) => exactLabelPick(choice, text)) ||
    mixedSideChatEdit(text, item)
  )
    return false;
  const clauses = editClauses(text);
  if (!clauses?.length || clauses.length !== Object.keys(patch).length) return false;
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
  const seen = new Set<keyof SideChatEditPatch>();
  for (const clause of clauses) {
    const target = editTarget(item, clause);
    if (!target || seen.has(target.key)) return false;
    const { key } = target;
    seen.add(key);
    if (key === "dropChoice") {
      if (
        !patch.dropChoice ||
        clause.replacement !== undefined ||
        !canDrop(item, patch.dropChoice, clause)
      )
        return false;
    } else if (key === "facts") {
      if (patch.facts === undefined) return false;
      if ("label" in target) {
        if (!factChangeAllowed(item, patch.facts, clause, target.label, grounded)) return false;
      } else if (!item.facts?.length || patch.facts?.length || !matchesValue(clause, null))
        return false;
    } else {
      const value = patch[key];
      if (
        value === undefined ||
        !matchesValue(clause, value, item[key]) ||
        (value === null ? !item[key] : value === item[key] || !grounded(value))
      )
        return false;
    }
  }
  return true;
}

const isSnapshot = Schema.is(
  Schema.Struct({
    title: Schema.String,
    statusSummary: Schema.optional(Schema.String),
    why: Schema.optional(Schema.NullOr(Schema.String)),
    facts: Schema.optional(
      Schema.NullOr(Schema.Array(Schema.Struct({ k: Schema.String, v: Schema.String }))),
    ),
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
  change("Why", before.why ?? undefined, after.why ?? undefined);
  // Match unchanged occurrences first so a repeated label can't hide a removal or a change.
  const remaining = [...(after.facts ?? [])];
  const unmatched = (before.facts ?? []).filter(({ k, v }) => {
    const index = remaining.findIndex((fact) => fact.k === k && fact.v === v);
    if (index < 0) return true;
    remaining.splice(index, 1);
    return false;
  });
  for (const { k, v } of unmatched) {
    const index = remaining.findIndex((fact) => fact.k === k);
    if (index < 0) lines.push("Removed fact " + quoted(k) + ": " + quoted(v));
    else change("Fact " + quoted(k), v, remaining.splice(index, 1)[0]!.v);
  }
  for (const { k, v } of remaining) {
    lines.push("Added fact " + quoted(k) + ": " + quoted(v));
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
    lines.push(
      "Answer this one on the card. It changed, so a desk has to check again that the pick can be undone.",
    );
  lines.push("Call decision_show now and quote the receipt.");
  return { message: lines.join("\n") };
}
