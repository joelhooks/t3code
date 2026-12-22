import type { DecisionInboxChoice } from "@t3tools/contracts";
import * as Hex from "effect/encoding/Hex";
import { describe, expect, it } from "vite-plus/test";

import { hashDecisionChoices } from "./decisionInbox.ts";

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
