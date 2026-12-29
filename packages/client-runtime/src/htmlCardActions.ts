import {
  isMovedThreadId,
  type HtmlCardSelection,
  type OrchestrationV2OfferedHtmlCard,
  type OrchestrationV2AnsweredHtmlCard,
  type OrchestrationV2HtmlCardAction,
} from "@t3tools/contracts/orchestrationV2";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { recordHtmlCardAction } from "./cartridges/usageTelemetry.ts";
import type { HtmlRenderReference } from "@t3tools/shared/htmlRender";

export type { HtmlCardSelection };
export type HtmlCardButton = OrchestrationV2HtmlCardAction & HtmlCardSelection;

export function recordNativeHtmlCardTap(
  thread: ScopedThreadRef,
  action: OrchestrationV2HtmlCardAction,
) {
  recordHtmlCardAction(thread, "send", {
    cardId: action.cardRef,
    actionId: String(action.actionIndex),
    actionKind: "tap",
  });
}

export function htmlCardBar(input: {
  readonly render: HtmlRenderReference;
  readonly turnItemId: HtmlCardSelection["turnItemId"] | undefined;
  readonly offers: readonly OrchestrationV2OfferedHtmlCard[] | undefined;
  readonly threadId: string;
  readonly sourceThreadId: string;
  readonly visibility: string;
  readonly supported: boolean;
  readonly answers: readonly OrchestrationV2AnsweredHtmlCard[] | undefined;
  readonly pending?: OrchestrationV2HtmlCardAction | undefined;
}) {
  const { attachmentId } = input.render;
  const { turnItemId } = input;
  const offer = input.offers?.find((row) => row.attachmentId === attachmentId);
  if (
    !turnItemId ||
    !offer ||
    input.visibility !== "local" ||
    input.sourceThreadId !== input.threadId ||
    isMovedThreadId(input.threadId)
  )
    return null;
  const { cardRef, actions } = offer;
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
        : actions.map((label, i) => ({
            attachmentId,
            cardRef,
            label,
            turnItemId,
            expectedLabel: label,
            actionIndex: i + 1,
          })),
  };
}

export function lastOfferedHtmlCardIndex<Row>(
  rows: readonly Row[],
  offers: readonly { readonly attachmentId: string }[] | undefined,
  attachmentId: (row: Row) => string | undefined,
) {
  if (!offers?.length) return -1;
  return rows.findLastIndex((row) => {
    const id = attachmentId(row);
    return id !== undefined && offers.some((offer) => offer.attachmentId === id);
  });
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
    rowChanged(index: number, lastOfferedIndex: number, pinned: boolean) {
      if (pinned || (index >= 0 && index <= lastOfferedIndex)) moved();
    },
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

export function createHtmlCardHeightObserver() {
  let previous: number | undefined;
  return (height: number, movement: HtmlCardMovement | undefined) => {
    if (height !== previous) movement?.moved();
    previous = height;
  };
}

type Rect = { x: number; y: number; width: number; height: number };
type Measure = (done: (rect: Rect | undefined) => void) => void;

export function visibleCardRect(rect: Rect | undefined, window: { width: number; height: number }) {
  if (!rect) return;
  const { x, y, width, height } = rect;
  return Number.isFinite(x + y + width + height) &&
    width > 0 &&
    height > 0 &&
    x + width > 0 &&
    y + height > 0 &&
    x < window.width &&
    y < window.height
    ? rect
    : undefined;
}

export function beginHtmlCardPress(movement: HtmlCardMovement, key: string, measure: Measure) {
  const accept = movement.begin(key);
  if (!accept) return null;
  const start = new Promise<Rect | undefined>(measure);
  return async (target: string) => {
    const end = new Promise<Rect | undefined>(measure);
    const [a, b] = await Promise.all([start, end]);
    return !!a && !!b && accept(target) && Math.abs(b.x - a.x) <= 1 && Math.abs(b.y - a.y) <= 1;
  };
}

export function acceptHtmlCardPress(
  movement: HtmlCardMovement,
  key: string,
  press: ReturnType<typeof beginHtmlCardPress> | undefined,
) {
  // Assistive activation has no touch start. A rejected start must stay rejected.
  return press === undefined ? !!movement.begin(key) : (press?.(key) ?? false);
}
