import { SEND_MESSAGE_METHOD, SET_DRAFT_METHOD, validReplyText } from "./protocol.ts";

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

  async function request(method, text, mode) {
    // Activation outlives dispatch. A timer or a nested synthetic click must not inherit it.
    if (
      !gesture?.eventPhase ||
      (window.event && window.event !== gesture) ||
      !(navigator.userActivation?.isActive ?? performance.now() - gestureAt < 1000)
    ) {
      return { ok: false, error: "user-gesture-required" };
    }
    if (!validReplyText(text)) return { ok: false, error: "invalid-text" };
    if (method === SET_DRAFT_METHOD && mode !== "append" && mode !== "replace") {
      return { ok: false, error: "invalid-mode" };
    }
    const id = "t3-reply-" + ++nextId;
    const message = { jsonrpc: "2.0", id, method, params: mode ? { text, mode } : { text } };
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

  const send = (text) => request(SEND_MESSAGE_METHOD, text);
  const draft = (text, options) => request(SET_DRAFT_METHOD, text, options?.mode ?? "replace");
  Object.defineProperty(window, "t3", { value: Object.freeze({ send, draft }) });
  window.addEventListener(
    "click",
    (event) => {
      if (!event.isTrusted || event.defaultPrevented) return;
      const control = event
        .composedPath()
        .find((node) => node.matches?.("[data-t3-send],[data-t3-draft]"));
      if (!control) return;
      event.preventDefault();
      const value = control.getAttribute("data-t3-send");
      if (value !== null) void send(value || control.textContent.trim());
      else void draft(control.getAttribute("data-t3-draft"));
    },
    true,
  );
}
