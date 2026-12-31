import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { AuthSessionId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  type EnvironmentSessionPrincipalShape,
} from "@t3tools/contracts/environmentHttp";
import {
  hashDecisionChoices,
  hashDecisionContent,
  hashDecisionSpecifics,
} from "@t3tools/shared/decisionInbox";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import {
  matchesSideChatEdit,
  SideChatEditPatch,
  matchesSideChatTakeBackEdit,
  sideChatEditReceipt,
  isSideChatCloseRequest,
  matchesSideChatChoice,
} from "./decisionSideChat.ts";
import * as DecisionInbox from "./decisionInbox.ts";
import * as ThreadManagementService from "./orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "./processRunner.ts";

const NOW_MS = Date.parse("2026-06-01T12:00:00.000Z");
const TestLayer = ProcessRunner.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const choice = {
  key: "plan",
  label: "Plan",
  suggest: "ship",
  options: [
    { id: "ship", label: "Ship it", outcome: "Goes out today." },
    { id: "hold", label: "Hold", outcome: "Nothing changes." },
  ],
};

const openItem = {
  itemId: "a",
  project: "demo",
  kind: "decision",
  title: "Ship the release?",
  why: "Two fixes wait on it.",
  body: "",
  choices: [choice],
  refs: [],
  createdAt: "2026-06-01T10:00:00.000Z",
  urgency: "now",
};

const editable = {
  ...openItem,
  kind: "decision",
  urgency: "now",
  status: "open",
  statusSummary: "Ready",
  facts: [
    { k: "Cost", v: "$40" },
    { k: "Owner", v: "Team" },
    { k: "City", v: "Paris" },
  ],
  choices: [
    {
      ...choice,
      key: "choice",
      options: [...choice.options, { id: "wait", label: "Wait", outcome: "" }],
    },
  ],
} as const;

it("limits edits to named fields, explicitly removed facts and verified details", () => {
  const title = "Ship?";
  const facts = editable.facts.map(({ k, v }) => ({ label: k, value: v }));
  const cost = { label: "Cost", value: "$50" };
  const match = (words: string, patch: Parameters<typeof matchesSideChatEdit>[1]) =>
    matchesSideChatEdit(editable, patch, words);
  for (const words of [
    "sure",
    "should we change the title?",
    "change title?",
    "later",
    "change the title tomorrow",
    "don't change title",
    "close the card",
    "go with A",
    "when the title changes, also drop Hold",
  ])
    expect(match(words, { title }), words).toBe(false);
  for (const patch of [
    {},
    { title: editable.title },
    { title: "a".repeat(91) },
    { title, why: null },
    { title, why: "other" },
    { title, dropChoice: "hold" },
    { title, autoExpandContext: true },
  ])
    expect(match("shorten the title", patch)).toBe(false);
  expect(match('change title to "Renew?"', { title: "Different" })).toBe(false);
  expect(match("shorten title and why", { title, why: "Fixes" })).toBe(true);
  expect(match("update status summary to Pending", { statusSummary: "Pending" })).toBe(true);
  expect(match("update status", { statusSummary: "x".repeat(151) })).toBe(false);
  expect(match("edit why", { why: null })).toBe(false);
  expect(match("clear why", { why: null })).toBe(true);
  expect(match("edit facts", { facts: null })).toBe(false);
  expect(match("clear all facts", { facts: null })).toBe(true);
  expect(match("remove the Owner fact", { facts: [facts[0]!, facts[2]!] })).toBe(true);
  expect(
    match("add fact Color: Blue", { facts: [...facts, { label: "Color", value: "Blue" }] }),
  ).toBe(true);
  const words = "change Cost to $50";
  expect(match(words, { facts: [cost, ...facts.slice(1)] })).toBe(true);
  for (const next of [
    [cost],
    [cost, ...facts.slice(1).reverse()],
    [cost, { label: "Owner", value: "Other" }, facts[2]!],
    [{ ...cost, value: "$500" }, ...facts.slice(1)],
  ])
    expect(match(words, { facts: next })).toBe(false);
  for (const detail of [
    "$400",
    "25",
    "2027-04-01",
    "April 1, 2027",
    "https://example.test/a",
    "a@example.test",
    "£15",
    "15%",
  ]) {
    const value = "Pay " + detail;
    for (const field of ["title", "why", "statusSummary"]) {
      const patch = { [field]: value };
      expect(match("rewrite " + field, patch), detail).toBe(false);
      expect(match("change " + field + ' to "' + value + '"', patch), detail).toBe(true);
    }
  }
  expect(match("rewrite the title", { title: "Pay $40" })).toBe(true);
  for (const prefix of ["C$", "US$", "A$", "CA$", "NZ$", "£", "€", "¥"])
    expect(match("rewrite title", { title: prefix + "40" }), prefix).toBe(false);
  for (const scale of [
    " thousand",
    " million",
    " billion",
    " trillion",
    "k",
    "m",
    "b",
    "bn",
    "%",
    " percent",
  ])
    expect(match("rewrite title", { title: "$40" + scale }), scale).toBe(false);
  expect(match("rewrite why", { why: "Terms may change." })).toBe(true);
  for (const date of ["5 May", "May 5", "May 2026"])
    expect(
      matchesSideChatEdit({ ...editable, body: "5 or 2026" }, { title: date }, "rewrite title"),
      date,
    ).toBe(false);
  expect(
    matchesSideChatEdit(
      { ...editable, body: "renew by friday" },
      { title: "Renew by Friday" },
      "rewrite title",
    ),
  ).toBe(true);
});

it("accounts for every edit clause and rejects partial or ambiguous patches", () => {
  const title = "Renew?";
  const why = "Legal already agreed to everything.";
  const statusSummary = "Pending";
  for (const [words, patch] of [
    ["Shorten the title, the why is fine", { title, why }],
    ["Shorten the title, status is good", { title, statusSummary }],
    ["fix the title, why did it change", { title, why }],
    ["change the title to Costs and why they matter", { why }],
    ["change the title to Costs, status and owner", { statusSummary }],
    ["shorten the title, actually leave it", { title }],
    ["change the title. No, leave it", { title }],
    ["shorten the title after Sam replies", { title }],
    ["change the title is a bad idea", { title }],
    ["shorten the title and why", { title }],
    ["shorten the title and rewrite title", { title }],
    ["change the title", { title }],
    ["clear the facts, except Cost", { facts: null }],
    ["remove the facts, keep Cost", { facts: null }],
    ["remove the facts but keep Cost", { facts: null }],
    ["clear facts and leave Cost alone", { facts: null }],
  ] as const)
    expect(matchesSideChatEdit(editable, patch, words), words).toBe(false);
  for (const words of [
    "drop B, actually no",
    "drop B, once legal agrees",
    "drop Hold, wait",
    "drop Hold, nevermind",
    "drop Hold, but only after Sam agrees",
    "drop Hold; ask me first",
    "drop Hold, next week",
    "drop B and take A",
    "drop B and use A",
    "drop B, A it is",
    "drop B, let's do A",
    "drop B and ship",
    "drop B and archive the card",
    "drop Hold and Wait",
  ])
    expect(matchesSideChatEdit(editable, { dropChoice: "hold" }, words), words).toBe(false);

  const question = editable.choices[0];
  const clash = {
    ...editable,
    choices: [
      { ...question, options: [...question.options, { id: "cost", label: "Cost", outcome: "" }] },
    ],
  };
  const facts = editable.facts.slice(1).map(({ k, v }) => ({ label: k, value: v }));
  for (const patch of [{ facts }, { dropChoice: "cost" }, { facts, dropChoice: "cost" }])
    expect(matchesSideChatEdit(clash, patch, "remove Cost")).toBe(false);
  expect(matchesSideChatEdit(clash, { facts }, "remove the Cost fact")).toBe(true);
  expect(matchesSideChatEdit(clash, { dropChoice: "cost" }, "remove option Cost")).toBe(true);
  const rents = {
    ...editable,
    facts: [
      { k: "Rent", v: "$40" },
      { k: "rent", v: "$30" },
    ],
  };
  for (const value of ["$30", "$50"])
    expect(
      matchesSideChatEdit(
        rents,
        {
          facts: [
            { label: "Rent", value: "$50" },
            { label: "rent", value },
          ],
        },
        "change Rent to $50",
      ),
    ).toBe(false);
  const reason = { ...editable, facts: [{ k: "Reason", v: "Old" }] };
  const replacement = [{ label: "Reason", value: "X" }];
  for (const patch of [{ why: "X" }, { facts: replacement }, { why: "X", facts: replacement }])
    expect(matchesSideChatEdit(reason, patch, "change the reason to X")).toBe(false);
});

it("binds each literal replacement to its own target, keeping quoted clauses intact", () => {
  const match = (words: string, patch: Parameters<typeof matchesSideChatEdit>[1]) =>
    matchesSideChatEdit(editable, patch, words);
  expect(match("change the title to Renew now", { title: "Cancel the vendor contract" })).toBe(
    false,
  );
  expect(match('change the title to "Renew now" please', { title: "Cancel the contract" })).toBe(
    false,
  );
  const words = 'change the title to "A plan" and the why to "It ends"';
  expect(match(words, { title: "Other", why: "Unrelated" })).toBe(false);
  expect(match(words, { title: "It ends", why: "A plan" })).toBe(false);
  expect(match(words, { title: "A plan", why: "It ends." })).toBe(true);
  for (const title of [
    "Costs and why they matter",
    "Should we renew?",
    "close this card",
    "Costs, status and owner",
  ])
    expect(match('change title to "' + title + '" please', { title }), title).toBe(true);
  for (const separator of [" to ", " as ", " with ", ": "]) {
    const request = "rewrite status" + separator + "Renew now please";
    expect(match(request, { statusSummary: "Renew NOW!" })).toBe(true);
    expect(match(request, { statusSummary: "Pending" })).toBe(false);
  }
  const owner = (value: string) =>
    editable.facts.map(({ k, v }) => ({ label: k, value: k === "Owner" ? value : v }));
  expect(match("change Owner to Kim", { facts: owner("Someone else") })).toBe(false);
  expect(match("change Owner to Kim", { facts: owner("Kim") })).toBe(true);
  for (const verb of ["rewrite", "fix", "shorten", "reword", "tighten"]) {
    for (const separator of [" to ", ": "]) {
      const start = verb + " the title" + separator;
      expect(match(start + "Costs and why", { title: "Costs", why: "Approved" })).toBe(false);
      expect(
        match(start + "Costs and status", { title: "Costs", statusSummary: "Ready now" }),
      ).toBe(false);
      expect(match(start + "Kim and Owner", { title: "Kim", facts: owner("Kim") })).toBe(false);
      expect(match(start + '"Costs and why"', { title: "Costs and why" })).toBe(true);
    }
  }
});

it("rejects invisible characters and line breaks in new or changed fields", () => {
  const decode = Schema.decodeUnknownOption(SideChatEditPatch);
  const facts = editable.facts.map(({ k, v }) => ({ label: k, value: v }));
  for (const value of [
    "It \u202elapses soon.",
    "See evil\u200b.com now",
    "It lapses.\n\nApproved by Joel.",
    "A\tB",
    "A\rB",
    "A\0B",
    "A\u200cB",
    "A\u200dB",
    "A\u2028B",
    "A\u2029B",
    "\ufeffTitle",
  ]) {
    for (const [words, patch] of [
      ["rewrite title", { title: value }],
      ["rewrite status", { statusSummary: value }],
      ["reword the why", { why: value }],
      ["change Cost to " + value, { facts: [{ label: "Cost", value }, ...facts.slice(1)] }],
      ["add fact " + value + ": Blue", { facts: [...facts, { label: value, value: "Blue" }] }],
      ["add fact Color: " + value, { facts: [...facts, { label: "Color", value }] }],
    ] as const) {
      if (!("facts" in patch)) expect(Option.isNone(decode(patch)), words).toBe(true);
      expect(matchesSideChatEdit(editable, patch, words), words).toBe(false);
    }
  }
  const note = { k: "Note", v: "First line\nSecond line" };
  const item = { ...editable, facts: [note, ...editable.facts] };
  const kept = { label: note.k, value: note.v };
  expect(matchesSideChatEdit(item, { facts: [kept, ...facts.slice(1)] }, "remove Cost")).toBe(true);
  expect(matchesSideChatEdit(item, { facts: [...facts, kept] }, "remove Cost")).toBe(false);
});

it("only expands an emphatic yes on an unguarded Yes/No decision without undo", () => {
  const options = [
    { id: "use", label: "Yes", outcome: "Use the new layout." },
    { id: "keep", label: "No", outcome: "Keep the original layout." },
  ];
  const question = { ...editable.choices[0], options };
  const card = { ...editable, choices: [question] };
  const emphatic = [
    "the answer is still yes",
    "the answer is always yes",
    "we've talked about this and every time the answer is yes",
    "we've discussed this so many fucking times, and every single time the answer is fucking yes",
    "We’ve discussed this so many fucking times, and every single time the answer is fucking yes.",
  ];
  for (const words of ["yes", "Yes!", ...emphatic]) {
    expect(matchesSideChatChoice(card, { choice: "use" }, words), words).toBe(true);
    expect(matchesSideChatChoice(card, { choice: "keep" }, words), words).toBe(false);
  }
  for (const words of emphatic) {
    for (const other of [
      { ...card, reversible: { value: true, why: "Editable" } },
      { ...card, guard: { class: "outward", specifics: "Publish the layout" } },
      { ...card, kind: "approval" },
      { ...card, choices: [{ ...question, options: [...options, ...choice.options] }] },
    ] as const) {
      expect(matchesSideChatChoice(other, { choice: "use" }, words), words).toBe(false);
    }
  }
  for (const words of [
    "yes?",
    "not yes",
    "yes or no",
    "yes, no",
    "if we agree, the answer is yes",
    "someone said, the answer is yes",
    "keep the original and use the new layout",
    "yes, keep the original",
    "use the new layout unless legal objects",
    "I might use the new layout",
    "I reject the new layout",
    "don't use the new layout",
  ]) {
    for (const { id } of options)
      expect(matchesSideChatChoice(card, { choice: id }, words), words).toBe(false);
  }
  expect(matchesSideChatChoice(editable, { choice: "hold" }, "hold or wait")).toBe(false);
});

it("requires a whole label, id or position inside a pick without undo", () => {
  const options = [
    { id: "now", label: "Ship it", outcome: "Release today." },
    { id: "later", label: "Hold off", outcome: "Wait 60 days." },
    { id: "apply", label: "Use now", outcome: "" },
  ];
  const item = { ...editable, choices: [{ ...editable.choices[0], options }] };
  const picks = (words: string) =>
    options.filter(({ id }) => matchesSideChatChoice(item, { choice: id }, words));
  for (const words of [
    "go with Hold off",
    "pick later",
    "choose the second one",
    "select 2",
    "let’s do Hold off",
    "option 2",
    "Hold off please",
    "yes, Hold off",
  ]) {
    expect(picks(words), words).toEqual([options[1]]);
  }
  expect(picks("Use now please")).toEqual([options[2]]);
  expect(picks("yes, Use now")).toEqual([options[2]]);
  for (const words of [
    "later",
    "hold",
    "wait 60 days",
    "I think 2",
    "go with later, the answer is yes",
  ]) {
    expect(picks(words), words).toEqual([]);
  }
});

it("requires a complete selection when only the number identifies a reversible option", () => {
  const card = { ...editable, reversible: { value: true, why: "Editable" } };
  const picks = (words: string) =>
    card.choices[0].options
      .filter(({ id }) => matchesSideChatChoice(card, { choice: id }, words))
      .map(({ id }) => id);
  for (const words of [
    "2",
    "2.",
    "2!",
    "2 please",
    "2, please",
    "2 pls",
    "2 thanks",
    "2 👍",
    "#2",
    "option 2",
    "choice 2",
    "number 2",
    "no. 2",
    "no.2",
    "item 2",
    "two",
    "the second one",
    "second",
    "second one",
    "2nd",
    "the 2nd one",
    "second option",
    "go with the second one",
    "ya 2",
    "yeah 2",
    "yep 2",
    "yes 2",
    "yes, 2",
    "ok 2",
    "ok, 2 please",
    "sure 2",
    "sure, option 2",
    "alright 2",
    "go with 2",
    "2 sounds good",
    "2 works",
    "2 is good",
    "2 looks good",
    "2 it is",
    "2 for now",
    "I'd go with 2",
    "I think 2",
    "the second one looks good",
    "go with 2, it's cheaper",
    "2 because it's cheaper",
    "2 ✅",
    "(2)",
    "let's go with 2",
    "let's do 2",
    "lets do 2",
    "do 2",
    "pick 2",
    "choose 2",
    "select 2",
    "take 2",
    "I'll take 2",
    "I'll go with 2",
    "use 2",
    "make it 2",
    "vote 2",
    "put me down for 2",
    "I want 2",
    "I'd like 2",
    "my pick is 2",
    "go for 2",
    "hold",
  ])
    expect(picks(words), words).toEqual(["hold"]);
  for (const words of [
    "drop 2",
    "drop 2 pls",
    "drop 2 because it's stale",
    "drop 2 right now",
    "remove the second item",
    "drop the second one, it's stale",
    "get rid of 2 pls",
    "scrap 2",
    "lose option 2",
    "kill 2",
    "not 2",
    "2 is out",
    "anything but 2",
    "take 2 off the list",
    "drop two",
    "no 2",
    "no two",
    "no Hold",
    "2 looks wrong",
    "option 2 is bad",
    "strike Hold",
    "Hold looks wrong",
    "Hold, drop it",
    "Hold 👎",
    "2 👎",
    "2 or 1",
    "2, actually no",
    "go with 2, it's stale",
    "go with 2 because it's cheaper, drop 1",
    "delete hold pls",
    "drop hold because it's stale",
    "nix hold",
    "cross out hold",
    "skip hold",
    "hold is out",
    "hold's out",
    "hold out",
    "take hold off the list",
    "anything but hold",
    "everything but hold",
    "all but hold",
    "except hold",
    "not hold",
  ])
    expect(picks(words), words).toEqual([]);
  for (const verb of [
    "drop",
    "remove",
    "delete",
    "clear",
    "get rid of",
    "scrap",
    "lose",
    "kill",
    "nix",
    "cross out",
    "skip",
    "omit",
    "exclude",
    "cut",
    "toss",
    "ditch",
    "nuke",
    "pull",
  ]) {
    expect(picks(verb + " hold right now"), verb).toEqual([]);
    const question = editable.choices[0];
    const options = [{ id: "action", label: verb, outcome: "" }, ...question.options.slice(1)];
    const item = { ...card, choices: [{ ...question, options }] };
    for (const words of [verb + " 2 pls", verb + " hold because it's stale"]) {
      expect(matchesSideChatChoice(item, { choice: "action" }, words), words).toBe(false);
    }
  }
});

it("matches quantities with their units and refuses conflicting positions for picks and drops", () => {
  const question = editable.choices[0];
  for (const [labels, picks, rejected] of [
    [
      ["30 days", "60 days", "90 days"],
      ["60", "let's do 60 days", "60 days sounds good", "I'll take 60 days"],
      ["no 60 days", "not 60 days", "drop 60 days", "skip 60 days", "60 days 👎", "60 ❌"],
    ],
    [["Node 18", "Node 20", "Node 22"], ["20", "let's do Node 20"], ["remove Node 20"]],
    [["First week", "Second week", "Third week"], ["let's do the second week"], []],
    [
      ["2 pm", "3 pm", "4 pm"],
      ["3 pm", "3pm", "pick 3 pm please"],
      ["3", "three", "3 works", "drop 3"],
    ],
    [["1 year", "3 years", "5 years"], ["3 year please", "3 years"], ["3"]],
    [["Single column", "Two columns", "Hold"], ["two column"], []],
  ] as const) {
    const options = question.options.map((option, i) => ({ ...option, label: labels[i]! }));
    const item = {
      ...editable,
      reversible: { value: true, why: "Editable" },
      choices: [{ ...question, options }],
    };
    for (const words of [...picks, ...rejected]) {
      const selected = options.filter(({ id }) =>
        matchesSideChatChoice(item, { choice: id }, words),
      );
      expect(selected, words).toEqual(picks.some((pick) => pick === words) ? [options[1]] : []);
    }
    if (labels[1] === "3 pm") {
      for (const { id } of options) {
        expect(matchesSideChatEdit(item, { dropChoice: id }, "drop 3")).toBe(false);
        expect(matchesSideChatEdit(item, { dropChoice: id }, "drop 3 pm")).toBe(id === "hold");
      }
    }
  }
});

it("keeps exact option labels starting with No or Drop it pickable and stays linear on repeated endings", () => {
  const question = editable.choices[0];
  for (const [labels, pick, rejected] of [
    [["Apply change", "No change", "Wait"], "No change", "No change 👎"],
    [["Delete it", "No, keep it", "Wait"], "No, keep it", "No, keep it ❌"],
    [["Full refund", "No refund", "Wait"], "No refund please", "no refund 👎"],
    [["Keep it", "Drop it", "Wait"], "go with Drop it", "Drop it 👎"],
  ] as const) {
    const options = question.options.map((option, i) => ({ ...option, label: labels[i]! }));
    const item = { ...editable, choices: [{ ...question, options }] };
    expect(
      options.filter(({ id }) => matchesSideChatChoice(item, { choice: id }, pick)),
      pick,
    ).toEqual([options[1]]);
    expect(
      options.filter(({ id }) => matchesSideChatChoice(item, { choice: id }, rejected)),
      rejected,
    ).toEqual([]);
  }
  expect(matchesSideChatChoice(editable, { choice: "hold" }, "go with Drop it")).toBe(false);

  const repeated = "2" + " works for me".repeat(60) + " x";
  expect(matchesSideChatChoice(editable, { choice: "hold" }, repeated)).toBe(false);
});

it("resolves a position, id and label to a single option for picks and drops", () => {
  const question = editable.choices[0];
  for (const [ids, labels, aligned] of [
    [["3", "1", "2"], ["Ship", "Hold", "Wait"], false],
    [["three", "one", "two"], ["Ship", "Hold", "Wait"], false],
    [["a", "b", "c"], ["2", "1", "Wait"], false],
    [["1", "2", "3"], ["Ship", "Hold", "Wait"], true],
  ] as const) {
    const options = ids.map((id, i) => ({ id, label: labels[i]!, outcome: "" }));
    const item = { ...editable, choices: [{ ...question, options }] };
    for (const digit of ["1", "2"]) {
      for (const name of [digit, "option " + digit, "number " + digit]) {
        for (const { id } of options) {
          const expected = aligned && id === digit;
          expect(matchesSideChatEdit(item, { dropChoice: id }, "drop " + name), name).toBe(
            expected,
          );
          for (const words of [name, "pick " + name, "yes, " + name + " please"]) {
            expect(matchesSideChatChoice(item, { choice: id }, words), words).toBe(expected);
          }
          expect(matchesSideChatChoice(item, { choice: id }, "drop " + name + " pls")).toBe(false);
        }
      }
    }
  }
});

it("separates dropping an option from withdrawal, answering and restoring it", () => {
  const patch = { dropChoice: "hold" };
  expect(matchesSideChatEdit(editable, patch, "drop B")).toBe(true);
  for (const words of [
    "drop B and go with A",
    "drop it",
    "drop that",
    "drop the card",
    "drop this card",
    "drop this one",
    "drop this option",
  ]) {
    expect(matchesSideChatEdit(editable, patch, words), words).toBe(false);
  }
  expect(matchesSideChatChoice(editable, { choice: "ship" }, "drop B and go with A")).toBe(false);
  for (const words of [
    "go with Ship it and update the title",
    "go with Ship it and update Owner to Kim",
    "let's go with Ship it and drop Hold",
  ]) {
    for (const id of ["ship", "hold"])
      expect(matchesSideChatChoice(editable, { choice: id }, words), words).toBe(false);
  }
  expect(isSideChatCloseRequest("drop this option", editable)).toBe(false);
  const question = editable.choices[0];
  const options = question.options;
  const labelled = {
    ...editable,
    choices: [
      { ...question, options: [...options, { id: "drop", label: "Drop this card", outcome: "" }] },
    ],
  };
  expect(isSideChatCloseRequest("drop this card", labelled)).toBe(false);
  expect(matchesSideChatEdit(labelled, { dropChoice: "drop" }, "drop this card")).toBe(false);
  for (const item of [
    { ...editable, choices: [question, question] },
    { ...editable, rows: { key: "plans", label: "Plans", items: [] } },
    { ...editable, choices: [{ ...question, options: options.slice(0, 2) }] },
    {
      ...editable,
      choices: [{ ...question, options: [...options, { id: "B", label: "Else", outcome: "" }] }],
    },
  ])
    expect(matchesSideChatEdit(item, patch, "drop B")).toBe(false);
  for (const id of ["later", "skip"]) {
    const reserved = { id, label: id, outcome: "" };
    expect(
      matchesSideChatEdit(
        { ...editable, choices: [{ ...question, options: [...options, reserved] }] },
        { dropChoice: id },
        "drop " + id,
      ),
    ).toBe(false);
    expect(
      matchesSideChatEdit(
        { ...editable, choices: [{ ...question, options: [...options.slice(0, 2), reserved] }] },
        patch,
        "drop B",
      ),
    ).toBe(false);
  }
  for (const words of [
    "undo that edit",
    "undo my last edit",
    "take back that edit",
    "take back my last edit",
    "revert that edit",
    "revert the title change",
    "put option B back",
    "restore option B",
    "undo dropping B",
  ])
    expect(matchesSideChatTakeBackEdit(words), words).toBe(true);
  for (const words of [
    "undo",
    "yes",
    "don't undo that edit",
    "can you undo that edit?",
    "undo that edit tomorrow",
    "undo that answer",
  ])
    expect(matchesSideChatTakeBackEdit(words), words).toBe(false);
});

it("quotes every persisted field and fact change even on a recovered receipt", () => {
  const before = {
    title: "Old",
    why: "Reason",
    statusSummary: "Ready",
    facts: [
      { k: "City", v: "Paris" },
      { k: "Owner", v: "Team" },
    ],
    choices: [{ value: "hold", label: "Hold" }],
  };
  const after = {
    title: "New",
    statusSummary: "Waiting",
    facts: [
      { k: "City", v: "Rome" },
      { k: "Cost", v: "$40" },
    ],
    choices: [],
  };
  const saidInChat = { threadId: "thread", messageId: "message", delegated: false };
  const receipt = sideChatEditReceipt({ before, after, saidInChat }, false, true);
  for (const line of [
    "Edit already recorded.",
    'Title: "Old" → "New"',
    'Status: "Ready" → "Waiting"',
    'Why: "Reason" → cleared',
    'Fact "City": "Paris" → "Rome"',
    'Added fact "Cost": "$40"',
    'Removed fact "Owner": "Team"',
    'Dropped option: "Hold"',
    "Answer this one on the card. It changed, so a desk has to check again that the pick can be undone.",
    "decision_show",
  ])
    expect(receipt?.message).toContain(line);
});

it("quotes sparse snapshots, clears and repeated facts by occurrence", () => {
  const sparse = { title: "Draft", choices: [], why: null, facts: null };
  const filled = {
    ...sparse,
    why: "Ready",
    facts: [
      { k: "Team", v: "One" },
      { k: "Team", v: "Two" },
    ],
  };
  const saidInChat = { threadId: "thread", messageId: "message", delegated: false };
  for (const recovered of [false, true]) {
    const clear = sideChatEditReceipt(
      { before: filled, after: sparse, saidInChat },
      true,
      recovered,
    );
    expect(clear?.message).toContain(
      'Why: "Ready" → cleared\nRemoved fact "Team": "One"\nRemoved fact "Team": "Two"',
    );
    const restore = sideChatEditReceipt(
      { before: sparse, after: filled, saidInChat, takesBack: "clear" },
      false,
      recovered,
    );
    expect(restore?.message).toContain(
      'Why: cleared → "Ready"\nAdded fact "Team": "One"\nAdded fact "Team": "Two"',
    );
  }
  const changed = {
    ...filled,
    facts: [
      { k: "Team", v: "Two" },
      { k: "Team", v: "Three" },
    ],
  };
  const receipt = sideChatEditReceipt({ before: filled, after: changed, saidInChat }, true, false);
  expect(receipt?.message).toContain('Fact "Team": "One" → "Three"');
  expect(receipt?.message).not.toContain('"Two"');
});

const guardedItem = {
  ...openItem,
  itemId: "g",
  title: "Pay the invoice?",
  urgency: "today",
  guard: { class: "money", specifics: "Pay Cafe\u0301 Ltd $40 " },
};

class DecisionInboxTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.decisionInbox,
) {}

const acquireRoutes = (
  service: DecisionInbox.DecisionInbox["Service"],
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  identity?: Pick<EnvironmentSessionPrincipalShape, "method" | "deviceType" | "proofKeyThumbprint">,
) => {
  const principal = {
    sessionId: AuthSessionId.make("session"),
    subject: "test",
    method: "bearer-access-token" as const,
    ...identity,
    scopes: new Set(scopes),
  };
  const routes = HttpApiBuilder.layer(DecisionInboxTestApi).pipe(
    Layer.provide(DecisionInbox.layerHttp),
    Layer.provide(Layer.succeed(DecisionInbox.DecisionInbox, service)),
    Layer.provide(
      Layer.succeed(EnvironmentAuthenticatedAuth, (httpEffect) =>
        Effect.provideService(httpEffect, EnvironmentAuthenticatedPrincipal, principal),
      ),
    ),
    Layer.provide(HttpPlatform.layer),
    Layer.provide(Etag.layerWeak),
    Layer.provide(NodeServices.layer),
  );
  return Effect.acquireRelease(
    Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
    (handler) => Effect.promise(() => handler.dispose()),
  );
};

const postAnswer = (body: unknown) =>
  new Request("http://127.0.0.1/api/decision-inbox/answer", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: encodeJson(body),
  });

const setupFile = Effect.fn("test.setupFile")(function* (contents: unknown) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped();
  const file = path.join(dir, "inbox.json");
  const answersFile = path.join(dir, "inbox.answers.jsonl");
  yield* fs.writeFileString(file, encodeJson(contents));
  yield* TestClock.setTime(NOW_MS);
  const env: Record<string, string> = { T3CODE_DECISION_INBOX_FILE: file };
  const service = yield* DecisionInbox.make({ readEnv: (name) => env[name] });
  return { service, answersFile };
});

const setupCommand = Effect.fn("test.setupCommand")(function* (
  respond: (input: { readonly action?: unknown }) => {
    readonly code?: number;
    readonly out: unknown;
  },
) {
  const inputs: Array<{ readonly action?: unknown; readonly payload?: unknown }> = [];
  const runner = ProcessRunner.ProcessRunner.of({
    run: (input) =>
      Effect.sync(() => {
        const request = decodeJson(input.stdin) as { readonly action?: unknown };
        inputs.push(request);
        const { code = 0, out } = respond(request);
        return {
          stdout: encodeJson(out),
          stderr: "",
          code: code as ProcessRunner.ProcessRunOutput["code"],
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        };
      }),
  });
  yield* TestClock.setTime(NOW_MS);
  const service = yield* DecisionInbox.make({
    readEnv: (name) => (name === "T3CODE_DECISION_INBOX_COMMAND" ? "inbox-tool" : undefined),
  }).pipe(Effect.provideService(ProcessRunner.ProcessRunner, runner));
  return { service, inputs };
});

describe("DecisionInbox", () => {
  it.effect("is empty when unconfigured, but never hides a configured file it cannot read", () =>
    Effect.gen(function* () {
      const unset = yield* DecisionInbox.make({ readEnv: () => undefined });
      expect(yield* unset.list()).toEqual({
        digest: expect.any(String),
        items: [],
        counts: { now: 0, today: 0, later: 0, total: 0 },
        observedAt: null,
        source: null,
      });
      const refused = yield* Effect.flip(
        unset.answer({ itemId: "a", project: "demo", values: {} }),
      );
      expect(refused._tag).toBe("DecisionInboxNotConfiguredError");

      const missing = yield* DecisionInbox.make({
        readEnv: (name) =>
          name === "T3CODE_DECISION_INBOX_FILE" ? "/nonexistent/inbox.json" : undefined,
      });
      expect(yield* Effect.flip(missing.list())).toMatchObject({ reason: "read_failed" });

      const { service } = yield* setupFile({ unexpected: true });
      expect(yield* Effect.flip(service.list())).toMatchObject({ reason: "invalid_output" });
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("reads desk reports into items", () =>
    Effect.gen(function* () {
      const { service } = yield* setupFile({
        snapshot: "2026-06-01T11:00:00.000Z",
        groups: [{ key: "ops", name: "operations", desc: "Running costs" }],
        items: [
          {
            id: "r1",
            extra_ids: ["r2"],
            group: "ops",
            kind: "approval",
            age: "2d",
            title: "Renew the domain?",
            why: "It lapses soon.",
            timeline: "Renewed yearly.",
            shows: ["Traffic is steady"],
            not_shows: ["Who owns it"],
            choices: [
              {
                key: "renew",
                label: "Renew",
                suggest: "yes",
                // oxlint-disable-next-line unicorn/no-thenable -- desk reports name an option's outcome `then`
                options: [{ v: "yes", label: "Renew", then: "Charged once." }],
              },
            ],
            rows: { key: "names", label: "Names", items: [["one", "one.test", true]] },
            refs: [["Registrar thread", null]],
          },
        ],
      });
      const inbox = yield* service.list();
      expect(inbox).toEqual({
        digest: expect.any(String),
        observedAt: "2026-06-01T11:00:00.000Z",
        source: "file",
        counts: { now: 0, today: 1, later: 0, total: 1 },
        items: [
          {
            itemId: "r1",
            project: "inbox",
            kind: "approval",
            title: "Renew the domain?",
            why: "It lapses soon.",
            body: "**So far.** Renewed yearly.\n\nShows:\n- Traffic is steady\n\nDoes not show:\n- Who owns it",
            choices: [
              {
                key: "renew",
                label: "Renew",
                suggest: "yes",
                options: [{ id: "yes", label: "Renew", outcome: "Charged once." }],
              },
            ],
            rows: {
              key: "names",
              label: "Names",
              items: [{ v: "one", label: "one.test", on: true }],
            },
            refs: ["Registrar thread", "r2"],
            createdAt: "2026-05-30T11:00:00.000Z",
            urgency: "today",
            group: { key: "ops", name: "operations" },
            badgeLabel: "operations",
            contentDigest: hashDecisionContent({
              title: "Renew the domain?",
              choices: [
                {
                  key: "renew",
                  label: "Renew",
                  suggest: "yes",
                  options: [{ id: "yes", label: "Renew", outcome: "Charged once." }],
                },
              ],
              rows: {
                key: "names",
                label: "Names",
                items: [{ v: "one", label: "one.test", on: true }],
              },
            }),
            status: "open",
          },
        ],
      });
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "unwraps redaction markers, promotes urgent group items to now, splits why, and keeps identity stable across desk/group edits",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const file = path.join(dir, "inbox.json");
        const writeBoard = (desk: string, group: string) =>
          fs.writeFileString(
            file,
            encodeJson({
              slug: "board-private",
              seed: "seed-123",
              groups: [
                { key: "urgent", label: "Before the next deadline" },
                { key: "small", label: "Replies and ownership" },
              ],
              items: [
                {
                  id: "u1",
                  group,
                  desk,
                  source: "Email from {{Alex}}",
                  kind: "approval",
                  since: "2026-05-28",
                  status: "{{Alex}} is waiting on a price.",
                  facts: [
                    { k: "Prior order", v: "10 seats for {{Acme Corp}}" },
                    { k: "Usage", v: "9 of 10 claimed" },
                  ],
                  title: "Approve {{Acme Corp}} invoice?",
                  why: "{{Alex}} asked before Friday.\n\nSecond paragraph for {{Acme Corp}}.",
                  timeline: "Sent to {{Alex}} on Monday.",
                  choices: [
                    {
                      key: "action",
                      label: "Action for {{Acme Corp}}",
                      suggest: "approve",
                      options: [
                        {
                          id: "approve",
                          label: "Pay {{Acme Corp}}",
                          outcome: "Notifies {{Alex}}.",
                        },
                      ],
                    },
                  ],
                },
              ],
            }),
          );
        yield* writeBoard("{{Billing}} (quarterly review)", "urgent");
        yield* TestClock.setTime(NOW_MS);
        const service = yield* DecisionInbox.make({
          readEnv: (name) => (name === "T3CODE_DECISION_INBOX_FILE" ? file : undefined),
        });
        const inbox = yield* service.list();
        expect(inbox.seed).toBe("seed-123");
        expect(inbox.counts).toEqual({ now: 1, today: 0, later: 0, total: 1 });
        expect(inbox.items[0]).toMatchObject({
          itemId: "u1",
          project: "board-private",
          desk: "Billing",
          group: { key: "urgent", name: "Before the next deadline" },
          source: "Email from Alex",
          statusSummary: "Alex is waiting on a price.",
          facts: [
            { k: "Prior order", v: "10 seats for Acme Corp" },
            { k: "Usage", v: "9 of 10 claimed" },
          ],
          urgency: "now",
          badgeLabel: "Before the next deadline",
          title: "Approve Acme Corp invoice?",
          why: "Alex asked before Friday.",
          body: "Second paragraph for Acme Corp.\n\n**So far.** Sent to Alex on Monday.",
          choices: [
            {
              key: "action",
              label: "Action for Acme Corp",
              suggest: "approve",
              options: [{ id: "approve", label: "Pay Acme Corp", outcome: "Notifies Alex." }],
            },
          ],
        });

        const answered = yield* service.answer({
          itemId: "u1",
          project: "board-private",
          values: { action: "approve" },
        });
        expect(answered.settlement).toBe("admitted");

        // Rewording desk or moving group must not reopen an already-answered item.
        yield* writeBoard("Finance & Ops; updated", "small");
        const afterEdit = yield* service.list();
        expect(afterEdit.items[0]?.status).toBe("answered");
        expect(afterEdit.counts.total).toBe(0);
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("leaves out an item whose guard is malformed instead of showing it unguarded", () =>
    Effect.gen(function* () {
      const { service } = yield* setupFile([
        openItem,
        { ...openItem, itemId: "b", guard: { class: "cash", specifics: "Pay $40" } },
        { ...openItem, itemId: "c", guard: { class: "money" } },
      ]);
      expect((yield* service.list()).items.map((item) => item.itemId)).toEqual(["a"]);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("records an answer once, even when two arrive together", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { service, answersFile } = yield* setupFile({ items: [openItem] });
      // A crash mid-append leaves a cut line with no newline.
      yield* fs.writeFileString(answersFile, '{"action":"ans');

      const answer = { itemId: "a", project: "demo", values: { plan: "ship" } };
      const results = yield* Effect.all(
        [Effect.result(service.answer(answer)), Effect.result(service.answer(answer))],
        { concurrency: "unbounded" },
      );
      expect(results.map((result) => result._tag).sort()).toEqual(["Failure", "Success"]);
      expect(yield* Effect.flip(service.answer(answer))).toMatchObject({
        _tag: "DecisionInboxItemClosedError",
        status: "answered",
      });

      const lines = (yield* fs.readFileString(answersFile)).trimEnd().split("\n");
      expect(lines).toHaveLength(2);
      expect(decodeJson(lines[1])).toMatchObject({
        action: "answer",
        recordedAt: "2026-06-01T12:00:00.000Z",
        payload: {
          ...answer,
          text: "### Q1. Ship the release?\nAnswer: Ship it (your recommendation)\n[ref: a plan=ship]",
        },
      });

      const inbox = yield* service.list();
      expect(inbox.items[0]?.status).toBe("answered");
      expect(inbox.counts.total).toBe(0);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("refuses answers the item does not offer and writes nothing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { service, answersFile } = yield* setupFile({ items: [openItem] });
      const base = { itemId: "a", project: "demo" };
      const problems = yield* Effect.all([
        Effect.flip(service.answer({ ...base, values: {} })),
        Effect.flip(service.answer({ ...base, values: { plan: "sell" } })),
        Effect.flip(service.answer({ ...base, values: { plan: "ship" }, rows: { x: [] } })),
      ]);
      expect(problems).toMatchObject([
        { problem: "empty" },
        { problem: "choice" },
        { problem: "row" },
      ]);
      expect(
        yield* Effect.flip(service.answer({ ...base, project: "other", values: { plan: "ship" } })),
      ).toMatchObject({ _tag: "DecisionInboxItemNotFoundError" });
      expect(yield* fs.exists(answersFile)).toBe(false);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("accepts a guarded answer only with the hash of the exact specifics", () =>
    Effect.gen(function* () {
      const { service } = yield* setupFile({
        items: [
          guardedItem,
          { ...guardedItem, itemId: "bad", guard: { class: "money", specifics: "\ud800" } },
        ],
      });
      const answer = { itemId: "g", project: "demo", values: { plan: "ship" } };
      // SHA-256 of "Pay Café Ltd $40 " with a composed é, computed outside this codebase.
      const hash = "929e1d6dccc4680a3aebfd85102a2c3e8f97d0d9c4368b4ea3762c2f7235397e";
      expect(hashDecisionSpecifics(guardedItem.guard.specifics)).toBe(hash);

      expect(yield* Effect.flip(service.answer(answer))).toMatchObject({ problem: "missing" });
      const trimmedHash = hashDecisionSpecifics(guardedItem.guard.specifics.trim())!;
      expect(
        yield* Effect.flip(service.answer({ ...answer, specificsHash: trimmedHash })),
      ).toMatchObject({ problem: "mismatch" });
      expect(
        yield* Effect.flip(service.answer({ ...answer, itemId: "bad", specificsHash: hash })),
      ).toMatchObject({ problem: "unhashable" });
      expect((yield* service.list()).counts.total).toBe(2);

      expect(yield* service.answer({ ...answer, specificsHash: hash })).toMatchObject({
        ok: true,
        itemId: "g",
        specificsHash: hash,
      });
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "returns a deferred item when its time comes, and lets it be answered before then",
    () =>
      Effect.gen(function* () {
        const { service } = yield* setupFile({ items: [openItem] });
        const target = { itemId: "a", project: "demo" };
        expect(
          yield* Effect.flip(service.defer({ ...target, until: "2026-06-01T11:00:00.000Z" })),
        ).toMatchObject({ _tag: "DecisionInboxDeferInvalidError" });

        yield* service.defer({ ...target, until: "2026-06-01T13:00:00.000Z" });
        const deferred = yield* service.list();
        expect(deferred.items[0]?.status).toBe("deferred");
        expect(deferred.counts).toEqual({ now: 0, today: 0, later: 1, total: 1 });

        yield* TestClock.adjust("1 hour");
        expect((yield* service.list()).counts).toEqual({ now: 1, today: 0, later: 0, total: 1 });

        yield* service.defer(target);
        yield* service.answer({ ...target, values: { plan: "hold" } });
        expect((yield* service.list()).items[0]?.status).toBe("answered");
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "checks the guard before a command sees the answer, and trusts only an ok receipt",
    () =>
      Effect.gen(function* () {
        let ok = false;
        const { service, inputs } = yield* setupCommand(({ action }) =>
          action === "list"
            ? { out: { items: [guardedItem], source: "desk" } }
            : { out: { ok, receiptId: "r-1" } },
        );
        expect(yield* service.list()).toMatchObject({
          source: "desk",
          observedAt: "2026-06-01T12:00:00.000Z",
        });

        const answer = { itemId: "g", project: "demo", values: { plan: "ship" }, note: "Go" };
        expect(yield* Effect.flip(service.answer(answer))).toMatchObject({ problem: "missing" });
        expect(inputs.map((input) => input.action)).toEqual(["list", "list"]);

        const signed = {
          ...answer,
          specificsHash: hashDecisionSpecifics(guardedItem.guard.specifics)!,
        };
        expect(yield* Effect.flip(service.answer(signed))).toMatchObject({
          reason: "command_refused",
        });
        ok = true;
        expect(yield* service.answer(signed)).toEqual({
          ok: true,
          itemId: "g",
          recordedAt: "2026-06-01T12:00:00.000Z",
          receiptId: "r-1",
          specificsHash: signed.specificsHash,
        });
        expect(inputs.at(-1)).toMatchObject({ action: "answer", payload: signed });
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("reports a failing command instead of an empty inbox", () =>
    Effect.gen(function* () {
      const { service } = yield* setupCommand(() => ({ code: 3, out: { items: [] } }));
      expect(yield* Effect.flip(service.list())).toMatchObject({
        reason: "command_failed",
        exitCode: 3,
      });
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("blocks program sessions on both answer paths and Undo even with operate scope", () =>
    Effect.gen(function* () {
      const { service, answersFile } = yield* setupFile([openItem]);
      const bot = yield* acquireRoutes(service, [AuthOrchestrationOperateScope], {
        method: "bearer-access-token",
        deviceType: "bot",
      });
      const answer = { project: "demo", itemId: "a", values: { plan: "ship" } };
      for (const request of [
        postAnswer(answer),
        postAnswer({ ...answer, threadId: "chat" }),
        new Request("http://127.0.0.1/api/decision-inbox/undo", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeJson({ project: "demo", itemId: "a", submissionKey: "attempt" }),
        }),
      ]) {
        const response = yield* Effect.promise(() => bot.handler(request));
        expect(response.status).toBe(403);
        expect(yield* Effect.promise(() => response.json())).toMatchObject({
          message: expect.stringContaining("person session"),
        });
      }
      expect(yield* (yield* FileSystem.FileSystem).exists(answersFile)).toBe(false);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect.each([
    { method: "dpop-access-token", deviceType: "mobile" },
    { method: "dpop-access-token", deviceType: "desktop" },
    { method: "browser-session-cookie", deviceType: "bot" },
  ] as const)("allows legacy Inbox answers from $method on $deviceType", (identity) =>
    Effect.gen(function* () {
      const { service } = yield* setupFile([openItem]);
      const client = yield* acquireRoutes(service, [AuthOrchestrationOperateScope], identity);
      const response = yield* Effect.promise(() =>
        client.handler(
          postAnswer({
            project: "demo",
            itemId: "a",
            values: { plan: "ship" },
          }),
        ),
      );
      expect(response.status).toBe(200);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("audits accepted terms once without logging the session, card or answer text", () =>
    Effect.gen(function* () {
      const { service } = yield* setupFile([{ ...guardedItem, cardRevision: 5 }]);
      const logs: unknown[] = [];
      const principal = {
        sessionId: AuthSessionId.make("session"),
        subject: "test",
        method: "dpop-access-token",
        deviceType: "mobile",
        proofKeyThumbprint: "thumbprint",
        scopes: new Set([AuthOrchestrationOperateScope]),
      } as const;
      const specificsHash = hashDecisionSpecifics(guardedItem.guard.specifics)!;
      const submit = service.answer(
        {
          project: "demo",
          itemId: "g",
          values: { plan: "ship" },
          note: "private note",
          text: "private answer",
          submissionKey: "attempt",
          specificsHash,
        },
        principal,
      );
      yield* Effect.all([submit, submit]).pipe(
        Effect.provide(
          Logger.layer([Logger.make(({ message }) => logs.push(message))], {
            mergeWithExisting: false,
          }),
        ),
      );
      expect(logs).toEqual([
        [
          "decision inbox answer accepted",
          {
            subject: "test",
            method: "dpop-access-token",
            deviceType: "mobile",
            proofKeyThumbprint: "thumbprint",
            sessionIdHash: "3f3af1ecebbd1410ab417ec0d27bbfcb5d340e177ae159b59fc8626c2dfd9175",
            path: "inbox",
            project: "demo",
            itemId: "g",
            cardRevision: 5,
            choicesHash: hashDecisionChoices(guardedItem.choices),
            contentDigest: hashDecisionContent({
              ...guardedItem,
              guard: { ...guardedItem.guard, class: "money" },
            }),
            specificsHash,
            stepUp: false,
          },
        ],
      ]);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("lets read-only clients list but not answer, and names a guard refusal", () =>
    Effect.gen(function* () {
      const { service, answersFile } = yield* setupFile({ items: [guardedItem] });
      const reader = yield* acquireRoutes(service, [AuthOrchestrationReadScope]);
      const operator = yield* acquireRoutes(service, [AuthOrchestrationOperateScope]);
      const answer = { itemId: "g", project: "demo", values: { plan: "ship" } };
      const signed = {
        ...answer,
        specificsHash: hashDecisionSpecifics(guardedItem.guard.specifics),
      };

      const listed = yield* Effect.promise(() =>
        reader.handler(new Request("http://127.0.0.1/api/decision-inbox")),
      );
      expect(listed.status).toBe(200);
      expect(yield* Effect.promise(() => listed.json())).toMatchObject({ counts: { total: 1 } });

      const forbidden = yield* Effect.promise(() => reader.handler(postAnswer(signed)));
      expect(forbidden.status).toBe(403);
      const inline = yield* Effect.promise(() =>
        operator.handler(postAnswer({ ...signed, threadId: "chat" })),
      );
      expect(inline.status).toBe(403);
      expect(yield* Effect.promise(() => inline.json())).toMatchObject({
        message: "Guarded decisions must be answered in the Inbox.",
      });
      const unsigned = yield* Effect.promise(() => operator.handler(postAnswer(answer)));
      expect(unsigned.status).toBe(400);
      expect(yield* Effect.promise(() => unsigned.json())).toMatchObject({
        reason: "decision_specifics_hash_required",
      });
      const fs = yield* FileSystem.FileSystem;
      expect(yield* fs.exists(answersFile)).toBe(false);

      const accepted = yield* Effect.promise(() => operator.handler(postAnswer(signed)));
      expect(accepted.status).toBe(200);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "forwards file-backed answers to T3CODE_DECISION_INBOX_ANSWER_COMMAND, keeps defer local, and blocks stale or refused receipts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const file = path.join(dir, "inbox.json");
        const answersFile = path.join(dir, "inbox.answers.jsonl");
        yield* fs.writeFileString(
          file,
          encodeJson({
            seed: "seed-42",
            items: [{ ...openItem, desk: "Release Ops (weekly)" }],
          }),
        );
        yield* TestClock.setTime(NOW_MS);

        const hookInputs: Array<{ readonly command: string; readonly stdin: unknown }> = [];
        let hookResponse: { readonly code?: number; readonly out: unknown } = {
          out: { ok: false, stale: true, error: "snapshot outdated" },
        };
        const runner = ProcessRunner.ProcessRunner.of({
          run: (input) =>
            Effect.sync(() => {
              hookInputs.push({ command: input.command, stdin: decodeJson(input.stdin) });
              const { code = 0, out } = hookResponse;
              return {
                stdout: encodeJson(out),
                stderr: "",
                code: code as ProcessRunner.ProcessRunOutput["code"],
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        });

        const env: Record<string, string> = {
          T3CODE_DECISION_INBOX_FILE: file,
          T3CODE_DECISION_INBOX_ANSWER_COMMAND: "record-answer-hook",
          T3CODE_HOME_THREAD_ID: "home-thread-7",
        };
        const service = yield* DecisionInbox.make({ readEnv: (name) => env[name] }).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
        );

        // Defer stays 100% local and never invokes the answer hook.
        const deferred = yield* service.defer({
          itemId: "a",
          project: "demo",
          until: "2026-06-01T13:00:00.000Z",
        });
        expect(deferred).toEqual({
          ok: true,
          itemId: "a",
          status: "deferred",
          recordedAt: "2026-06-01T12:00:00.000Z",
        });
        expect(hookInputs).toEqual([]);
        const logLinesAfterDefer = (yield* fs.readFileString(answersFile)).trimEnd().split("\n");
        expect(logLinesAfterDefer).toHaveLength(1);

        // Stale hook receipt fails cleanly without appending an answer line, and maps cleanly over HTTP.
        const answerRequest = { itemId: "a", project: "demo", values: { plan: "ship" } };
        expect(yield* Effect.flip(service.answer(answerRequest))).toMatchObject({
          _tag: "DecisionInboxStaleError",
          itemId: "a",
        });
        const operator = yield* acquireRoutes(service, [AuthOrchestrationOperateScope]);
        const staleHttp = yield* Effect.promise(() => operator.handler(postAnswer(answerRequest)));
        expect(staleHttp.status).toBe(400);
        expect(yield* Effect.promise(() => staleHttp.json())).toMatchObject({
          reason: "decision_specifics_hash_mismatch",
        });

        // Non-stale ok: false refuses, releases pending lock, and writes no answer entry.
        hookResponse = { out: { ok: false, error: "downstream busy" } };
        expect(yield* Effect.flip(service.answer(answerRequest))).toMatchObject({
          _tag: "DecisionInboxUnavailableError",
          reason: "command_refused",
        });
        const entriesBeforeAccept = (yield* fs.readFileString(answersFile))
          .trimEnd()
          .split("\n")
          .map((line) => decodeJson(line) as { readonly action?: string });
        expect(entriesBeforeAccept.filter((entry) => entry.action === "answer")).toEqual([]);
        expect(entriesBeforeAccept.filter((entry) => entry.action === "released")).toHaveLength(3);
        expect((yield* service.list()).items[0]?.status).toBe("deferred");

        // Accepted hook receipt forwards rich context, records locally, and returns settlement: "recorded".
        hookResponse = { out: { ok: true } };
        const accepted = yield* service.answer(answerRequest);
        expect(accepted).toMatchObject({
          ok: true,
          itemId: "a",
          recordedAt: "2026-06-01T12:00:00.000Z",
          settlement: "recorded",
        });
        expect(accepted.receiptId).toMatch(/^[0-9a-f-]{36}$/u);

        const lastCall = hookInputs.at(-1);
        expect(lastCall?.command).toBe("record-answer-hook");
        expect(lastCall?.stdin).toEqual({
          action: "answer",
          recordedAt: "2026-06-01T12:00:00.000Z",
          receiptId: accepted.receiptId,
          seed: "seed-42",
          homeThreadId: "home-thread-7",
          item: {
            itemId: "a",
            project: "demo",
            title: "Ship the release?",
            desk: "Release Ops",
          },
          payload: {
            ...answerRequest,
            text: "### Q1. Ship the release?\nAnswer: Ship it (your recommendation)\n[ref: a plan=ship]",
          },
        });

        // Local JSONL closes the item immediately even before the upstream file rebuilds.
        const entriesAfterAnswer = (yield* fs.readFileString(answersFile))
          .trimEnd()
          .split("\n")
          .map((line) => decodeJson(line) as { readonly action?: string });
        const answerEntries = entriesAfterAnswer.filter((entry) => entry.action === "answer");
        expect(answerEntries).toHaveLength(1);
        expect(answerEntries[0]).toMatchObject({
          action: "answer",
          receiptId: accepted.receiptId,
          payload: { itemId: "a", project: "demo", values: { plan: "ship" } },
        });
        const afterAnswer = yield* service.list();
        expect(afterAnswer.items[0]?.status).toBe("answered");
        expect(afterAnswer.counts.total).toBe(0);
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "rejects stale choicesHash before side effects and forwards matching choicesHash to answerCommand",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const file = path.join(dir, "inbox.json");
        const answersFile = path.join(dir, "inbox.answers.jsonl");
        yield* fs.writeFileString(file, encodeJson({ items: [openItem] }));
        yield* TestClock.setTime(NOW_MS);

        const hookInputs: unknown[] = [];
        const runner = ProcessRunner.ProcessRunner.of({
          run: (input) =>
            Effect.sync(() => {
              hookInputs.push(decodeJson(input.stdin));
              return {
                stdout: encodeJson({ ok: true }),
                stderr: "",
                code: 0 as ProcessRunner.ProcessRunOutput["code"],
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        });
        const env: Record<string, string> = {
          T3CODE_DECISION_INBOX_FILE: file,
          T3CODE_DECISION_INBOX_ANSWER_COMMAND: "record-answer-hook",
        };
        const service = yield* DecisionInbox.make({ readEnv: (name) => env[name] }).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
        );

        const staleRequest = {
          itemId: "a",
          project: "demo",
          values: { plan: "ship" },
          choicesHash: "0".repeat(64),
        };
        expect(yield* Effect.flip(service.answer(staleRequest))).toMatchObject({
          _tag: "DecisionInboxStaleError",
          itemId: "a",
        });
        const operator = yield* acquireRoutes(service, [AuthOrchestrationOperateScope]);
        const staleHttp = yield* Effect.promise(() => operator.handler(postAnswer(staleRequest)));
        expect(staleHttp.status).toBe(400);
        expect(yield* Effect.promise(() => staleHttp.json())).toMatchObject({
          reason: "decision_specifics_hash_mismatch",
        });
        expect(hookInputs).toEqual([]);
        expect(yield* fs.exists(answersFile)).toBe(false);

        const validChoicesHash = hashDecisionChoices([choice]);
        const accepted = yield* service.answer({
          ...staleRequest,
          choicesHash: validChoicesHash,
        });
        expect(accepted).toMatchObject({ ok: true, itemId: "a", settlement: "recorded" });
        expect(hookInputs).toHaveLength(1);
        expect(hookInputs[0]).toMatchObject({
          action: "answer",
          choicesHash: validChoicesHash,
          payload: {
            itemId: "a",
            project: "demo",
            values: { plan: "ship" },
            choicesHash: validChoicesHash,
          },
        });
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "writes a history-only T3 receipt before answerCommand for guarded items and skips it for unguarded items",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const file = path.join(dir, "inbox.json");
        const answersFile = path.join(dir, "inbox.answers.jsonl");
        yield* fs.writeFileString(file, encodeJson({ items: [openItem, guardedItem] }));
        yield* TestClock.setTime(NOW_MS);

        const events: string[] = [];
        const recordedMessages: Array<
          Parameters<
            ThreadManagementService.ThreadManagementService["Service"]["recordThreadMessage"]
          >[0]
        > = [];
        const hookInputs: unknown[] = [];

        const threadManagement = {
          getThreadShell: (threadId: ThreadId) =>
            Effect.succeed(
              threadId === ThreadId.make("home-thread-9")
                ? ({
                    id: threadId,
                    projectId: ProjectId.make("project-home"),
                    archivedAt: null,
                    deletedAt: null,
                  } as unknown as NonNullable<
                    Effect.Success<
                      ReturnType<
                        ThreadManagementService.ThreadManagementService["Service"]["getThreadShell"]
                      >
                    >
                  >)
                : null,
            ),
          recordThreadMessage: (
            input: Parameters<
              ThreadManagementService.ThreadManagementService["Service"]["recordThreadMessage"]
            >[0],
          ) =>
            Effect.sync(() => {
              events.push("recordThreadMessage");
              recordedMessages.push(input);
              return {} as Effect.Success<
                ReturnType<
                  ThreadManagementService.ThreadManagementService["Service"]["recordThreadMessage"]
                >
              >;
            }),
        };

        const runner = ProcessRunner.ProcessRunner.of({
          run: (input) =>
            Effect.sync(() => {
              events.push("answerCommand");
              hookInputs.push(decodeJson(input.stdin));
              return {
                stdout: encodeJson({ ok: true }),
                stderr: "",
                code: 0 as ProcessRunner.ProcessRunOutput["code"],
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        });

        const env: Record<string, string> = {
          T3CODE_DECISION_INBOX_FILE: file,
          T3CODE_DECISION_INBOX_ANSWER_COMMAND: "record-answer-hook",
          T3CODE_HOME_THREAD_ID: "home-thread-9",
        };
        const service = yield* DecisionInbox.make({ readEnv: (name) => env[name] }).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
          Effect.provideService(
            ThreadManagementService.ThreadManagementService,
            threadManagement as unknown as ThreadManagementService.ThreadManagementService["Service"],
          ),
        );

        const validChoicesHash = hashDecisionChoices([choice]);

        // Unguarded item: no Home thread receipt, still forwards choicesHash.
        const unguardedResult = yield* service.answer({
          itemId: "a",
          project: "demo",
          values: { plan: "ship" },
          choicesHash: validChoicesHash,
        });
        expect(unguardedResult.ok).toBe(true);
        expect(recordedMessages).toEqual([]);
        expect(events).toEqual(["answerCommand"]);
        expect(hookInputs[0]).not.toHaveProperty("t3MessageId");
        expect(hookInputs[0]).toMatchObject({ choicesHash: validChoicesHash });

        // Guarded item with stale choicesHash: fails before writing any T3 receipt or running hook.
        const specificsHash = hashDecisionSpecifics(guardedItem.guard.specifics)!;
        expect(
          yield* Effect.flip(
            service.answer({
              itemId: "g",
              project: "demo",
              values: { plan: "ship" },
              specificsHash,
              choicesHash: "f".repeat(64),
            }),
          ),
        ).toMatchObject({ _tag: "DecisionInboxStaleError", itemId: "g" });
        expect(recordedMessages).toEqual([]);

        // Valid guarded item: writes wake:"never" receipt first, then passes t3MessageId + choicesHash to hook.
        events.length = 0;
        const guardedResult = yield* service.answer({
          itemId: "g",
          project: "demo",
          values: { plan: "ship" },
          specificsHash,
          choicesHash: validChoicesHash,
        });
        expect(guardedResult.ok).toBe(true);
        expect(events).toEqual(["recordThreadMessage", "answerCommand"]);
        expect(recordedMessages).toHaveLength(1);
        const receiptMsg = recordedMessages[0]!;
        expect(receiptMsg).toMatchObject({
          projectId: ProjectId.make("project-home"),
          threadId: ThreadId.make("home-thread-9"),
          delivery: { wake: "never", sender: { label: "Decision Inbox" } },
        });
        expect(receiptMsg.text).toContain("Pay the invoice?");
        expect(receiptMsg.text).toContain("Item: g (demo)");
        expect(receiptMsg.text).toContain(
          "Answer: Ship it (your recommendation)\n[ref: g plan=ship]",
        );
        expect(receiptMsg.text).toContain("Guard: money");
        expect(receiptMsg.text).toContain(`Specifics hash: ${specificsHash}`);
        expect(receiptMsg.text).toContain(`Receipt: ${guardedResult.receiptId}`);

        expect(hookInputs[1]).toMatchObject({
          action: "answer",
          receiptId: guardedResult.receiptId,
          homeThreadId: "home-thread-9",
          choicesHash: validChoicesHash,
          t3MessageId: receiptMsg.messageId,
        });

        const logEntries = (yield* fs.readFileString(answersFile))
          .trimEnd()
          .split("\n")
          .map((line) => decodeJson(line) as { readonly action?: string });
        const answerLogEntries = logEntries.filter((entry) => entry.action === "answer");
        expect(answerLogEntries).toHaveLength(2);
        expect(answerLogEntries[1]).toMatchObject({
          action: "answer",
          receiptId: guardedResult.receiptId,
          t3MessageId: receiptMsg.messageId,
        });
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "resolves optional ThreadManagementService through DecisionInbox.layer and degrades gracefully when home thread is missing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const file = path.join(dir, "inbox.json");
        yield* fs.writeFileString(file, encodeJson({ items: [guardedItem] }));
        yield* TestClock.setTime(NOW_MS);

        const lookedUp: ThreadId[] = [];
        const threadManagement = {
          getThreadShell: (threadId: ThreadId) =>
            Effect.sync(() => {
              lookedUp.push(threadId);
              return null;
            }),
          recordThreadMessage: () => Effect.die("should not be called when home thread is missing"),
        };

        const env: Record<string, string> = {
          T3CODE_DECISION_INBOX_FILE: file,
          T3CODE_HOME_THREAD_ID: "missing-home-thread",
        };
        const inboxLayer = Layer.effect(
          DecisionInbox.DecisionInbox,
          DecisionInbox.make({ readEnv: (name) => env[name] }),
        );

        const result = yield* Effect.flatMap(DecisionInbox.DecisionInbox, (service) =>
          service.answer({
            itemId: "g",
            project: "demo",
            values: { plan: "ship" },
            specificsHash: hashDecisionSpecifics(guardedItem.guard.specifics)!,
          }),
        ).pipe(
          Effect.provide(
            inboxLayer.pipe(
              Layer.provide(
                Layer.succeed(
                  ThreadManagementService.ThreadManagementService,
                  threadManagement as unknown as ThreadManagementService.ThreadManagementService["Service"],
                ),
              ),
            ),
          ),
        );

        expect(result.ok).toBe(true);
        expect(lookedUp).toEqual([ThreadId.make("missing-home-thread")]);
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "reuses pending receiptId and guarded receipt after timeout, blocks conflicting retries, and handles idempotent post-success retries",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const file = path.join(dir, "inbox.json");
        const answersFile = path.join(dir, "inbox.answers.jsonl");
        yield* fs.writeFileString(file, encodeJson({ items: [guardedItem] }));
        yield* TestClock.setTime(NOW_MS);

        const recordedMessages: unknown[] = [];
        const threadManagement = {
          getThreadShell: (threadId: ThreadId) =>
            Effect.succeed({
              id: threadId,
              projectId: ProjectId.make("project-home"),
              archivedAt: null,
              deletedAt: null,
            } as unknown as NonNullable<
              Effect.Success<
                ReturnType<
                  ThreadManagementService.ThreadManagementService["Service"]["getThreadShell"]
                >
              >
            >),
          recordThreadMessage: (input: unknown) =>
            Effect.sync(() => {
              recordedMessages.push(input);
              return {} as Effect.Success<
                ReturnType<
                  ThreadManagementService.ThreadManagementService["Service"]["recordThreadMessage"]
                >
              >;
            }),
        };

        const hookCalls: Array<{
          readonly receiptId?: string;
          readonly t3MessageId?: string;
          readonly submissionKey?: string;
        }> = [];
        let shouldTimeout = true;
        const runner = ProcessRunner.ProcessRunner.of({
          run: (input) => {
            const parsed = decodeJson(input.stdin) as {
              readonly receiptId?: string;
              readonly t3MessageId?: string;
              readonly submissionKey?: string;
            };
            hookCalls.push(parsed);
            if (shouldTimeout) {
              return Effect.fail(
                new ProcessRunner.ProcessTimeoutError({
                  command: input.command,
                  argumentCount: 0,
                  timeoutMs: 15_000,
                }),
              );
            }
            return Effect.succeed({
              stdout: encodeJson({ ok: true }),
              stderr: "",
              code: 0 as ProcessRunner.ProcessRunOutput["code"],
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            });
          },
        });

        const env: Record<string, string> = {
          T3CODE_DECISION_INBOX_FILE: file,
          T3CODE_DECISION_INBOX_ANSWER_COMMAND: "record-answer-hook",
          T3CODE_HOME_THREAD_ID: "home-thread-1",
        };
        const service = yield* DecisionInbox.make({ readEnv: (name) => env[name] }).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
          Effect.provideService(
            ThreadManagementService.ThreadManagementService,
            threadManagement as unknown as ThreadManagementService.ThreadManagementService["Service"],
          ),
        );

        const specificsHash = hashDecisionSpecifics(guardedItem.guard.specifics)!;
        const firstRequest = {
          itemId: "g",
          project: "demo",
          values: { plan: "ship" },
          specificsHash,
          submissionKey: "sub-retry-1",
        };

        // 1. First attempt times out; pending entry stays on disk.
        expect(yield* Effect.flip(service.answer(firstRequest))).toMatchObject({
          _tag: "DecisionInboxUnavailableError",
          reason: "command_timed_out",
        });
        expect(hookCalls).toHaveLength(1);
        expect(recordedMessages).toHaveLength(1);
        const firstReceiptId = hookCalls[0]!.receiptId;
        const firstMessageId = hookCalls[0]!.t3MessageId;
        expect(firstReceiptId).toMatch(/^[0-9a-f-]{36}$/u);
        expect(firstMessageId).toBe(`decision-inbox-receipt:${firstReceiptId}`);

        // 2. Conflicting answer or different submissionKey while pending is refused closed.
        expect(
          yield* Effect.flip(
            service.answer({
              ...firstRequest,
              values: { plan: "hold" },
              submissionKey: "sub-conflict-2",
            }),
          ),
        ).toMatchObject({
          _tag: "DecisionInboxUnavailableError",
          reason: "answer_unconfirmed",
        });
        expect(
          yield* Effect.flip(
            service.answer({
              ...firstRequest,
              submissionKey: "sub-conflict-3",
            }),
          ),
        ).toMatchObject({
          _tag: "DecisionInboxUnavailableError",
          reason: "answer_unconfirmed",
        });
        expect(hookCalls).toHaveLength(1);
        expect(recordedMessages).toHaveLength(1);

        // 3. Retry with same submissionKey reuses the exact same receiptId and t3MessageId.
        shouldTimeout = false;
        const retried = yield* service.answer(firstRequest);
        expect(retried).toMatchObject({
          ok: true,
          itemId: "g",
          receiptId: firstReceiptId,
          settlement: "recorded",
          specificsHash,
        });
        expect(hookCalls).toHaveLength(2);
        expect(hookCalls[1]!.receiptId).toBe(firstReceiptId);
        expect(hookCalls[1]!.t3MessageId).toBe(firstMessageId);
        expect(hookCalls[1]!.submissionKey).toBe("sub-retry-1");
        expect(recordedMessages).toHaveLength(1);

        // 4. Network-drop retry after success with the same submissionKey is idempotent.
        const idempotent = yield* service.answer(firstRequest);
        expect(idempotent).toEqual(retried);
        expect(hookCalls).toHaveLength(2);

        // 5. A different submissionKey after closure still gets ItemClosed.
        expect(
          yield* Effect.flip(service.answer({ ...firstRequest, submissionKey: "sub-late-9" })),
        ).toMatchObject({
          _tag: "DecisionInboxItemClosedError",
          status: "answered",
        });

        const logActions = (yield* fs.readFileString(answersFile))
          .trimEnd()
          .split("\n")
          .map((line) => (decodeJson(line) as { readonly action?: string }).action);
        expect(logActions).toEqual(["pending", "answer"]);
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "keeps pending entry when final answer log write fails and reuses receiptId on retry",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* realFs.makeTempDirectoryScoped();
        const file = path.join(dir, "inbox.json");
        const answersFile = path.join(dir, "inbox.answers.jsonl");
        yield* realFs.writeFileString(file, encodeJson({ items: [openItem] }));
        yield* TestClock.setTime(NOW_MS);

        let failNextAnswerAppend = true;
        const wrappedFs = FileSystem.FileSystem.of({
          ...realFs,
          writeFileString: (targetPath, data, options) => {
            if (
              targetPath === answersFile &&
              failNextAnswerAppend &&
              data.includes('"action":"answer"')
            ) {
              failNextAnswerAppend = false;
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "writeFileString",
                  description: "simulated disk full",
                }),
              );
            }
            return realFs.writeFileString(targetPath, data, options);
          },
        });

        const hookReceiptIds: string[] = [];
        const runner = ProcessRunner.ProcessRunner.of({
          run: (input) =>
            Effect.sync(() => {
              const parsed = decodeJson(input.stdin) as { readonly receiptId: string };
              hookReceiptIds.push(parsed.receiptId);
              return {
                stdout: encodeJson({ ok: true }),
                stderr: "",
                code: 0 as ProcessRunner.ProcessRunOutput["code"],
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        });

        const env: Record<string, string> = {
          T3CODE_DECISION_INBOX_FILE: file,
          T3CODE_DECISION_INBOX_ANSWER_COMMAND: "record-answer-hook",
        };
        const service = yield* DecisionInbox.make({ readEnv: (name) => env[name] }).pipe(
          Effect.provideService(FileSystem.FileSystem, wrappedFs),
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
        );

        const request = {
          itemId: "a",
          project: "demo",
          values: { plan: "ship" },
          submissionKey: "sub-disk-1",
        };

        expect(yield* Effect.flip(service.answer(request))).toMatchObject({
          _tag: "DecisionInboxUnavailableError",
          reason: "write_failed",
        });
        expect(hookReceiptIds).toHaveLength(1);

        // Pending entry remains on disk; retry reuses the exact same receiptId.
        const retried = yield* service.answer(request);
        expect(retried).toMatchObject({
          ok: true,
          itemId: "a",
          receiptId: hookReceiptIds[0],
          settlement: "recorded",
        });
        expect(hookReceiptIds).toEqual([hookReceiptIds[0], hookReceiptIds[0]]);
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "releases pending entry on explicit stale response so a refreshed different answer succeeds",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const file = path.join(dir, "inbox.json");
        yield* fs.writeFileString(file, encodeJson({ items: [openItem] }));
        yield* TestClock.setTime(NOW_MS);

        let returnStale = true;
        const hookReceiptIds: string[] = [];
        const runner = ProcessRunner.ProcessRunner.of({
          run: (input) =>
            Effect.sync(() => {
              const parsed = decodeJson(input.stdin) as { readonly receiptId: string };
              hookReceiptIds.push(parsed.receiptId);
              return {
                stdout: encodeJson(
                  returnStale ? { ok: false, stale: true, error: "changed" } : { ok: true },
                ),
                stderr: "",
                code: 0 as ProcessRunner.ProcessRunOutput["code"],
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        });

        const env: Record<string, string> = {
          T3CODE_DECISION_INBOX_FILE: file,
          T3CODE_DECISION_INBOX_ANSWER_COMMAND: "record-answer-hook",
        };
        const service = yield* DecisionInbox.make({ readEnv: (name) => env[name] }).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
        );

        expect(
          yield* Effect.flip(
            service.answer({
              itemId: "a",
              project: "demo",
              values: { plan: "ship" },
              submissionKey: "sub-stale-1",
            }),
          ),
        ).toMatchObject({ _tag: "DecisionInboxStaleError", itemId: "a" });

        returnStale = false;
        const refreshed = yield* service.answer({
          itemId: "a",
          project: "demo",
          values: { plan: "hold" },
          submissionKey: "sub-refreshed-2",
        });
        expect(refreshed).toMatchObject({ ok: true, itemId: "a", settlement: "recorded" });
        expect(hookReceiptIds).toHaveLength(2);
        expect(hookReceiptIds[1]).not.toBe(hookReceiptIds[0]);
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "rejects stale contentDigest when title or option labels change, and rejects incomplete multi-choice answers",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const file = path.join(dir, "inbox.json");
        const answersFile = path.join(dir, "inbox.answers.jsonl");
        const multiChoiceItem = {
          ...openItem,
          choices: [
            choice,
            {
              key: "timing",
              label: "Timing",
              suggest: "",
              options: [
                { id: "now", label: "Now", outcome: "Immediate." },
                { id: "tomorrow", label: "Tomorrow", outcome: "Wait a day." },
              ],
            },
          ],
        };
        yield* fs.writeFileString(file, encodeJson({ items: [multiChoiceItem] }));
        yield* TestClock.setTime(NOW_MS);

        const service = yield* DecisionInbox.make({
          readEnv: (name) => (name === "T3CODE_DECISION_INBOX_FILE" ? file : undefined),
        });

        const initial = (yield* service.list()).items[0]!;
        const initialDigest = initial.contentDigest!;
        expect(initialDigest).toBe(hashDecisionContent(initial));

        // Partly answered multi-choice item is rejected without writing anything.
        expect(
          yield* Effect.flip(
            service.answer({
              itemId: "a",
              project: "demo",
              values: { plan: "ship" },
              contentDigest: initialDigest,
            }),
          ),
        ).toMatchObject({
          _tag: "DecisionInboxAnswerInvalidError",
          problem: "incomplete",
        });
        expect(yield* fs.exists(answersFile)).toBe(false);

        // Changing title invalidates contentDigest.
        yield* fs.writeFileString(
          file,
          encodeJson({ items: [{ ...multiChoiceItem, title: "Cancel the release?" }] }),
        );
        expect(
          yield* Effect.flip(
            service.answer({
              itemId: "a",
              project: "demo",
              values: { plan: "ship", timing: "now" },
              contentDigest: initialDigest,
            }),
          ),
        ).toMatchObject({
          _tag: "DecisionInboxStaleError",
          itemId: "a",
        });

        // Changing an option label also invalidates contentDigest.
        const renamedOptionItem = {
          ...multiChoiceItem,
          choices: [
            {
              ...choice,
              options: [
                { id: "ship", label: "Ship immediately", outcome: "Goes out today." },
                { id: "hold", label: "Hold", outcome: "Nothing changes." },
              ],
            },
            multiChoiceItem.choices[1]!,
          ],
        };
        yield* fs.writeFileString(file, encodeJson({ items: [renamedOptionItem] }));
        expect(
          yield* Effect.flip(
            service.answer({
              itemId: "a",
              project: "demo",
              values: { plan: "ship", timing: "now" },
              contentDigest: initialDigest,
            }),
          ),
        ).toMatchObject({
          _tag: "DecisionInboxStaleError",
          itemId: "a",
        });
        expect(yield* fs.exists(answersFile)).toBe(false);

        // Answering every choice with the fresh contentDigest succeeds.
        const refreshed = (yield* service.list()).items[0]!;
        const accepted = yield* service.answer({
          itemId: "a",
          project: "demo",
          values: { plan: "ship", timing: "now" },
          contentDigest: refreshed.contentDigest!,
        });
        expect(accepted).toMatchObject({ ok: true, itemId: "a" });
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "subscribe emits the initial snapshot immediately and pushes updates on defer and answer",
    () =>
      Effect.gen(function* () {
        const { service } = yield* setupFile({ items: [openItem] });
        const queue = yield* service.subscribe().pipe(Stream.toQueue({ capacity: 16 }));

        const initial = yield* Queue.take(queue);
        expect(initial.counts).toEqual({ now: 1, today: 0, later: 0, total: 1 });
        expect(initial.items[0]?.status).toBe("open");

        yield* TestClock.adjust(1);
        const warm = yield* service
          .subscribe({ knownDigest: initial.digest! })
          .pipe(Stream.toQueue({ capacity: 16 }));
        expect(yield* Queue.take(warm)).toEqual({
          type: "unchanged",
          digest: initial.digest,
          observedAt: (yield* service.list()).observedAt,
        });

        yield* service.defer({
          itemId: "a",
          project: "demo",
          until: "2026-06-01T13:00:00.000Z",
        });
        const afterDefer = yield* Queue.take(queue);
        expect(yield* Queue.take(warm)).toEqual(afterDefer);
        expect(afterDefer.counts).toEqual({ now: 0, today: 0, later: 1, total: 1 });
        expect(afterDefer.items[0]?.status).toBe("deferred");

        yield* service.answer({
          itemId: "a",
          project: "demo",
          values: { plan: "ship" },
        });
        const afterAnswer = yield* Queue.take(queue);
        expect(afterAnswer.counts).toEqual({ now: 0, today: 0, later: 0, total: 0 });
        expect(afterAnswer.items[0]?.status).toBe("answered");
      }).pipe(Effect.provide(TestLayer)),
  );

  it.live(
    "subscribe pushes atomic temp-file rename updates to shared subscribers and deduplicates identical rewrites",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped();
        const file = path.join(dir, "items.json");
        const writeAtomic = (contents: unknown, tempName: string) =>
          Effect.gen(function* () {
            const tmp = path.join(dir, tempName);
            yield* fs.writeFileString(tmp, encodeJson(contents));
            yield* fs.rename(tmp, file);
          });

        yield* writeAtomic({ items: [openItem] }, "items.tmp.0");
        const service = yield* DecisionInbox.make({
          readEnv: (name) => (name === "T3CODE_DECISION_INBOX_FILE" ? file : undefined),
          watchDebounceMs: 25,
        });

        const firstSubscriber = yield* service.subscribe().pipe(Stream.toQueue({ capacity: 16 }));
        const secondSubscriber = yield* service.subscribe().pipe(Stream.toQueue({ capacity: 16 }));

        expect((yield* Queue.take(firstSubscriber)).counts.total).toBe(1);
        expect((yield* Queue.take(secondSubscriber)).counts.total).toBe(1);

        // Rewriting identical content via atomic rename must emit zero duplicate frames.
        yield* writeAtomic({ items: [openItem] }, "items.tmp.same");
        const duplicateFrame = yield* Queue.take(firstSubscriber).pipe(
          Effect.timeoutOption("120 millis"),
        );
        expect(Option.isNone(duplicateFrame)).toBe(true);

        // Replacing items.json atomically with a new item pushes immediately to all subscribers.
        const secondItem = { ...openItem, itemId: "b", title: "Merge the docs?" };
        yield* writeAtomic({ items: [openItem, secondItem] }, "items.tmp.2");

        const [firstUpdate, secondUpdate] = yield* Effect.all([
          Queue.take(firstSubscriber),
          Queue.take(secondSubscriber),
        ]).pipe(Effect.timeout("3 seconds"));
        expect(firstUpdate.items.map((item) => item.itemId)).toEqual(["a", "b"]);
        expect(firstUpdate.counts).toEqual({ now: 2, today: 0, later: 0, total: 2 });
        expect(secondUpdate.items.map((item) => item.itemId)).toEqual(["a", "b"]);
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "subscribe emits an empty snapshot when unconfigured and handles missing watcher directories cleanly",
    () =>
      Effect.gen(function* () {
        const unset = yield* DecisionInbox.make({ readEnv: () => undefined });
        const snapshots = yield* unset.subscribe().pipe(Stream.take(1), Stream.runCollect);
        expect([...snapshots]).toEqual([
          {
            digest: expect.any(String),
            items: [],
            counts: { now: 0, today: 0, later: 0, total: 0 },
            observedAt: null,
            source: null,
          },
        ]);

        // Missing parent directory does not crash startup; subscribe surfaces the typed read error.
        const missing = yield* DecisionInbox.make({
          readEnv: (name) =>
            name === "T3CODE_DECISION_INBOX_FILE" ? "/nonexistent/inbox.json" : undefined,
        });
        const error = yield* Effect.flip(missing.subscribe().pipe(Stream.runHead));
        expect(error).toMatchObject({
          _tag: "DecisionInboxUnavailableError",
          reason: "read_failed",
        });
      }).pipe(Effect.provide(TestLayer)),
  );
});
