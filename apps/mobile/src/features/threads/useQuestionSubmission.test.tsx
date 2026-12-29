import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { useQuestionSubmission } from "./useQuestionSubmission";

const question = {
  id: "color",
  header: "Color",
  question: "Which color?",
  options: [
    { label: "Blue", description: "Sky" },
    { label: "Green", description: "Grass" },
  ],
  multiSelect: false,
  required: false,
};

function mount(questions = [question]) {
  vi.useFakeTimers();
  const root = createRoot(document.createElement("div"));
  const props = {
    environmentId: EnvironmentId.make("env"),
    threadId: ThreadId.make("thread"),
    pendingUserInput: {
      requestId: RuntimeRequestId.make("first"),
      questions,
      createdAt: "2026-09-05T00:00:00.000Z",
      responseCapability: "live" as const,
      dismissible: false,
    },
    onSelectOption: vi.fn(() => true),
    onChangeCustomAnswer: vi.fn(),
    onSubmit: vi.fn(async () => {}),
  };
  let actions: ReturnType<typeof useQuestionSubmission>;
  function Card({ blocked }: { blocked: boolean }) {
    const current = useQuestionSubmission({ ...props }, blocked);
    useLayoutEffect(() => {
      actions = current;
    });
    return null;
  }
  const render = (blocked = false) => act(() => root.render(<Card blocked={blocked} />));
  render();
  return {
    props,
    render,
    get actions() {
      return actions!;
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

it("ticks immediately during slide-in and sends only the last later tap after its own delay", () => {
  using card = mount();
  vi.advanceTimersByTime(599);
  card.actions.selectOption(question, "Blue");
  expect(card.props.onSelectOption).toHaveBeenCalledWith("first", question, "Blue");
  vi.advanceTimersByTime(201);
  expect(card.props.onSubmit).not.toHaveBeenCalled();
  card.actions.selectOption(question, "Green");
  vi.advanceTimersByTime(150);
  card.actions.selectOption(question, "Blue");
  const latest = vi.fn(async () => {});
  card.props.onSubmit = latest;
  card.render();
  vi.advanceTimersByTime(199);
  expect(latest).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(latest).toHaveBeenCalledExactlyOnceWith({
    expectedOption: "Blue",
    optionTaps: 3,
    elapsedMs: 1150,
  });
});

it("cancels on untick, typing, a new blocker or explicit submission", () => {
  using card = mount();
  vi.advanceTimersByTime(600);
  card.actions.selectOption(question, "Blue");
  card.props.onSelectOption.mockReturnValueOnce(false);
  card.actions.selectOption(question, "Blue");
  vi.advanceTimersByTime(200);
  card.actions.selectOption(question, "Green");
  card.actions.changeCustomAnswer(question.id, "Other");
  vi.advanceTimersByTime(200);
  card.actions.selectOption(question, "Blue");
  card.render(true);
  card.render(false);
  vi.advanceTimersByTime(200);
  expect(card.props.onSubmit).not.toHaveBeenCalled();
  card.actions.selectOption(question, "Green");
  card.actions.submit();
  vi.advanceTimersByTime(200);
  expect(card.props.onSubmit).toHaveBeenCalledExactlyOnceWith({ optionTaps: 5, elapsedMs: 1200 });
});

it("cancels across requests, retained thread changes and unmount, restarting each guard", () => {
  const card = mount();
  vi.advanceTimersByTime(600);
  card.actions.selectOption(question, "Blue");
  card.props.pendingUserInput = {
    ...card.props.pendingUserInput,
    requestId: RuntimeRequestId.make("next"),
  };
  card.render();
  card.actions.selectOption(question, "Green");
  vi.advanceTimersByTime(600);
  card.actions.selectOption(question, "Blue");
  card.props.threadId = ThreadId.make("another");
  card.render();
  vi.advanceTimersByTime(600);
  card.actions.selectOption(question, "Green");
  card[Symbol.dispose]();
  vi.advanceTimersByTime(200);
  expect(card.props.onSubmit).not.toHaveBeenCalled();
});

it.each([
  { questions: [question, { ...question, id: "second" }] },
  { questions: [{ ...question, multiSelect: true }] },
])("requires an explicit submission for multiple questions or selections", ({ questions }) => {
  using card = mount(questions);
  vi.advanceTimersByTime(600);
  card.actions.selectOption(questions[0]!, "Green");
  vi.advanceTimersByTime(200);
  expect(card.props.onSubmit).not.toHaveBeenCalled();
  card.actions.submit();
  expect(card.props.onSubmit).toHaveBeenCalledExactlyOnceWith({ optionTaps: 1, elapsedMs: 800 });
});
