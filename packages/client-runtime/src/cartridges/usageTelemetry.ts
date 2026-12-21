// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Device-local time, cancellation and delivery run on the client outside the command runtime.
import type { ScopedThreadRef } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { AtomCommand } from "../state/runtime.ts";
import { scopedThreadKey } from "../environment/scoped.ts";

type UsageAction = "send" | "append" | "replace";

const OPAQUE_CARD_IDENTIFIER = /^[A-Za-z0-9._:-]{1,64}$/;
const HTML_CARD_ACTION_KINDS: ReadonlySet<string> = new Set([
  "tap",
  "skip",
  "approve",
  "reject",
  "later",
  "draft",
  "send",
]);

export interface HtmlCardActionMeta {
  readonly cardId?: string | undefined;
  readonly actionId?: string | undefined;
  readonly actionKind?: string | undefined;
}

function readOpaqueCardIdentifier(value: unknown): string | undefined {
  return typeof value === "string" && OPAQUE_CARD_IDENTIFIER.test(value) ? value : undefined;
}

function readHtmlCardActionKind(value: unknown): string | undefined {
  return typeof value === "string" && HTML_CARD_ACTION_KINDS.has(value) ? value : undefined;
}

export interface UsageTelemetryEvent {
  readonly id: number;
  readonly at: string;
  readonly event:
    | "app_foreground"
    | "home_thread_open"
    | "thread_open"
    | "thread_jump"
    | "turn_send"
    | "approval_respond"
    | "html_card_action";
  readonly surface: "ios" | "android" | "desktop" | "web";
  readonly deviceClass: "phone" | "tablet" | "desktop";
  readonly localHour: number;
  readonly timeZone: string;
  readonly threadId?: string;
  readonly isHomeThread?: boolean;
  readonly actionDetail?: UsageAction;
  readonly cardId?: string;
  readonly actionId?: string;
  readonly actionKind?: string;
}

interface UsageOptions {
  readonly url: string | null | undefined;
  readonly fetch?: typeof globalThis.fetch;
  readonly token?: string | null | undefined;
  readonly surface: UsageTelemetryEvent["surface"];
  readonly deviceClass: UsageTelemetryEvent["deviceClass"];
  readonly appVersion?: string;
  readonly build?: string;
  readonly homeThreadId: () => string | null;
}

const batchDelay = 500;
export function createUsageTelemetryBuffer(options: UsageOptions) {
  const { url, token, appVersion, build, surface, deviceClass } = options;
  let pending: UsageTelemetryEvent[] = [];
  let nextId = 0;
  let previousThread: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: AbortController | undefined;
  let retryDelay = 3_000;
  let stopped = false;

  function schedule(delay: number) {
    if (timer === undefined && !inFlight && !stopped && pending.length) {
      timer = setTimeout(() => void flush(), delay);
    }
  }

  async function flush() {
    if (!url || stopped || inFlight || !pending.length) return;
    clearTimeout(timer);
    timer = undefined;
    const batch = pending.slice();
    const controller = new AbortController();
    inFlight = controller;
    const timeout = setTimeout(() => controller.abort(), 3_000);
    let sent = false;
    try {
      const send = options.fetch ?? globalThis.fetch;
      const response = await send(url, {
        method: "POST",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ kind: "usage", appVersion, build, events: batch }),
        signal: controller.signal,
      });
      sent = response.ok;
      if (sent) {
        // Overflow can evict in-flight events. Only remove acknowledged ids.
        const through = batch[batch.length - 1]!.id;
        pending = pending.filter((event) => event.id > through);
      }
    } catch {
      // Offline. Keep only the bounded in-memory queue.
    } finally {
      clearTimeout(timeout);
      inFlight = undefined;
      schedule(sent ? batchDelay : retryDelay);
      retryDelay = sent ? 3_000 : Math.min(retryDelay * 2, 60_000);
    }
  }

  function record(
    event: UsageTelemetryEvent["event"],
    ref?: ScopedThreadRef,
    action?: UsageAction,
    meta?: HtmlCardActionMeta,
  ) {
    if (!url || stopped) return;
    try {
      if (ref && event === "thread_open") {
        const key = scopedThreadKey(ref);
        if (previousThread && previousThread !== key) record("thread_jump", ref);
        previousThread = key;
      }
      const home = ref ? options.homeThreadId() : null;
      const isHomeThread = !!ref && (ref.threadId === home || scopedThreadKey(ref) === home);
      const now = new Date();
      const cardId =
        event === "html_card_action" ? readOpaqueCardIdentifier(meta?.cardId) : undefined;
      const actionId =
        event === "html_card_action" ? readOpaqueCardIdentifier(meta?.actionId) : undefined;
      const actionKind =
        event === "html_card_action" ? readHtmlCardActionKind(meta?.actionKind) : undefined;
      pending.push({
        id: ++nextId,
        at: now.toISOString(),
        surface,
        deviceClass,
        event: event === "thread_open" && isHomeThread ? "home_thread_open" : event,
        localHour: now.getHours(),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        ...(ref ? { threadId: ref.threadId, isHomeThread } : {}),
        ...(event === "html_card_action" &&
        (action === "send" || action === "append" || action === "replace")
          ? { actionDetail: action }
          : {}),
        ...(cardId ? { cardId } : {}),
        ...(actionId ? { actionId } : {}),
        ...(actionKind ? { actionKind } : {}),
      });
      if (pending.length > 100) pending.shift();
      schedule(batchDelay);
    } catch {
      // A missing device API must never interrupt a user action.
    }
  }

  return {
    record,
    flush,
    stop() {
      stopped = true;
      clearTimeout(timer);
      inFlight?.abort();
      pending = [];
    },
  };
}

let reporter: ReturnType<typeof createUsageTelemetryBuffer> | undefined;

export function startUsageTelemetry(
  options: UsageOptions,
  subscribeActive: (active: () => void) => () => void,
) {
  if (!options.url) return () => {};
  const buffer = createUsageTelemetryBuffer(options);
  reporter = buffer;
  const foreground = () => buffer.record("app_foreground");
  foreground();
  const unsubscribe = subscribeActive(foreground);
  return () => {
    unsubscribe();
    buffer.stop();
    if (reporter === buffer) reporter = undefined;
  };
}

export function recordThreadOpen(ref: ScopedThreadRef) {
  reporter?.record("thread_open", ref);
}

export function recordHtmlCardAction(
  ref: ScopedThreadRef,
  action: UsageAction,
  meta?: HtmlCardActionMeta,
) {
  reporter?.record("html_card_action", ref, action, meta);
}

export function withUsageTelemetry<
  Target extends {
    readonly environmentId: ScopedThreadRef["environmentId"];
    readonly input: Pick<ScopedThreadRef, "threadId">;
  },
  A,
  E,
>(
  event: "turn_send" | "approval_respond",
  command: AtomCommand<Target, A, E>,
): AtomCommand<Target, A, E> {
  return {
    label: command.label,
    run(registry, target) {
      const run = command.run(registry, target);
      if (!reporter) return run;
      return Effect.tap(run, () =>
        Effect.sync(() =>
          reporter?.record(event, {
            environmentId: target.environmentId,
            threadId: target.input.threadId,
          }),
        ),
      );
    },
  };
}
