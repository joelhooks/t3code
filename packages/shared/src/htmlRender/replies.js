import {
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
  if (typeof control.dispatchEvent !== "function") return;
  const EventCtor = window.CustomEvent ?? globalThis.CustomEvent;
  if (typeof EventCtor !== "function") return;
  control.dispatchEvent(new EventCtor("t3:reply-result", { bubbles: true, detail }));
}

export function installReplies() {
  let gesture;
  let gestureAt;
  let nextId = 0;
  const pending = new Map();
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

  window.addEventListener("message", ({ source, data }) => {
    if (source !== window.parent || data?.jsonrpc !== "2.0") return;
    const finish = pending.get(data.id);
    if (!finish) return;
    if (typeof data.result?.ok === "boolean") finish(data.result);
    else if (data.error) finish({ ok: false, error: "request-failed" });
  });

  async function request(method, text, mode, options) {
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
      const timeout = setTimeout(() => finish({ ok: false, error: "timeout" }), 120000);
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
      if (control.getAttribute("data-t3-state") === "pending") return;
      const sendValue = control.getAttribute("data-t3-send");
      const isSend = sendValue !== null;
      const draftMode = isSend
        ? undefined
        : control.getAttribute("data-t3-draft-mode") || "replace";
      const cardContainer = findCardContainer(control, path);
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
      const pendingReply = isSend
        ? send(sendValue || control.textContent.trim(), options)
        : draft(control.getAttribute("data-t3-draft"), options);
      void pendingReply.then((result) => {
        const ok = result?.ok === true;
        control.removeAttribute?.("aria-busy");
        if (ok) {
          control.setAttribute?.("data-t3-state", isSend ? "sent" : "drafted");
          if (isSend && cardContainer) {
            cardContainer.setAttribute?.("data-t3-card-state", "responded");
          }
        } else {
          control.removeAttribute?.("data-t3-state");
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
