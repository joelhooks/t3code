import { useLayoutEffect, useRef } from "react";
import {
  userInputDraftKey,
  type ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import type { PendingUserInput } from "@t3tools/client-runtime/work-log/thread-feed";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useStableCallback } from "../../lib/useStableCallback";
import type { QuestionSubmission } from "../../state/use-selected-thread-requests";

const SETTLE_MS = 600;
const OPTION_SUBMIT_DELAY_MS = 200;

interface QuestionSubmissionProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly pendingUserInput: PendingUserInput;
  readonly onSelectOption: (
    requestId: RuntimeRequestId,
    question: ThreadUserInputQuestion,
    value: string,
  ) => boolean;
  readonly onChangeCustomAnswer: (
    requestId: RuntimeRequestId,
    questionId: string,
    customAnswer: string,
  ) => void;
  readonly onSubmit: (submission: QuestionSubmission) => Promise<unknown>;
}

export function useQuestionSubmission(props: QuestionSubmissionProps, blocked: boolean) {
  const { requestId, questions } = props.pendingUserInput;
  const key = userInputDraftKey(props.environmentId, props.threadId, requestId);
  const card = useRef({ key, appearedAt: 0, stillSince: 0, optionTaps: 0 });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = useStableCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  });
  // Ticking can wrap the footer and move the scroll view after a valid tap.
  const restartGuard = useStableCallback(() => {
    card.current.stillSince = performance.now();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measure from card appearance, not request creation or a streaming rerender
  useLayoutEffect(() => {
    const now = performance.now();
    card.current = { key, appearedAt: now, stillSince: now, optionTaps: 0 };
    return cancel;
  }, [key, cancel]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a covered screen can stay mounted on the navigation stack
  useLayoutEffect(() => {
    if (blocked) cancel();
    else restartGuard();
  }, [blocked, cancel, restartGuard]);

  const submit = useStableCallback(
    (requestKey: string, intent: Pick<QuestionSubmission, "expectedOption" | "skip"> = {}) => {
      if (requestKey !== card.current.key) return;
      if (blocked && (intent.skip || intent.expectedOption !== undefined)) return;
      const now = performance.now();
      if (intent.skip && now - card.current.stillSince < SETTLE_MS) return;
      cancel();
      void props.onSubmit({
        optionTaps: card.current.optionTaps,
        elapsedMs: Math.round(now - card.current.appearedAt),
        ...intent,
      });
    },
  );
  return {
    cancel,
    restartGuard,
    scrollHandlers: {
      onScroll: restartGuard,
      onScrollBeginDrag() {
        cancel();
        restartGuard();
      },
      onScrollEndDrag: restartGuard,
      onMomentumScrollEnd: restartGuard,
    },
    submit: () => submit(key),
    skip: () => submit(key, { skip: true }),
    selectOption(question: ThreadUserInputQuestion, value: string) {
      if (key !== card.current.key) return;
      cancel();
      card.current.optionTaps++;
      const stillMs = performance.now() - card.current.stillSince;
      const selected = props.onSelectOption(requestId, question, value);
      if (
        !selected ||
        blocked ||
        questions.length !== 1 ||
        question.multiSelect ||
        stillMs < SETTLE_MS
      )
        return;
      timer.current = setTimeout(
        () => submit(key, { expectedOption: value }),
        OPTION_SUBMIT_DELAY_MS,
      );
    },
    changeCustomAnswer(questionId: string, value: string) {
      if (key !== card.current.key) return;
      cancel();
      props.onChangeCustomAnswer(requestId, questionId, value);
    },
  };
}
