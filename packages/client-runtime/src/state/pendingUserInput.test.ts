import { describe, expect, it } from "vite-plus/test";

import {
  buildPendingUserInputAnswers,
  isPendingUserInputOptionSelected,
  pendingUserInputSubmitAction,
  resolvePendingUserInputAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "./pendingUserInput.ts";

const singleSelectQuestion = {
  id: "scope",
  header: "Scope",
  question: "What should the plan target first?",
  options: [
    { label: "Orchestration-first", description: "Focus on orchestration first" },
    { label: "Node.js", description: "Reuse TypeScript" },
  ],
  multiSelect: false,
} as const;

const nativeChoiceQuestion = {
  id: "result",
  header: "Result",
  question: "Which result should be used?",
  options: [
    { value: " first\t", label: "Result", description: "First result" },
    { value: "second", label: "Result", description: "Second result" },
  ],
  allowCustomAnswer: false,
  multiSelect: false,
} as const;

describe("resolvePendingUserInputAnswer", () => {
  it("prefers a custom answer over selected options", () => {
    expect(
      resolvePendingUserInputAnswer(singleSelectQuestion, {
        selectedOptionValues: ["Orchestration-first"],
        customAnswer: "Keep the existing envelope for one release",
      }),
    ).toBe("Keep the existing envelope for one release");
  });

  it("lets an optional text question stay blank", () => {
    const textQuestion = { id: "notes", options: [] };
    expect(resolvePendingUserInputAnswer({ ...textQuestion, required: false }, undefined)).toBe("");
    expect(
      resolvePendingUserInputAnswer({ ...textQuestion, required: false }, { customAnswer: " " }),
    ).toBe("");
    expect(resolvePendingUserInputAnswer(textQuestion, { customAnswer: " " })).toBeNull();
    expect(
      resolvePendingUserInputAnswer({ ...textQuestion, required: true }, { customAnswer: "" }),
    ).toBeNull();
  });
});

describe("togglePendingUserInputOptionSelection", () => {
  it("selects and removes options with the same label independently", () => {
    const question = { ...nativeChoiceQuestion, multiSelect: true };
    const firstSelected = togglePendingUserInputOptionSelection(question, undefined, " first\t");
    const bothSelected = togglePendingUserInputOptionSelection(question, firstSelected, "second");

    expect(buildPendingUserInputAnswers([question], { result: bothSelected })).toEqual({
      result: [" first\t", "second"],
    });

    const secondSelected = togglePendingUserInputOptionSelection(
      question,
      bothSelected,
      " first\t",
    );
    expect(buildPendingUserInputAnswers([question], { result: secondSelected })).toEqual({
      result: ["second"],
    });
  });

  it("submits raw option values and leaves the draft alone for an unknown option", () => {
    const first = togglePendingUserInputOptionSelection(
      nativeChoiceQuestion,
      undefined,
      " first\t",
    );
    expect(isPendingUserInputOptionSelected(nativeChoiceQuestion, first, " first\t")).toBe(true);
    expect(isPendingUserInputOptionSelected(nativeChoiceQuestion, first, "second")).toBe(false);
    expect(buildPendingUserInputAnswers([nativeChoiceQuestion], { result: first })).toEqual({
      result: " first\t",
    });
    expect(togglePendingUserInputOptionSelection(nativeChoiceQuestion, first, "Result")).toBe(
      first,
    );
  });
});

describe("setPendingUserInputCustomAnswer", () => {
  it("rejects arbitrary text when the provider only accepts offered options", () => {
    expect(setPendingUserInputCustomAnswer(nativeChoiceQuestion, undefined, "Other")).toEqual({});
    expect(
      buildPendingUserInputAnswers([nativeChoiceQuestion], { result: { customAnswer: "Other" } }),
    ).toBeNull();
    expect(
      buildPendingUserInputAnswers([nativeChoiceQuestion], {
        result: { selectedOptionValues: ["second"], customAnswer: "stale draft" },
      }),
    ).toEqual({ result: "second" });
  });
});

const compatQuestion = {
  id: "compat",
  header: "Compat",
  question: "How strict should compatibility be?",
  options: [{ label: "Keep current envelope", description: "Preserve current wire format" }],
  multiSelect: false,
} as const;

describe("buildPendingUserInputAnswers", () => {
  it("skips only when every optional choice is unanswered", () => {
    const questions = [
      { ...singleSelectQuestion, required: false },
      { ...compatQuestion, required: false },
    ];
    const empty = buildPendingUserInputAnswers(questions, {});
    expect(empty).toEqual({});
    const skip = {
      isSkip: true,
      disabled: false,
      tone: "secondary",
      label: "Skip",
    };
    expect(pendingUserInputSubmitAction(empty)).toEqual(skip);
    expect(pendingUserInputSubmitAction(empty, { dismissible: false })).toEqual(skip);

    for (const scope of [
      { selectedOptionValues: ["Node.js"] },
      { customAnswer: "Another option" },
      { attachmentCount: 1 },
    ]) {
      const answers = buildPendingUserInputAnswers(questions, { scope });
      expect(answers).toEqual({ scope: expect.any(String) });
      expect(pendingUserInputSubmitAction(answers)).toMatchObject({
        isSkip: false,
        label: "Submit answer",
        disabled: false,
      });
    }
  });

  it("requires an answer or dismissal for optional choices recovered after a server restart", () => {
    const request = {
      responseCapability: "message",
      dismissible: true,
      questions: [
        { ...singleSelectQuestion, required: false },
        { ...compatQuestion, required: false },
      ],
    } as const;
    const scope = { selectedOptionValues: ["Node.js"] };
    const compat = { selectedOptionValues: ["Keep current envelope"] };
    const action = (drafts: { scope?: typeof scope; compat?: typeof compat }) =>
      pendingUserInputSubmitAction(
        buildPendingUserInputAnswers(request.questions, drafts),
        request,
      );

    expect(action({})).toEqual({
      isSkip: false,
      disabled: true,
      tone: "secondary",
      label: "Submit answer",
    });
    expect(action({ scope })).toEqual({
      isSkip: false,
      disabled: false,
      tone: "primary",
      label: "Submit answer",
    });
    expect(action({ scope, compat })).toEqual({
      isSkip: false,
      disabled: false,
      tone: "primary",
      label: "Submit answers",
    });
  });

  it("blocks a missing required answer and an optional answer with a pending upload", () => {
    for (const answers of [
      buildPendingUserInputAnswers([{ ...singleSelectQuestion, required: true }], {}),
      buildPendingUserInputAnswers([{ ...singleSelectQuestion, required: false }], {
        scope: { attachmentCount: 1, attachmentsBlocked: true },
      }),
    ]) {
      expect(answers).toBeNull();
      expect(pendingUserInputSubmitAction(answers)).toMatchObject({
        isSkip: false,
        disabled: true,
      });
    }
  });

  it("returns a canonical answer map for complete prompts", () => {
    expect(
      buildPendingUserInputAnswers([singleSelectQuestion, compatQuestion], {
        scope: { selectedOptionValues: ["Orchestration-first"] },
        compat: { customAnswer: "Keep the current envelope for one release window" },
      }),
    ).toEqual({
      scope: "Orchestration-first",
      compat: "Keep the current envelope for one release window",
    });
  });

  it("answers a multi-select question with no options checked as an empty list", () => {
    const extrasQuestion = {
      id: "extras",
      header: "Extras",
      question: "Which extras do you want?",
      options: [{ label: "Lint" }, { label: "Tests" }, { label: "CI" }],
      multiSelect: true,
    } as const;
    const uncheckedAgain = togglePendingUserInputOptionSelection(
      extrasQuestion,
      togglePendingUserInputOptionSelection(extrasQuestion, undefined, "Lint"),
      "Lint",
    );
    const scope = { selectedOptionValues: ["Node.js"] };

    const explicitNone = buildPendingUserInputAnswers(
      [
        { ...singleSelectQuestion, required: false },
        { ...extrasQuestion, required: false },
      ],
      { extras: uncheckedAgain },
    );
    expect(explicitNone).toEqual({ extras: [] });
    expect(pendingUserInputSubmitAction(explicitNone)).toMatchObject({
      isSkip: false,
      disabled: false,
    });

    expect(buildPendingUserInputAnswers([singleSelectQuestion, extrasQuestion], { scope })).toEqual(
      { scope: "Node.js", extras: [] },
    );
    expect(
      buildPendingUserInputAnswers([singleSelectQuestion, extrasQuestion], {
        scope,
        extras: uncheckedAgain,
      }),
    ).toEqual({ scope: "Node.js", extras: [] });
    expect(
      buildPendingUserInputAnswers([singleSelectQuestion, extrasQuestion], { extras: {} }),
    ).toBeNull();
    expect(
      buildPendingUserInputAnswers([singleSelectQuestion, { ...extrasQuestion, required: true }], {
        scope,
      }),
    ).toBeNull();
  });
});
