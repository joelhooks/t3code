export const HTML_CARD_DISABLED_MESSAGE = "This card can't be answered here.";

export function isHtmlCardActionsEnabled() {
  return process.env.T3CODE_ENABLE_HTML_CARD_ACTIONS === "1";
}
