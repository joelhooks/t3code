import {
  isMovedThreadId,
  type OrchestrationV2AnsweredHtmlCard,
  type OrchestrationV2HtmlCardAction,
} from "@t3tools/contracts/orchestrationV2";
import type { HtmlRenderReference } from "@t3tools/shared/htmlRender";

export type HtmlCardSelection = Pick<OrchestrationV2HtmlCardAction, "attachmentId" | "actionIndex">;

export function htmlCardBar(input: {
  readonly render: HtmlRenderReference;
  readonly threadId: string;
  readonly sourceThreadId: string;
  readonly visibility: string;
  readonly supported: boolean;
  readonly answers: readonly OrchestrationV2AnsweredHtmlCard[] | undefined;
  readonly pending?: OrchestrationV2HtmlCardAction | undefined;
}) {
  const { attachmentId, cardRef, actions } = input.render;
  if (
    !actions ||
    !cardRef ||
    input.visibility !== "local" ||
    input.sourceThreadId !== input.threadId ||
    isMovedThreadId(input.threadId)
  )
    return null;
  const answer = input.answers?.find((a) => a.attachmentId === attachmentId);
  const pending = input.pending?.attachmentId === attachmentId ? input.pending : undefined;
  if (!input.supported && !answer && !pending) return null;
  return {
    refText: `ref: ${cardRef}`,
    answered: answer?.label,
    pending: pending?.label,
    actions:
      answer || pending
        ? []
        : actions.map((label, i) => ({ attachmentId, cardRef, label, actionIndex: i + 1 })),
  };
}

const STILL_MS = 500;
// oxlint-disable-next-line effecttsgo/global-timers -- A synchronous external store shared by DOM and native event handlers owns this one-shot timer.
const schedule = (callback: () => void, delay: number) => setTimeout(callback, delay);
export function createHtmlCardMovement() {
  let lastMovementAt = 0;
  let revision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  const settle = () => {
    const remaining = STILL_MS - (performance.now() - lastMovementAt);
    if (remaining > 0) {
      timer = schedule(settle, remaining);
      return;
    }
    timer = undefined;
    notify();
  };
  const moved = () => {
    if (!listeners.size) return;
    lastMovementAt = performance.now();
    revision++;
    if (timer !== undefined) return;
    timer = schedule(settle, STILL_MS);
    notify();
  };
  return {
    moved,
    blocked: () => timer !== undefined,
    subscribe(listener: () => void) {
      listeners.add(listener);
      moved();
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          clearTimeout(timer);
          timer = undefined;
        }
      };
    },
    begin(key: string) {
      if (timer !== undefined || performance.now() - lastMovementAt < STILL_MS) return;
      const start = revision;
      return (target: string) => key === target && revision === start && timer === undefined;
    },
  };
}
export type HtmlCardMovement = ReturnType<typeof createHtmlCardMovement>;

export function beginHtmlCardPress(
  movement: HtmlCardMovement,
  key: string,
  measure: (done: (visible: boolean) => void) => void,
) {
  const accept = movement.begin(key);
  if (!accept) return;
  const visible = new Promise<boolean>((resolve) => measure(resolve));
  return async (target: string) => (await visible) && accept(target);
}
