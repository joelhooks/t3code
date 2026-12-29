import { useLayoutEffect, useRef } from "react";
import {
  userInputDraftKey,
  type ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import { useStableCallback } from "../../lib/useStableCallback";
import type { PendingUserInputCardProps } from "./PendingUserInputCard";

const SLIDE_IN_GUARD_MS = 600;
const OPTION_SUBMIT_DELAY_MS = 200;

export function useQuestionSubmission(
  props: Pick<
    PendingUserInputCardProps,
    | "environmentId"
    | "threadId"
    | "pendingUserInput"
    | "onSelectOption"
    | "onChangeCustomAnswer"
    | "onSubmit"
  >,
  blocked: boolean,
) {
  const { requestId, questions } = props.pendingUserInput;
  const key = userInputDraftKey(props.environmentId, props.threadId, requestId);
  const card = useRef({ key, appearedAt: 0, optionTaps: 0 });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = useStableCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measure from card appearance, not request creation or a streaming rerender
  useLayoutEffect(() => {
    card.current = { key, appearedAt: performance.now(), optionTaps: 0 };
    return cancel;
  }, [key, cancel]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a covered screen can stay mounted on the navigation stack
  useLayoutEffect(() => {
    if (blocked) cancel();
  }, [blocked, cancel]);

  const submit = useStableCallback((requestKey: string, expectedOption?: string) => {
    if (requestKey !== card.current.key) return;
    cancel();
    if (expectedOption !== undefined && blocked) return;
    void props.onSubmit({
      optionTaps: card.current.optionTaps,
      elapsedMs: Math.round(performance.now() - card.current.appearedAt),
      ...(expectedOption !== undefined ? { expectedOption } : {}),
    });
  });
  return {
    cancel,
    submit: () => submit(key),
    selectOption(question: ThreadUserInputQuestion, value: string) {
      if (key !== card.current.key) return;
      cancel();
      card.current.optionTaps++;
      const elapsed = performance.now() - card.current.appearedAt;
      const selected = props.onSelectOption(requestId, question, value);
      if (
        !selected ||
        blocked ||
        questions.length !== 1 ||
        question.multiSelect ||
        elapsed < SLIDE_IN_GUARD_MS
      )
        return;
      timer.current = setTimeout(() => submit(key, value), OPTION_SUBMIT_DELAY_MS);
    },
    changeCustomAnswer(questionId: string, value: string) {
      if (key !== card.current.key) return;
      cancel();
      props.onChangeCustomAnswer(requestId, questionId, value);
    },
  };
}
