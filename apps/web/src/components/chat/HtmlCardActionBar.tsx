import { observeResize } from "~/lib/observeResize";
import { createHtmlCardMovement, htmlCardBar } from "@t3tools/client-runtime/html-card-actions";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { use, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { HtmlRenderThread } from "./HtmlRenderThread";
import type { TimelineRow } from "./timelineRowContext";

export function HtmlCardActionBar({
  row,
  thread,
}: {
  row: Extract<TimelineRow, { kind: "html-render" }>;
  thread: ScopedThreadRef;
}) {
  const context = use(HtmlRenderThread);
  const native = context?.nativeActions;
  const bar = htmlCardBar({
    ...row,
    turnItemId: row.turnItemId,
    offers: native?.offers,
    threadId: thread.threadId,
    render: row.htmlRender,
    answers: native?.answers,
    supported: native?.supported === true && context?.available(thread) === true,
  });
  if (!bar || !native) return null;
  return (
    <div
      dir="ltr"
      className="mt-2 grid min-w-0 gap-1.5 [overflow-wrap:anywhere] [unicode-bidi:isolate]"
    >
      {bar.answered ? <Answered label={bar.answered} /> : <Buttons bar={bar} send={native.send} />}
      <span className="font-mono text-xs text-muted-foreground">{bar.refText}</span>
    </div>
  );
}

function Answered({ label }: { label: string }) {
  const gt = useGT();
  return <span className="text-sm text-muted-foreground">{gt`Answered: ${{ label }}`}</span>;
}

function Buttons({
  bar,
  send,
}: {
  bar: NonNullable<ReturnType<typeof htmlCardBar>>;
  send: (action: (typeof bar.actions)[number]) => Promise<void>;
}) {
  const gt = useGT();
  const [movement] = useState(createHtmlCardMovement);
  const blocked = useSyncExternalStore(movement.subscribe, movement.blocked);
  const [sending, setSending] = useState(false);
  const element = useRef<HTMLDivElement>(null);
  const press = useRef<((target: HTMLButtonElement) => boolean) | null | undefined>(undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Observe the mounted bar and its scrolling ancestors.
  useLayoutEffect(() => {
    const root = element.current!;

    const ancestors: HTMLElement[] = [];
    for (let node: HTMLElement | null = root; node; node = node.parentElement) {
      ancestors.push(node);

      node.addEventListener("scroll", movement.moved, { passive: true });
    }
    let previous = root.getBoundingClientRect();
    const disconnect = observeResize(ancestors, () => {
      const next = root.getBoundingClientRect();
      if (
        previous.x !== next.x ||
        previous.y !== next.y ||
        previous.width !== next.width ||
        previous.height !== next.height
      )
        movement.moved();
      previous = next;
    });
    window.addEventListener("resize", movement.moved);
    window.addEventListener("scroll", movement.moved);
    return () => {
      disconnect();
      for (const node of ancestors) node.removeEventListener("scroll", movement.moved);
      window.removeEventListener("resize", movement.moved);
      window.removeEventListener("scroll", movement.moved);
    };
  }, [movement]);
  return (
    <div ref={element} className="grid min-w-0 grid-cols-1 gap-2">
      {bar.actions.map((action) => (
        <Button
          key={action.label}
          variant="outline"
          size="multiline"
          disabled={blocked || sending}
          onPointerDown={(event) => {
            press.current = null;
            if (!event.isTrusted || !event.isPrimary || event.button !== 0) return;
            const button = event.currentTarget;
            const start = button.getBoundingClientRect();
            const accept = movement.begin(action.label);
            if (accept)
              press.current = (target) => {
                const end = target.getBoundingClientRect();
                return (
                  target === button &&
                  accept(action.label) &&
                  start.x === end.x &&
                  start.y === end.y &&
                  start.width === end.width &&
                  start.height === end.height
                );
              };
          }}
          onPointerCancel={() => {
            press.current = undefined;
          }}
          onClick={(event) => {
            const accept = press.current;
            press.current = undefined;
            if (!event.isTrusted || sending || movement.blocked()) return;
            if (
              accept !== undefined
                ? !accept?.(event.currentTarget)
                : event.detail !== 0 || !movement.begin(action.label)
            )
              return;
            setSending(true);
            void send(action).catch((error: unknown) => {
              setSending(false);
              toastManager.add({
                type: "error",
                title:
                  error instanceof Error ? error.message : gt`Could not send the app's message.`,
              });
            });
          }}
        >
          <span
            dir="ltr"
            className="min-w-0 whitespace-normal [overflow-wrap:anywhere] [unicode-bidi:isolate]"
          >
            {action.label}
          </span>
        </Button>
      ))}
    </div>
  );
}
