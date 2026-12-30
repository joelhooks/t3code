export const HTML_CARD_DISABLED_MESSAGE = "This card can't be answered here.";

export function isHtmlCardActionsEnabled() {
  return process.env.T3CODE_ENABLE_HTML_CARD_ACTIONS === "1";
}

export function htmlRenderMessage(previous?: {
  readonly label: string;
  readonly answeredAt: string;
  readonly waiting: boolean;
}) {
  const shown =
    "Shown to the reader above your reply. Don't mention or describe the page; reply with only what it doesn't already say.";
  if (!previous) return shown;
  const tap = `The reader tapped ${JSON.stringify(previous.label)} at ${previous.answeredAt} on an earlier copy of this card.`;
  return previous.waiting
    ? `${tap} The tap is still waiting and hasn't been delivered yet. Live buttons were not offered again. Don't render it again or ask the reader to tap again. ${shown}`
    : `${tap} That tap was already delivered. This card has new live buttons. ${shown}`;
}
