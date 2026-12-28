import type { DecisionInboxChoice, DecisionInboxItem } from "@t3tools/contracts/decisionInbox";
import * as Hex from "effect/encoding/Hex";
import { describe, expect, it } from "vite-plus/test";

import {
  formatDecisionAnswerText,
  hashDecisionChoices,
  hashDecisionContent,
} from "./decisionInbox.ts";

const sha256Hex = async (text: string) =>
  Hex.encode(
    new Uint8Array(
      await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
    ),
  );

const sampleChoices: ReadonlyArray<DecisionInboxChoice> = [
  {
    key: "plan",
    label: "Plan",
    suggest: "ship",
    options: [
      { id: "ship", label: "Ship it", outcome: "Goes out today." },
      { id: "hold", label: "Hold", outcome: "Nothing changes." },
    ],
  },
];

describe("formatDecisionAnswerText", () => {
  const item: DecisionInboxItem = {
    itemId: "dec-123",
    project: "demo",
    kind: "decision",
    title: "Ship the release?",
    why: "",
    body: "",
    choices: sampleChoices,
    refs: [],
    createdAt: "2026-06-01T10:00:00.000Z",
    urgency: "now",
    status: "open",
  };
  const heading = "### Q1. Ship the release?";

  it("references only offered choices in presentation order", () => {
    const timing = {
      key: "timing",
      label: "When",
      suggest: "",
      options: [{ id: "now", label: "Now", outcome: "" }],
    };
    expect(formatDecisionAnswerText(item, { values: { plan: "ship" } })).toBe(
      `${heading}\nAnswer: Ship it (your recommendation)\n[ref: dec-123 plan=ship]`,
    );
    expect(
      formatDecisionAnswerText(
        { ...item, choices: [...item.choices, timing] },
        {
          values: { timing: "now", plan: "ship", extra: "ignored" },
          note: " After review ",
        },
      ),
    ).toBe(
      `${heading}\nAnswer: Plan: Ship it (your recommendation)\nAnswer: When: Now\nNote: After review\n[ref: dec-123 plan=ship timing=now]`,
    );
  });

  it("keeps skipped answers, free text and row labels outside the reference", () => {
    expect(formatDecisionAnswerText(item, { values: { plan: "invalid" } })).toBe(
      `${heading}\nSkipped\n[ref: dec-123]`,
    );
    expect(formatDecisionAnswerText(item, { values: {}, note: "Ask first" })).toBe(
      `${heading}\nOther: Ask first\n[ref: dec-123]`,
    );
    const rows = {
      key: "targets",
      label: "Targets",
      items: [{ v: "web", label: "Web", on: false }],
    };
    expect(
      formatDecisionAnswerText(
        { ...item, choices: [], rows },
        { values: {}, rows: { targets: ["web"] } },
      ),
    ).toBe(`${heading}\nAnswer: Targets: Web\n[ref: dec-123]`);
  });
});

describe("hashDecisionChoices", () => {
  it("hashes the canonical choice shape matching key, option id, and option label", async () => {
    const canonical = JSON.stringify([
      {
        key: "plan",
        options: [
          { id: "ship", label: "Ship it" },
          { id: "hold", label: "Hold" },
        ],
      },
    ]);
    expect(hashDecisionChoices(sampleChoices)).toBe(await sha256Hex(canonical));
    expect(hashDecisionChoices([])).toBe(
      "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
    );
  });

  it("ignores non-canonical metadata and changes when labels, ids, or keys change", () => {
    const baseline = hashDecisionChoices(sampleChoices);
    const rewordedMeta: ReadonlyArray<DecisionInboxChoice> = [
      {
        key: "plan",
        label: "Different heading",
        suggest: "hold",
        options: [
          { id: "ship", label: "Ship it", outcome: "Updated outcome copy." },
          { id: "hold", label: "Hold", outcome: "" },
        ],
      },
    ];
    expect(hashDecisionChoices(rewordedMeta)).toBe(baseline);

    const renamedOption: ReadonlyArray<DecisionInboxChoice> = [
      {
        ...sampleChoices[0]!,
        options: [
          { id: "ship", label: "Ship tonight", outcome: "Goes out today." },
          { id: "hold", label: "Hold", outcome: "Nothing changes." },
        ],
      },
    ];
    expect(hashDecisionChoices(renamedOption)).not.toBe(baseline);

    const renamedId: ReadonlyArray<DecisionInboxChoice> = [
      {
        ...sampleChoices[0]!,
        options: [
          { id: "launch", label: "Ship it", outcome: "Goes out today." },
          { id: "hold", label: "Hold", outcome: "Nothing changes." },
        ],
      },
    ];
    expect(hashDecisionChoices(renamedId)).not.toBe(baseline);
  });
});

describe("hashDecisionContent", () => {
  const sampleItem: Pick<DecisionInboxItem, "title" | "choices" | "rows" | "guard"> = {
    title: "Ship the release?",
    choices: sampleChoices,
    rows: {
      key: "targets",
      label: "Targets",
      items: [{ v: "web", label: "Web", on: true }],
    },
    guard: { class: "money", specifics: "Pay Cafe\u0301 Ltd $40" },
  };

  it("changes when title, choice labels, outcomes, rows, or guard specifics change and normalizes specifics NFC", () => {
    const baseline = hashDecisionContent(sampleItem);
    expect(baseline).toMatch(/^[0-9a-f]{64}$/u);
    expect(
      hashDecisionContent({
        ...sampleItem,
        guard: { class: "money", specifics: "Pay Caf\u00e9 Ltd $40" },
      }),
    ).toBe(baseline);
    expect(hashDecisionContent({ ...sampleItem, title: "Delay the release?" })).not.toBe(baseline);
    expect(
      hashDecisionContent({
        ...sampleItem,
        choices: [{ ...sampleChoices[0]!, label: "Revised Plan" }],
      }),
    ).not.toBe(baseline);
    expect(
      hashDecisionContent({
        ...sampleItem,
        choices: [
          {
            ...sampleChoices[0]!,
            options: [
              { id: "ship", label: "Ship it", outcome: "Goes out tomorrow." },
              { id: "hold", label: "Hold", outcome: "Nothing changes." },
            ],
          },
        ],
      }),
    ).not.toBe(baseline);
    expect(
      hashDecisionContent({
        ...sampleItem,
        rows: {
          key: "targets",
          label: "Targets",
          items: [{ v: "web", label: "Web App", on: true }],
        },
      }),
    ).not.toBe(baseline);
    expect(
      hashDecisionContent({
        ...sampleItem,
        guard: { class: "money", specifics: "Pay Cafe\u0301 Ltd $90" },
      }),
    ).not.toBe(baseline);
  });
});
