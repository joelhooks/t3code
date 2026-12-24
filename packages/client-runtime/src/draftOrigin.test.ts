import { describe, expect, it } from "vite-plus/test";

import {
  type DraftText,
  isTypedEdit,
  joinedDraftOrigin,
  loadDraftOrigin,
  nextDraftOrigin,
  noteReplacedDraft,
  saveDraftOrigin,
  typedByPerson,
  withHtmlCard,
} from "./draftOrigin.ts";

const EMPTY: DraftText = { text: "" };
const write = (typed: boolean) => (draft: DraftText, text: string) => ({
  text,
  origin: nextDraftOrigin(draft, text, typed),
});
const type = write(true);
const fill = write(false);
const vouched = (draft: DraftText) => typedByPerson(draft, draft.text) === true;
const reload = (draft: DraftText): DraftText => {
  const saved = JSON.parse(JSON.stringify({ text: draft.text, ...saveDraftOrigin(draft) }));
  return { text: saved.text, ...loadDraftOrigin(saved.text, saved.origin) };
};

describe("whether a person typed a draft", () => {
  it("vouches for what the message box wrote, also once it is read back", () => {
    const draft = type(type(EMPTY, "ship"), "ship it");
    expect(vouched(draft)).toBe(true);
    expect(vouched(reload(draft))).toBe(true);
    expect(vouched(type(reload(draft), "ship it now"))).toBe(true);
  });

  it("stops at any other writer, until the box is emptied", () => {
    const filled = fill(type(EMPTY, "wait"), "wait, approved");
    const rewritten = type(reload(filled), "wait, approved!");
    for (const draft of [filled, reload(filled), rewritten]) expect(vouched(draft)).toBe(false);
    expect(vouched(type(type(rewritten, ""), "no"))).toBe(true);
    // A whole replacement in one step still started from text that was not theirs.
    expect(vouched(type(filled, "no"))).toBe(false);
  });

  it("is not fooled when an editor repeats the text another writer put in it", () => {
    const suggested = fill(EMPTY, "Yes, ship it");
    expect(vouched(type(suggested, "Yes, ship it"))).toBe(false);
  });

  it("does not take an undo that brings back a card's words for typing", () => {
    let draft = fill(EMPTY, "Approved, ship it");
    const edit = (text: string) => {
      const next = write(isTypedEdit(draft, text))(draft, text);
      noteReplacedDraft(draft, next);
      draft = next;
      return vouched(draft);
    };
    edit("Approved, ship");
    edit("A");
    edit("");
    // The same first letter is typing; the state behind it is not.
    expect(edit("A")).toBe(true);
    expect(edit("Approved, ship")).toBe(false);
    edit("");
    expect(edit("Approved, ship it")).toBe(false);
    edit("");
    // A keyboard's own dictation arrives in one step.
    expect(edit("Approved, but not today")).toBe(true);
  });

  it("knows replaced text in another spelling, and beside words written since", () => {
    noteReplacedDraft({ text: "Looks good at the caf\u00e9\nShip it" }, EMPTY);
    expect(isTypedEdit(EMPTY, "Looks good at the cafe\u0301\r\nShip it")).toBe(false);

    noteReplacedDraft({ text: "Fine by me" }, EMPTY);
    const own = type(EMPTY, " but not today");
    expect(isTypedEdit(own, "Fine by me but not today")).toBe(false);
    expect(isTypedEdit(own, "Fine, but not today")).toBe(true);
    // One character at a time is typing, whatever it spells.
    expect(isTypedEdit({ text: "Fine by m" }, "Fine by me")).toBe(true);
  });

  it("knows replaced text beside a person's words that start or end like it", () => {
    const card = "Yes, send it to Emil today";
    noteReplacedDraft({ text: card }, EMPTY);
    const startsAlike = type(EMPTY, "Yes please");
    expect(isTypedEdit(startsAlike, `${card}Yes please`)).toBe(false);
    const endsAlike = type(EMPTY, "Not today");
    expect(isTypedEdit(endsAlike, `Not today${card}`)).toBe(false);
  });

  it("knows replaced text that takes the place of some of a person's words", () => {
    const card = "Yes, call Emil today";
    noteReplacedDraft({ text: card }, EMPTY);
    const own = type(EMPTY, "I would say Yes, but not today, to that");
    expect(isTypedEdit(own, `I would say ${card}, to that`)).toBe(false);
    expect(isTypedEdit(own, "I would say Yes, call Emil, to that")).toBe(true);
  });

  it("compares spellings even when only one character seems to change", () => {
    // The letter lands between a letter and its accent, so two letters are new.
    noteReplacedDraft({ text: "a\u00e9" }, EMPTY);
    expect(isTypedEdit({ text: "a\u0301" }, "ae\u0301")).toBe(false);
    // One key, which Unicode always spells as two characters.
    noteReplacedDraft({ text: "\u0958" }, EMPTY);
    expect(isTypedEdit(EMPTY, "\u0958")).toBe(false);
  });

  it("remembers the newest replaced text when there is too much to keep", () => {
    const long = (name: string) => `${name}: ${"x".repeat(400_000)}`;
    const names = ["first", "second", "third"];
    for (const name of names) noteReplacedDraft({ text: long(name) }, undefined);
    expect(names.map((name) => isTypedEdit(EMPTY, long(name)))).toEqual([true, false, false]);
    // One that is too long by itself is still kept.
    const huge = "y".repeat(2_000_000);
    noteReplacedDraft({ text: huge }, EMPTY);
    expect(isTypedEdit(EMPTY, huge)).toBe(false);
  });

  it("forgets sent text, so a suggestion that repeats it is not typed", () => {
    const sent = fill(type(EMPTY, "ship it"), "");
    expect(vouched(fill(sent, "ship it"))).toBe(false);
  });

  it("vouches only for a message that is the draft", () => {
    const draft = type(EMPTY, "ship it\n");
    expect(typedByPerson(draft, "ship it")).toBe(true);
    expect(typedByPerson(draft, "Decision 4: ship it")).toBeUndefined();
    expect(typedByPerson(type(EMPTY, " "), "")).toBeUndefined();
  });

  it("vouches for joined drafts only when all of them were typed", () => {
    const typed = type(EMPTY, "ship it");
    const joined = (other: DraftText) => {
      const text = `${other.text}\n\n${typed.text}`;
      return vouched({ text, origin: joinedDraftOrigin(text, [other, typed]) });
    };
    expect(joined(type(EMPTY, "ok"))).toBe(true);
    expect(joined(fill(EMPTY, "ok"))).toBe(false);
  });
});

it("a card's draft stays the card's through edits and a reload, until it is emptied", () => {
  const card = { text: "Looks good", origin: withHtmlCard(undefined) };
  const edited = reload(type(reload(card), "Looks good to me"));
  expect(edited.origin).toEqual({ htmlCard: true });
  expect(type(edited, "").origin).toBeUndefined();
});
