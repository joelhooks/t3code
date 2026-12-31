import { expect, it } from "vite-plus/test";

import { WIDTHS } from "./config.ts";
import { actionOf } from "./decode.ts";
import { enforce, ProtectedTerms } from "./safety.ts";

// Replays the tagger's states, so CI needs no model download.
function survivors(text: string, states: ReadonlyArray<number>, terms: string[] = []) {
  const words = text.split(" ");
  const actions = states.map(actionOf);
  enforce(words, actions, [...states], new ProtectedTerms(terms));
  return words.filter((_, i) => actions[i] === "keep").join(" ");
}

it.each<[text: string, states: number[], expected: string]>([
  [
    "Use the staging branch, sorry, the main branch.",
    [11, 12, 12, 12, 13, 0, 0, 0],
    "Use the main branch.",
  ],
  [
    "Use the staging branch, sorry, the main branch has the fix.",
    [11, 12, 12, 12, 13, 0, 0, 0, 0, 0, 0],
    "the main branch has the fix.",
  ],
  ["Use option A, sorry option B.", [0, 0, 11, 13, 0, 0], "Use option B."],
  ["Use Python 3.10, sorry, Python 3.11.", [0, 11, 12, 13, 0, 0], "Use Python 3.11."],
  ["Use 30 seconds, sorry, 30 minutes.", [11, 12, 12, 13, 0, 0], "Use 30 minutes."],
  ["Wait 45 minutes, no, 25 minutes.", [0, 11, 12, 13, 0, 0], "Wait 25 minutes."],
])("replaces the corrected value and keeps its instruction: %s", (text, states, expected) => {
  expect(survivors(text, states)).toBe(expected);
});

it.each<[text: string, states: number[]]>([
  ["The answers were maybe at 3, no at 4.", [0, 0, 0, 0, 0, 0, 0, 0, 0]],
  ["We had errors on Monday, no errors on Tuesday.", [0, 0, 0, 11, 12, 13, 0, 0, 0]],
  ['"Wait 45 minutes, no, 25 minutes."', [0, 11, 12, 13, 0, 0]],
  ["We got 401, no 403 errors.", [0, 0, 11, 13, 0, 0]],
  ["Don't use Python 3.10, sorry, use Python 3.11.", [0, 11, 12, 12, 13, 0, 0, 0]],
  ["Do not deploy on Monday, no, on Tuesday.", [0, 0, 0, 0, 11, 13, 0, 0]],
  ["When asked about Redis, no, Memcached was installed.", [0, 0, 0, 11, 13, 0, 0, 0]],
])("keeps a no that negates, answers or is quoted: %s", (text, states) => {
  expect(survivors(text, states)).toBe(text);
});

it("replaces a corrected value next to a custom word", () => {
  const text = "Use model alpha, sorry, model beta.";
  const states = [0, 11, 12, 13, 0, 0];
  expect(survivors(text, states, ["model"])).toBe("Use model beta.");
  expect(survivors(text, states, ["model", "alpha"])).toBe("Use model beta.");
  expect(survivors(text, states, ["alpha"])).toBe(text);
});

it.each<[text: string, states: number[], expected?: string]>([
  ["Don't merge it, sorry, close it.", [0, 11, 12, 13, 0, 0]],
  ["Don’t merge it, sorry, close it.", [0, 11, 12, 13, 0, 0]],
  ["don't merge it sorry close it", [0, 11, 12, 13, 0, 0]],
  ["I don't want to use Python, sorry, use Rust.", [0, 0, 0, 0, 0, 11, 12, 13, 0]],
  ["Don't deploy today, sorry, deploy tomorrow.", [0, 0, 11, 13, 0, 0]],
  ["Never delete the branch, sorry, archive the branch.", [0, 11, 12, 12, 13, 0, 0, 0]],
  ["Don't call Sam, sorry, Priya.", [0, 0, 11, 13, 0]],
  ["Don't call Sam, sorry. Close the ticket.", [0, 0, 11, 13, 0, 0, 0]],
  ["Don't email Sam, sorry, Slack him.", [0, 0, 11, 13, 0, 0]],
  ["Not Monday, sorry, Tuesday.", [0, 11, 13, 0]],
  ["Don't merge it, I mean close it.", [0, 0, 0, 4, 6, 0, 0]],
  ["Please don't push to main, no wait, push to staging.", [0, 11, 12, 12, 12, 12, 13, 0, 0, 0]],
  ["Don't merge it, sorry, close it and don't tell Sam.", [11, 12, 12, 13, 0, 0, 0, 0, 0, 0]],
  ["Don't lint, build, or deploy it, sorry, test it.", [0, 0, 0, 0, 11, 12, 13, 0, 0]],
  ["Refuse to merge it, sorry, close it.", [0, 0, 11, 12, 13, 0, 0]],
  ["Hold off on merging it, sorry, close it.", [0, 0, 0, 11, 12, 13, 0, 0]],
  ["Deploy to prod, actually don't, deploy to staging.", [0, 11, 12, 13, 0, 0, 0, 0]],
  ["Merge it, sorry, don't merge it.", [11, 12, 13, 0, 0, 0]],
  ["Don't merge it, merge it now.", [0, 8, 10, 0, 0, 0]],
  ["That's why. Don't push to main, sorry, push to staging.", [0, 0, 0, 11, 12, 12, 13, 0, 0, 0]],
  ["Don't do this: push to main, sorry, push to staging.", [0, 0, 0, 11, 12, 12, 13, 0, 0, 0]],
  ["Don't ask Dr. Smith to merge it, sorry, close it.", [0, 0, 0, 0, 0, 11, 12, 13, 0, 0]],
  ["Don't wait until 5 p.m. to merge it, sorry, close it.", [0, 0, 0, 0, 0, 0, 11, 12, 13, 0, 0]],
  ["Do not… merge it, sorry, close it.", [0, 0, 11, 12, 13, 0, 0]],
  ["Not… Monday, sorry, Tuesday.", [0, 11, 13, 0]],
  ["‘Not’… Monday, sorry, Tuesday.", [0, 11, 13, 0]],
  ["We can't… really merge it, sorry, close it.", [0, 0, 0, 11, 12, 13, 0, 0]],
  ["Don't…merge it, sorry, close it.", [0, 11, 12, 0, 0]],
  ["Don't\u2014merge it, sorry, close it.", [0, 11, 12, 0, 0]],
  ["Don't\u2014 merge it, sorry, close it.", [0, 11, 12, 13, 0, 0]],
  ["Use --no-verify to merge it, sorry, close it.", [0, 0, 0, 11, 12, 13, 0, 0]],
  ["Please…hold off on merging it, sorry, close it.", [0, 0, 0, 11, 12, 13, 0, 0]],
  [
    "Don't ask Capt. Smith or Sgt. Lee to merge it, sorry, close it.",
    [0, 0, 0, 0, 0, 0, 0, 0, 11, 12, 13, 0, 0],
  ],
  ["Don't let Codex, the agent, merge it, sorry, close it.", [0, 0, 0, 0, 0, 11, 12, 13, 0, 0]],
  [
    "Under no circumstances, push to main, sorry, push to staging.",
    [0, 0, 0, 11, 12, 12, 13, 0, 0, 0],
  ],
  ["Under no circumstances, push to main.", [11, 11, 0, 0, 0, 0]],
  ["It's not ready. Merge it, sorry, close it.", [0, 0, 0, 11, 12, 13, 0, 0]],
  ["Don't add, address it first.", [0, 7, 0, 0, 0]],
  ["Don't go, google it.", [0, 7, 0, 0]],
  ["Don't touch the log, login page.", [0, 0, 0, 7, 0, 0]],
  ["Don`t merge it, sorry, close it.", [0, 11, 12, 13, 0, 0]],
  [
    "Don't let Capt. Lee or Gen. Smith merge it, sorry, close it.",
    [0, 0, 0, 0, 0, 0, 0, 11, 12, 13, 0, 0],
  ],
  ["Don't go by, bypass it.", [0, 0, 7, 0, 0]],
  ["Don't pat, patch it.", [0, 7, 0, 0]],
  ["Don't ask who, whoever it is.", [0, 0, 7, 0, 0, 0]],
  ["Don't ask why, whyever.", [0, 0, 7, 0]],
  ["Don't fry, fryer is hot.", [0, 7, 0, 0, 0]],
  ["Don't nap, napkins first.", [0, 7, 0, 0]],
  ["Don't pal, palette first.", [0, 7, 0, 0]],
  ["Don't fax, faxing is dead.", [0, 7, 0, 0, 0]],
  ["Now don't merge it, sorry, close it.", [1, 0, 11, 12, 13, 0, 0]],
  ["Please don't merge it.", [1, 0, 0, 0]],
  ["Don't tell Sam. Sorry. Merge it, sorry, close it.", [0, 0, 0, 0, 11, 12, 13, 0, 0]],
  ["I don't like it.", [0, 0, 3, 0]],
  [
    "Don't, uh, merge it, sorry, close it.",
    [0, 3, 11, 12, 13, 0, 0],
    "Don't, merge it, sorry, close it.",
  ],
  ["Don't um push to main.", [0, 3, 0, 0, 0], "Don't push to main."],
  ["So, um, don't merge it.", [1, 3, 0, 0, 0], "don't merge it."],
  ["Don't, um… push to main.", [0, 3, 0, 0, 0], "Don't, push to main."],
  ["It's not, like, ready.", [0, 0, 3, 0], "It's not, ready."],
  ["Don't open the, open the file.", [0, 8, 10, 0, 0, 0], "Don't open the file."],
  ["I can't ren, rename the meeting.", [0, 0, 7, 0, 0, 0], "I can't rename the meeting."],
  [
    "I'm not sure if you b, if you bring it.",
    [0, 0, 0, 8, 9, 10, 0, 0, 0, 0],
    "I'm not sure if you bring it.",
  ],
  ["I didn't, I didn't see it.", [8, 10, 0, 0, 0, 0], "I didn't see it."],
  ["We don't need the, the second one.", [0, 0, 0, 7, 0, 0, 0], "We don't need the second one."],
  ["Merge it, sorry, close it.", [11, 12, 13, 0, 0], "close it."],
  ["Meet at three, no, four.", [0, 0, 11, 13, 0], "Meet at four."],
  ["Meet at three, no wait, four.", [0, 0, 11, 12, 13, 0], "Meet at four."],
  ["Send it to Mark, sorry, to Alex.", [0, 0, 11, 12, 13, 0, 0], "Send it to Alex."],
  ["Send it to Mark… sorry, to Alex.", [0, 0, 11, 12, 13, 0, 0], "Send it to Alex."],
  ["No\u0308el chose Monday, sorry, Tuesday.", [0, 0, 11, 13, 0], "No\u0308el chose Tuesday."],
  [
    "It's quite late, meet at three, sorry, four.",
    [0, 0, 0, 0, 0, 11, 13, 0],
    "It's quite late, meet at four.",
  ],
  [
    "It's not ready. We can wait. Meet at three, sorry, four.",
    [0, 0, 0, 0, 0, 0, 0, 0, 11, 13, 0],
    "It's not ready. We can wait. Meet at four.",
  ],
])(
  "keeps spoken corrections near a negation but allows hesitation and stutter: %s",
  (text, states, expected) => {
    expect(states).toHaveLength(text.split(" ").length);
    expect(survivors(text, states)).toBe(expected ?? text);
  },
);

it.each(["ʼ", "′", "´", "‘"])("reads %s as an apostrophe inside a negation", (mark) => {
  const text = `Don${mark}t merge it, sorry, close it.`;
  expect(survivors(text, [0, 11, 12, 13, 0, 0])).toBe(text);
});

it("only drops filler like between two pauses near a negation", () => {
  for (const text of ["It's not like, ready.", "It's not, like ready."]) {
    expect(survivors(text, [0, 0, 3, 0])).toBe(text);
  }
  expect(survivors("It's not, like, ready.", [0, 0, 7, 0])).toBe("It's not, like, ready.");
});

it.each(["So", "Okay"])("only drops %s when tagged as an opener near a negation", (opener) => {
  const text = `${opener}, don't merge it.`;
  expect(survivors(text, [1, 0, 0, 0])).toBe("don't merge it.");
  expect(survivors(text, [3, 0, 0, 0])).toBe(text);
});

it.each("Mr Mrs Ms Dr St Vs Etc Prof Jr Sr Inc Ltd Approx Dept Capt Gen Sgt Lt Col".split(" "))(
  "doesn't count %s. as a sentence break before a correction",
  (abbr) => {
    const text = `Don't write ${abbr}. in full. Merge it, sorry, close it.`;
    expect(survivors(text, [0, 0, 0, 0, 0, 11, 12, 13, 0, 0])).toBe(text);
  },
);

it.each(
  "Jan Feb Mar Apr Jun Jul Aug Sep Sept Oct Nov Dec Mon Tue Tues Wed Thu Thur Thurs Fri Sat Sun".split(
    " ",
  ),
)("keeps a negation in reach across the date abbreviation %s.", (abbr) => {
  const text = `Don't wait until ${abbr}. to decide. Merge it, sorry, close it.`;
  expect(survivors(text, [0, 0, 0, 0, 0, 0, 11, 12, 13, 0, 0])).toBe(text);
});

it.each([
  "Don't merge it, sorry, close it.",
  "Please don't push to main, no wait, push to staging.",
  "I don't think, you know, we should deploy it, sorry, roll it back.",
  "Don't call Sam. Sorry. Close the ticket.",
  "Do not… merge it, sorry, close it.",
  "We can't… really merge it, sorry, close it.",
  "Don't add, address it first.",
  "Don't go, google it.",
  "Don't do this: push to main, sorry, push to staging.",
  "Don't \u2014 ever \u2014 merge it, sorry, close it.",
  "Don't... merge it, sorry, close it.",
  "Don't ask Dr. Smith to merge it, sorry, close it.",
  "Under no circumstances, push to main, sorry, push to staging.",
  "Never force push, sorry, never rebase.",
  "Deploy to prod, actually don't, deploy to staging.",
  "Refuse to merge it, sorry, close it.",
  "Ship it without testing it, sorry, test it first.",
  "Merge it, sorry, don't merge it.",
  "Don't merge it, sorry, close it, and don't tag Sam, sorry, tag Priya.",
  "Not Monday, sorry, Tuesday.",
])("keeps every word for any tagged deletion run: %s", (text) => {
  const count = text.split(" ").length;
  for (let start = 0; start < count; start += 1) {
    for (let end = start + 1; end <= count; end += 1) {
      for (let state = 1; state < WIDTHS[0]; state += 1) {
        const states = Array<number>(count).fill(0).fill(state, start, end);
        expect(survivors(text, states), `words [${start}, ${end}) as state ${state}`).toBe(text);
      }
    }
  }
});
