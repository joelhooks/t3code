export const HOST_CONTEXT_CHANGED_METHOD = "ui/notifications/host-context-changed";
export const OPEN_LINK_METHOD = "ui/open-link";
export const SIZE_CHANGED_METHOD = "ui/notifications/size-changed";
// Custom bridge forwards app shortcuts because focused frames otherwise capture them.
export const SHORTCUTS_METHOD = "t3/notifications/shortcuts";
export const KEY_DOWN_METHOD = "t3/notifications/keydown";
export const OPEN_IMAGE_METHOD = "t3/notifications/open-image";

export const THEME_FRAGMENT_KEY = "t3-theme";

export const CONTAIN_SCROLL_FRAGMENT_KEY = "t3-contain-scroll";

export const INERT_LINKS_FRAGMENT_KEY = "t3-inert-links";

export const FILE_PREVIEW_SCROLL_METHOD = "t3/notifications/file-preview-scroll";
export const FILE_PREVIEW_RESTORE_SCROLL_METHOD = "t3/file-preview/restore-scroll";
export const FILE_PREVIEW_SCROLL_RESTORED_METHOD = "t3/notifications/file-preview-scroll-restored";
export const SELECTION_METHOD = "t3/notifications/selection";

export const SEND_MESSAGE_METHOD = "t3/html-render/send-message";
export const SET_DRAFT_METHOD = "t3/html-render/set-draft";
export const HTML_RENDER_HYDRATE_SETTLED_METHOD = "t3/hydrateSettled";

const HTML_RENDER_ACTION_KINDS = [
  "tap",
  "skip",
  "approve",
  "reject",
  "later",
  "draft",
  "send",
] as const;

export type HtmlRenderActionKind = (typeof HTML_RENDER_ACTION_KINDS)[number];

const OPAQUE_CARD_IDENTIFIER_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

const HTML_RENDER_ACTION_KIND_SET: ReadonlySet<string> = new Set(HTML_RENDER_ACTION_KINDS);

export function validReplyText(text: unknown): text is string {
  return typeof text === "string" && text.length <= 16_000 && text.trim().length > 0;
}

export function validDraftText(text: unknown, mode: unknown): text is string {
  return validReplyText(text) || (mode === "append" && text === "");
}

export function validOpaqueCardId(value: unknown): string | undefined {
  return typeof value === "string" && OPAQUE_CARD_IDENTIFIER_PATTERN.test(value)
    ? value
    : undefined;
}

export function validActionKind(value: unknown): HtmlRenderActionKind | undefined {
  return typeof value === "string" && HTML_RENDER_ACTION_KIND_SET.has(value)
    ? (value as HtmlRenderActionKind)
    : undefined;
}
