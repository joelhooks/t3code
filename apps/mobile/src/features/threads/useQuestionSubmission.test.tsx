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
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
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
  vi.unstubAllGlobals();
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

it("sends a double tap on the same option just once, 200 ms after the last tap", () => {
  using card = mount();
  vi.advanceTimersByTime(600);
  card.actions.selectOption(question, "Blue");
  vi.advanceTimersByTime(100);
  card.actions.selectOption(question, "Blue");
  vi.advanceTimersByTime(199);
  expect(card.props.onSubmit).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(card.props.onSubmit).toHaveBeenCalledExactlyOnceWith({
    expectedOption: "Blue",
    optionTaps: 2,
    elapsedMs: 900,
  });
});

it("only ticks as the card replaces the composer and sends a fresh tap on that tick once settled", () => {
  using card = mount();
  card.actions.selectOption(question, "Blue");
  expect(card.props.onSelectOption).toHaveBeenCalledExactlyOnceWith("first", question, "Blue");
  vi.advanceTimersByTime(600);
  expect(card.props.onSubmit).not.toHaveBeenCalled();
  card.actions.selectOption(question, "Blue");
  vi.advanceTimersByTime(200);
  expect(card.props.onSubmit).toHaveBeenCalledExactlyOnceWith({
    expectedOption: "Blue",
    optionTaps: 2,
    elapsedMs: 800,
  });
});

it("ignores Skip until the card has been still for 600 ms", () => {
  using card = mount();
  vi.advanceTimersByTime(599);
  card.actions.skip();
  expect(card.props.onSubmit).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  card.actions.skip();
  expect(card.props.onSubmit).toHaveBeenCalledExactlyOnceWith({
    skip: true,
    optionTaps: 0,
    elapsedMs: 600,
  });
});

it.each(["option", "custom"])("accepts an explicit %s answer during the guard", (kind) => {
  using card = mount();
  if (kind === "option") card.actions.selectOption(question, "Blue");
  else card.actions.changeCustomAnswer(question.id, "Other");
  vi.advanceTimersByTime(100);
  card.actions.submit();
  expect(card.props.onSubmit).toHaveBeenCalledExactlyOnceWith({
    optionTaps: kind === "option" ? 1 : 0,
    elapsedMs: 100,
  });
});

it("guards the next card against a second tap in the same spot", () => {
  using card = mount();
  vi.advanceTimersByTime(600);
  card.actions.selectOption(question, "Blue");
  vi.advanceTimersByTime(200);
  expect(card.props.onSubmit).toHaveBeenCalledOnce();
  card.props.pendingUserInput = {
    ...card.props.pendingUserInput,
    requestId: RuntimeRequestId.make("next"),
  };
  card.render();
  vi.advanceTimersByTime(80);
  card.actions.selectOption(question, "Blue");
  expect(card.props.onSelectOption).toHaveBeenLastCalledWith("next", question, "Blue");
  vi.advanceTimersByTime(600);
  expect(card.props.onSubmit).toHaveBeenCalledOnce();
});

it("keeps the original send when the footer changes height and scrolls 50 ms after a tap", () => {
  using card = mount();
  vi.advanceTimersByTime(600);
  card.actions.selectOption(question, "Blue");
  vi.advanceTimersByTime(50);
  card.actions.restartGuard();
  vi.advanceTimersByTime(149);
  expect(card.props.onSubmit).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(card.props.onSubmit).toHaveBeenCalledExactlyOnceWith({
    expectedOption: "Blue",
    optionTaps: 1,
    elapsedMs: 800,
  });
  vi.advanceTimersByTime(449);
  card.actions.skip();
  card.actions.selectOption(question, "Green");
  vi.advanceTimersByTime(200);
  expect(card.props.onSubmit).toHaveBeenCalledOnce();
});

it.each(["onScroll", "onScrollEndDrag", "onMomentumScrollEnd", "unblock"] as const)(
  "cancels a pending answer on drag or block and guards taps for 600 ms after %s",
  (event) => {
    using card = mount();
    vi.advanceTimersByTime(600);
    card.actions.selectOption(question, "Blue");
    vi.advanceTimersByTime(100);
    if (event === "unblock") card.render(true);
    else card.actions.scrollHandlers.onScrollBeginDrag();
    vi.advanceTimersByTime(500);
    if (event === "unblock") card.render(false);
    else card.actions.scrollHandlers[event]();
    vi.advanceTimersByTime(599);
    card.actions.skip();
    card.actions.selectOption(question, "Green");
    expect(card.props.onSelectOption).toHaveBeenLastCalledWith("first", question, "Green");
    vi.advanceTimersByTime(201);
    expect(card.props.onSubmit).not.toHaveBeenCalled();
    card.actions.selectOption(question, "Blue");
    vi.advanceTimersByTime(200);
    expect(card.props.onSubmit).toHaveBeenCalledExactlyOnceWith({
      expectedOption: "Blue",
      optionTaps: 3,
      elapsedMs: 2200,
    });
  },
);

it.each(["option", "custom"])(
  "allows explicit %s submission while focus blocks Skip and automatic answers",
  (kind) => {
    using card = mount();
    card.render(true);
    vi.advanceTimersByTime(600);
    card.actions.skip();
    card.actions.selectOption(question, "Blue");
    vi.advanceTimersByTime(200);
    expect(card.props.onSubmit).not.toHaveBeenCalled();
    if (kind === "custom") card.actions.changeCustomAnswer(question.id, "Other");
    card.actions.submit();
    expect(card.props.onSubmit).toHaveBeenCalledExactlyOnceWith({ optionTaps: 1, elapsedMs: 800 });
  },
);

it("cancels on typing or explicit submission", () => {
  using card = mount();
  vi.advanceTimersByTime(600);
  card.actions.selectOption(question, "Green");
  card.actions.changeCustomAnswer(question.id, "Other");
  vi.advanceTimersByTime(200);
  expect(card.props.onSubmit).not.toHaveBeenCalled();
  card.actions.selectOption(question, "Green");
  card.actions.submit();
  vi.advanceTimersByTime(200);
  expect(card.props.onSubmit).toHaveBeenCalledExactlyOnceWith({ optionTaps: 2, elapsedMs: 800 });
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
