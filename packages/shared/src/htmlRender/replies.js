import {
  HTML_RENDER_HYDRATE_SETTLED_METHOD,
  SEND_MESSAGE_METHOD,
  SET_DRAFT_METHOD,
  validActionKind,
  validDraftText,
  validOpaqueCardId,
  validReplyText,
} from "./protocol.ts";

function findCardContainer(control, path) {
  if (typeof control.closest === "function") {
    const match = control.closest("[data-t3-card-id]");
    if (match) return match;
  }
  const start = Array.isArray(path) ? path.indexOf(control) : -1;
  if (start >= 0) {
    for (let index = start; index < path.length; index += 1) {
      const node = path[index];
      if (
        typeof node?.getAttribute === "function" &&
        node.getAttribute("data-t3-card-id") !== null
      ) {
        return node;
      }
    }
  } else if (control.getAttribute?.("data-t3-card-id") !== null) {
    return control;
  }
  return null;
}

function dispatchReplyResult(control, detail) {
  if (typeof control?.dispatchEvent !== "function") return;
  const EventCtor = window.CustomEvent ?? globalThis.CustomEvent;
  if (typeof EventCtor !== "function") return;
  control.dispatchEvent(new EventCtor("t3:reply-result", { bubbles: true, detail }));
}

function disableControl(control) {
  control.setAttribute?.("aria-disabled", "true");
  control.removeAttribute?.("aria-busy");
  const tag = typeof control.tagName === "string" ? control.tagName.toUpperCase() : "";
  if (tag === "BUTTON" || tag === "INPUT" || typeof control.disabled === "boolean") {
    try {
      control.disabled = true;
    } catch {
      // Ignore read-only properties on custom elements.
    }
  }
}

/** The sign base.css draws is the control's `::after`, so one that has its own keeps it. */
function markControl(control, mark) {
  const marked = control.getAttribute?.("data-t3-mark");
  const after = marked ? undefined : window.getComputedStyle?.(control, "::after").content;
  const plain = marked
    ? marked.endsWith("-plain")
    : Boolean(after) && after !== "none" && after !== "normal";
  control.setAttribute?.("data-t3-mark", plain ? `${mark}-plain` : mark);
}

function querySendControls(container) {
  if (!container) return [];
  const controls =
    typeof container.querySelectorAll === "function"
      ? Array.from(container.querySelectorAll("[data-t3-send]"))
      : [];
  if (container.matches?.("[data-t3-send]") && !controls.includes(container)) {
    controls.unshift(container);
  }
  return controls;
}

function settleCardForControl(container, control) {
  control.setAttribute?.("data-t3-state", "sent");
  markControl(control, "sent");
  disableControl(control);
  if (!container) return;
  container.setAttribute?.("data-t3-card-state", "responded");
  container.setAttribute?.("data-t3-card-settled", "true");
  for (const sendControl of querySendControls(container)) {
    if (sendControl === control) continue;
    sendControl.setAttribute?.("data-t3-state", "settled-other");
    disableControl(sendControl);
  }
}

function findSettledContainer(settledCardId) {
  const cards =
    typeof document.querySelectorAll === "function"
      ? Array.from(document.querySelectorAll("[data-t3-card-id]"))
      : [];
  if (settledCardId) {
    const exact = cards.find((node) => node.getAttribute?.("data-t3-card-id") === settledCardId);
    if (exact) return exact;
    if (cards.length > 0) return null;
  } else if (cards.length > 0) {
    return cards[0];
  }
  return document.body ?? document.documentElement ?? null;
}

function applySettledHydration(settled) {
  if (typeof settled !== "object" || settled === null) return;
  const settledCardId = validOpaqueCardId(settled.cardId);
  const settledActionId = validOpaqueCardId(settled.actionId);
  const settledActionKind = validActionKind(settled.actionKind);
  const container = findSettledContainer(settledCardId);
  if (!container) return;
  if (container.getAttribute?.("data-t3-card-settled") === "true") return;

  container.setAttribute?.("data-t3-card-state", "responded");
  container.setAttribute?.("data-t3-card-settled", "true");

  const sendControls = querySendControls(container);
  let matchedControls = [];
  if (settledActionId) {
    matchedControls = sendControls.filter(
      (control) => control.getAttribute?.("data-t3-action-id") === settledActionId,
    );
  }
  if (matchedControls.length === 0 && settledActionKind) {
    matchedControls = sendControls.filter(
      (control) => control.getAttribute?.("data-t3-action-kind") === settledActionKind,
    );
  }
  if (matchedControls.length === 0) {
    matchedControls = sendControls;
  }

  for (const control of sendControls) {
    const isMatched = matchedControls.includes(control);
    control.setAttribute?.("data-t3-state", isMatched ? "sent" : "settled-other");
    if (isMatched && matchedControls.length === 1) markControl(control, "sent");
    disableControl(control);
  }

  const dispatchTarget = matchedControls[0] ?? container;
  const effectiveCardId =
    settledCardId ?? validOpaqueCardId(container.getAttribute?.("data-t3-card-id"));
  const effectiveActionId =
    settledActionId ??
    (matchedControls.length === 1
      ? validOpaqueCardId(dispatchTarget.getAttribute?.("data-t3-action-id"))
      : undefined);
  const effectiveActionKind =
    settledActionKind ??
    (matchedControls.length === 1
      ? validActionKind(dispatchTarget.getAttribute?.("data-t3-action-kind"))
      : undefined);

  dispatchReplyResult(dispatchTarget, {
    ok: true,
    action: "send",
    hydrated: true,
    ...(effectiveCardId ? { cardId: effectiveCardId } : {}),
    ...(effectiveActionId ? { actionId: effectiveActionId } : {}),
    ...(effectiveActionKind ? { actionKind: effectiveActionKind } : {}),
  });
}

function parseHostMessage(data) {
  if (typeof data !== "string") return data;
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

export function installReplies() {
  let gesture;
  let gestureAt;
  let nextId = 0;
  const pending = new Map();
  let queuedSettled = [];
  for (const type of ["pointerdown", "pointerup", "keydown", "click"]) {
    window.addEventListener(
      type,
      (event) => {
        if (event.isTrusted) {
          gesture = event;
          gestureAt = performance.now();
        }
      },
      true,
    );
  }

  if (document.readyState === "loading" && typeof document.addEventListener === "function") {
    document.addEventListener(
      "DOMContentLoaded",
      () => {
        const pendingSettled = queuedSettled;
        queuedSettled = [];
        for (const item of pendingSettled) applySettledHydration(item);
      },
      { once: true },
    );
  }

  window.addEventListener("message", ({ source, data }) => {
    const isHostSource =
      window.parent !== window ? source === window.parent : source === window || source == null;
    if (!isHostSource) return;
    const message = parseHostMessage(data);
    if (message?.jsonrpc !== "2.0") return;
    if (message.method === HTML_RENDER_HYDRATE_SETTLED_METHOD) {
      const settled = message.params?.settled;
      if (typeof settled !== "object" || settled === null) return;
      if (document.readyState === "loading") {
        queuedSettled.push(settled);
      } else {
        applySettledHydration(settled);
      }
      return;
    }
    if (source !== window.parent) return;
    const finish = pending.get(message.id);
    if (!finish) return;
    if (typeof message.result?.ok === "boolean") finish(message.result);
    else if (message.error) finish({ ok: false, error: "request-failed" });
  });

  async function request(method, text, mode, options, limitMs = 120000) {
    // Activation outlives dispatch. A timer or a nested synthetic click must not inherit it.
    if (
      !gesture?.eventPhase ||
      (window.event && window.event !== gesture) ||
      !(navigator.userActivation?.isActive ?? performance.now() - gestureAt < 1000)
    ) {
      return { ok: false, error: "user-gesture-required" };
    }
    if (method === SET_DRAFT_METHOD) {
      if (mode !== "append" && mode !== "replace") return { ok: false, error: "invalid-mode" };
      if (!validDraftText(text, mode)) return { ok: false, error: "invalid-text" };
    } else if (!validReplyText(text)) {
      return { ok: false, error: "invalid-text" };
    }
    const cardId = validOpaqueCardId(options?.cardId);
    const actionId = validOpaqueCardId(options?.actionId);
    const actionKind = validActionKind(options?.actionKind);
    const params = {
      text,
      ...(mode ? { mode } : {}),
      ...(cardId ? { cardId } : {}),
      ...(actionId ? { actionId } : {}),
      ...(actionKind ? { actionKind } : {}),
    };
    const id = "t3-reply-" + ++nextId;
    const message = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve) => {
      const finish = (result) => {
        clearTimeout(timeout);
        pending.delete(id);
        resolve(result);
      };
      const timeout =
        limitMs === null
          ? undefined
          : setTimeout(() => finish({ ok: false, error: "timeout" }), limitMs);
      pending.set(id, finish);
      try {
        if (window.parent !== window) window.parent.postMessage(message, "*");
        else if (window.ReactNativeWebView)
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
          window.ReactNativeWebView.postMessage(JSON.stringify(message));
        else finish({ ok: false, error: "unsupported" });
      } catch {
        finish({ ok: false, error: "request-failed" });
      }
    });
  }

  const send = (text, options) => request(SEND_MESSAGE_METHOD, text, undefined, options);
  const draft = (text, options) =>
    request(SET_DRAFT_METHOD, text, options?.mode ?? "replace", options);
  Object.defineProperty(window, "t3", { value: Object.freeze({ send, draft }) });
  window.addEventListener(
    "click",
    (event) => {
      if (!event.isTrusted || event.defaultPrevented) return;
      const path = event.composedPath();
      const control = path.find((node) => node.matches?.("[data-t3-send],[data-t3-draft]"));
      if (!control) return;
      event.preventDefault();
      const state = control.getAttribute("data-t3-state");
      if (state === "pending") return;
      const sendValue = control.getAttribute("data-t3-send");
      const isSend = sendValue !== null;
      const cardContainer = findCardContainer(control, path);
      const isSettledCard = cardContainer
        ? cardContainer.getAttribute?.("data-t3-card-settled") === "true"
        : path.some((node) => node.getAttribute?.("data-t3-card-settled") === "true") ||
          document.body?.getAttribute?.("data-t3-card-settled") === "true" ||
          document.documentElement?.getAttribute?.("data-t3-card-settled") === "true";
      if (
        isSend &&
        (state === "sent" ||
          state === "settled-other" ||
          control.getAttribute("aria-disabled") === "true" ||
          isSettledCard)
      ) {
        event.stopImmediatePropagation?.();
        return;
      }
      const draftMode = isSend
        ? undefined
        : control.getAttribute("data-t3-draft-mode") || "replace";
      const cardId = validOpaqueCardId(cardContainer?.getAttribute("data-t3-card-id"));
      const actionId = validOpaqueCardId(control.getAttribute("data-t3-action-id"));
      const actionKind = validActionKind(control.getAttribute("data-t3-action-kind"));
      const options = {
        ...(draftMode ? { mode: draftMode } : {}),
        ...(cardId ? { cardId } : {}),
        ...(actionId ? { actionId } : {}),
        ...(actionKind ? { actionKind } : {}),
      };
      control.setAttribute?.("data-t3-state", "pending");
      control.setAttribute?.("aria-busy", "true");
      if (isSend) markControl(control, "pending");
      // A tap that gave up waiting could send the same reply twice.
      const pendingReply = isSend
        ? request(
            SEND_MESSAGE_METHOD,
            sendValue || control.textContent.trim(),
            undefined,
            options,
            null,
          )
        : draft(control.getAttribute("data-t3-draft"), options);
      void pendingReply.then((result) => {
        const ok = result?.ok === true;
        control.removeAttribute?.("aria-busy");
        if (ok) {
          if (isSend) {
            settleCardForControl(
              cardContainer ?? document.body ?? document.documentElement ?? null,
              control,
            );
          } else {
            control.setAttribute?.("data-t3-state", "drafted");
          }
        } else {
          control.removeAttribute?.("data-t3-state");
          control.removeAttribute?.("data-t3-mark");
        }
        dispatchReplyResult(control, {
          ok,
          action: isSend ? "send" : draftMode,
          ...(cardId ? { cardId } : {}),
          ...(actionId ? { actionId } : {}),
          ...(actionKind ? { actionKind } : {}),
          ...(!ok && result?.error ? { error: result.error } : {}),
        });
      });
    },
    true,
  );
}
