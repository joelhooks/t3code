// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Device-local time, cancellation and delivery run on the client outside the command runtime.
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import type { AtomCommand } from "../state/runtime.ts";
import { scopedThreadKey } from "../environment/scoped.ts";

type UsageAction = "send" | "append" | "replace";

export type UsageRenderErrorBoundary = "startup" | "root_nav" | "screen" | "pane";
export type UsageSplashBackstopTrigger = "top_level_timeout" | "i18n_fallback" | "i18n_timeout";
export type UsageScrollOffsetBucket = "top" | "near_top" | "mid" | "near_bottom" | "bottom";
export type UsageBackButtonOutcome = "navigated" | "noop";
export type UsageBackButtonSource = "header" | "rail" | "gesture";
export type UsagePostTransitionInteractionKind =
  | "scroll"
  | "press"
  | "composer_focus"
  | "tab_switch"
  | "back";

export interface UsageForegroundState {
  readonly routeName?: string | undefined;
  readonly tab?: string | undefined;
  readonly hasModal?: boolean | undefined;
}

export interface UsageTransitionLandDetail {
  readonly fromRoute?: string | undefined;
  readonly toRoute: string;
  readonly tab?: string | undefined;
  readonly atBottom?: boolean | undefined;
  readonly scrollOffsetBucket?: UsageScrollOffsetBucket | undefined;
  readonly hasModal?: boolean | undefined;
}

export interface UsageBackButtonTapDetail {
  readonly routeName: string;
  readonly outcome: UsageBackButtonOutcome;
  readonly source?: UsageBackButtonSource | undefined;
}

export interface UsagePostTransitionInteractionDetail {
  readonly routeName: string;
  readonly firstInteractionMs: number;
  readonly interactionKind: UsagePostTransitionInteractionKind;
}

const OPAQUE_CARD_IDENTIFIER = /^[A-Za-z0-9._:-]{1,64}$/;
const SAFE_STRUCTURAL_IDENTIFIER = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SAFE_ERROR_CODE_CHARS = /^[A-Za-z][A-Za-z0-9_-]*$/;
const MAX_ERROR_CODE_LENGTH = 64;
const MAX_POST_TRANSITION_INTERACTION_MS = 300_000;
const HTML_CARD_ACTION_KINDS: ReadonlySet<string> = new Set([
  "tap",
  "skip",
  "approve",
  "reject",
  "later",
  "draft",
  "send",
]);
const RENDER_ERROR_BOUNDARIES: ReadonlySet<string> = new Set([
  "startup",
  "root_nav",
  "screen",
  "pane",
]);
const SPLASH_BACKSTOP_TRIGGERS: ReadonlySet<string> = new Set([
  "top_level_timeout",
  "i18n_fallback",
  "i18n_timeout",
]);
const SCROLL_OFFSET_BUCKETS: ReadonlySet<string> = new Set([
  "top",
  "near_top",
  "mid",
  "near_bottom",
  "bottom",
]);
const BACK_BUTTON_OUTCOMES: ReadonlySet<string> = new Set(["navigated", "noop"]);
const BACK_BUTTON_SOURCES: ReadonlySet<string> = new Set(["header", "rail", "gesture"]);
const POST_TRANSITION_INTERACTION_KINDS: ReadonlySet<string> = new Set([
  "scroll",
  "press",
  "composer_focus",
  "tab_switch",
  "back",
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

function readStructuralIdentifier(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_STRUCTURAL_IDENTIFIER.test(value) ? value : undefined;
}

function readSafeErrorCode(value: unknown): string | undefined {
  return typeof value === "string" && SAFE_ERROR_CODE_CHARS.test(value)
    ? value.slice(0, MAX_ERROR_CODE_LENGTH)
    : undefined;
}

function sanitizeErrorCode(error: unknown): string {
  if (typeof error === "string") return readSafeErrorCode(error) ?? "UnknownError";
  if (error !== null && typeof error === "object") {
    try {
      const candidate = error as {
        readonly name?: unknown;
        readonly code?: unknown;
        readonly constructor?: { readonly name?: unknown };
      };
      const safeName = readSafeErrorCode(candidate.name);
      if (safeName && safeName !== "Error") return safeName;
      const safeCode = readSafeErrorCode(candidate.code);
      if (safeCode) return safeCode;
      if (safeName) return safeName;
      const safeConstructor = readSafeErrorCode(candidate.constructor?.name);
      if (safeConstructor && safeConstructor !== "Object") return safeConstructor;
    } catch {
      return "UnknownError";
    }
  }
  return "UnknownError";
}

function clampPostTransitionMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.round(Math.min(Math.max(0, value), MAX_POST_TRANSITION_INTERACTION_MS));
}

export function classifyScrollOffsetBucket(input: {
  readonly offset: number;
  readonly contentLength: number;
  readonly viewportLength: number;
  readonly isAtEnd?: boolean | undefined;
}): UsageScrollOffsetBucket {
  if (input.isAtEnd === true) return "bottom";
  const { offset, contentLength, viewportLength } = input;
  if (
    !Number.isFinite(offset) ||
    !Number.isFinite(contentLength) ||
    !Number.isFinite(viewportLength)
  ) {
    return "top";
  }
  const maxOffset = Math.max(0, contentLength - viewportLength);
  if (maxOffset <= 1) return input.isAtEnd === false ? "top" : "bottom";
  const clampedOffset = Math.min(Math.max(0, offset), maxOffset);
  if (clampedOffset <= 2) return "top";
  if (maxOffset - clampedOffset <= 2) return "bottom";
  const ratio = clampedOffset / maxOffset;
  if (ratio <= 0.02) return "top";
  if (ratio < 0.25) return "near_top";
  if (ratio <= 0.75) return "mid";
  if (ratio < 0.98) return "near_bottom";
  return "bottom";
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
    | "html_card_action"
    | "render_error"
    | "splash_backstop"
    | "transition_land"
    | "back_button_tap"
    | "post_transition_interaction";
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
  readonly boundary?: UsageRenderErrorBoundary;
  readonly errorCode?: string;
  readonly trigger?: UsageSplashBackstopTrigger;
  readonly fromRoute?: string;
  readonly toRoute?: string;
  readonly routeName?: string;
  readonly tab?: string;
  readonly atBottom?: boolean;
  readonly scrollOffsetBucket?: UsageScrollOffsetBucket;
  readonly hasModal?: boolean;
  readonly outcome?: UsageBackButtonOutcome;
  readonly source?: UsageBackButtonSource;
  readonly firstInteractionMs?: number;
  readonly interactionKind?: UsagePostTransitionInteractionKind;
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
  readonly foregroundState?: () => UsageForegroundState | undefined;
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

  function pushEvent(
    fields: Omit<
      UsageTelemetryEvent,
      "id" | "at" | "surface" | "deviceClass" | "localHour" | "timeZone"
    >,
  ) {
    if (!url || stopped) return;
    const now = new Date();
    pending.push({
      id: ++nextId,
      at: now.toISOString(),
      surface,
      deviceClass,
      localHour: now.getHours(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...fields,
    });
    if (pending.length > 100) pending.shift();
    schedule(batchDelay);
  }

  function readForegroundBreadcrumbs(): Pick<
    UsageTelemetryEvent,
    "routeName" | "tab" | "hasModal"
  > {
    if (!options.foregroundState) return {};
    try {
      const state = options.foregroundState();
      if (!state) return {};
      const routeName = readStructuralIdentifier(state.routeName);
      const tab = readStructuralIdentifier(state.tab);
      const hasModal = typeof state.hasModal === "boolean" ? state.hasModal : undefined;
      return {
        ...(routeName ? { routeName } : {}),
        ...(tab ? { tab } : {}),
        ...(hasModal !== undefined ? { hasModal } : {}),
      };
    } catch {
      return {};
    }
  }

  function record(
    event:
      | "app_foreground"
      | "home_thread_open"
      | "thread_open"
      | "thread_jump"
      | "turn_send"
      | "approval_respond"
      | "html_card_action",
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
      const cardId =
        event === "html_card_action" ? readOpaqueCardIdentifier(meta?.cardId) : undefined;
      const actionId =
        event === "html_card_action" ? readOpaqueCardIdentifier(meta?.actionId) : undefined;
      const actionKind =
        event === "html_card_action" ? readHtmlCardActionKind(meta?.actionKind) : undefined;
      const foreground = event === "app_foreground" ? readForegroundBreadcrumbs() : undefined;
      pushEvent({
        event: event === "thread_open" && isHomeThread ? "home_thread_open" : event,
        ...(ref ? { threadId: ref.threadId, isHomeThread } : {}),
        ...(event === "html_card_action" &&
        (action === "send" || action === "append" || action === "replace")
          ? { actionDetail: action }
          : {}),
        ...(cardId ? { cardId } : {}),
        ...(actionId ? { actionId } : {}),
        ...(actionKind ? { actionKind } : {}),
        ...foreground,
      });
    } catch {
      // A missing device API must never interrupt a user action.
    }
  }

  function recordRenderErrorEvent(boundary: UsageRenderErrorBoundary, error: unknown) {
    if (!url || stopped) return;
    try {
      if (!RENDER_ERROR_BOUNDARIES.has(boundary)) return;
      pushEvent({
        event: "render_error",
        boundary,
        errorCode: sanitizeErrorCode(error),
      });
    } catch {
      // Telemetry must never interrupt error recovery.
    }
  }

  function recordSplashBackstopEvent(trigger: UsageSplashBackstopTrigger) {
    if (!url || stopped) return;
    try {
      if (!SPLASH_BACKSTOP_TRIGGERS.has(trigger)) return;
      pushEvent({
        event: "splash_backstop",
        trigger,
      });
    } catch {
      // Telemetry must never interrupt startup recovery.
    }
  }

  function recordTransitionLandEvent(detail: UsageTransitionLandDetail) {
    if (!url || stopped) return;
    try {
      const toRoute = readStructuralIdentifier(detail.toRoute);
      if (!toRoute) return;
      const fromRoute = readStructuralIdentifier(detail.fromRoute);
      const tab = readStructuralIdentifier(detail.tab);
      const scrollOffsetBucket =
        typeof detail.scrollOffsetBucket === "string" &&
        SCROLL_OFFSET_BUCKETS.has(detail.scrollOffsetBucket)
          ? detail.scrollOffsetBucket
          : undefined;
      pushEvent({
        event: "transition_land",
        ...(fromRoute ? { fromRoute } : {}),
        toRoute,
        ...(tab ? { tab } : {}),
        ...(typeof detail.atBottom === "boolean" ? { atBottom: detail.atBottom } : {}),
        ...(scrollOffsetBucket ? { scrollOffsetBucket } : {}),
        ...(typeof detail.hasModal === "boolean" ? { hasModal: detail.hasModal } : {}),
      });
    } catch {
      // Telemetry must never interrupt navigation.
    }
  }

  function recordBackButtonTapEvent(detail: UsageBackButtonTapDetail) {
    if (!url || stopped) return;
    try {
      const routeName = readStructuralIdentifier(detail.routeName);
      if (!routeName || !BACK_BUTTON_OUTCOMES.has(detail.outcome)) return;
      const source =
        typeof detail.source === "string" && BACK_BUTTON_SOURCES.has(detail.source)
          ? detail.source
          : undefined;
      pushEvent({
        event: "back_button_tap",
        routeName,
        outcome: detail.outcome,
        ...(source ? { source } : {}),
      });
    } catch {
      // Telemetry must never interrupt navigation.
    }
  }

  function recordPostTransitionInteractionEvent(detail: UsagePostTransitionInteractionDetail) {
    if (!url || stopped) return;
    try {
      const routeName = readStructuralIdentifier(detail.routeName);
      const firstInteractionMs = clampPostTransitionMs(detail.firstInteractionMs);
      if (
        !routeName ||
        firstInteractionMs === undefined ||
        !POST_TRANSITION_INTERACTION_KINDS.has(detail.interactionKind)
      ) {
        return;
      }
      pushEvent({
        event: "post_transition_interaction",
        routeName,
        firstInteractionMs,
        interactionKind: detail.interactionKind,
      });
    } catch {
      // Telemetry must never interrupt interaction handling.
    }
  }

  return {
    record,
    recordRenderError: recordRenderErrorEvent,
    recordSplashBackstop: recordSplashBackstopEvent,
    recordTransitionLand: recordTransitionLandEvent,
    recordBackButtonTap: recordBackButtonTapEvent,
    recordPostTransitionInteraction: recordPostTransitionInteractionEvent,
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

export function isUsageTelemetryActive(): boolean {
  return reporter !== undefined;
}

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

export function recordRenderError(boundary: UsageRenderErrorBoundary, error: unknown) {
  reporter?.recordRenderError(boundary, error);
}

export function recordSplashBackstop(trigger: UsageSplashBackstopTrigger) {
  reporter?.recordSplashBackstop(trigger);
}

export function recordTransitionLand(detail: UsageTransitionLandDetail) {
  reporter?.recordTransitionLand(detail);
}

export function recordBackButtonTap(detail: UsageBackButtonTapDetail) {
  reporter?.recordBackButtonTap(detail);
}

export function recordPostTransitionInteraction(detail: UsagePostTransitionInteractionDetail) {
  reporter?.recordPostTransitionInteraction(detail);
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
