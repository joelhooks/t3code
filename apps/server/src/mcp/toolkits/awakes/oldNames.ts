/** The names `awakes_watch` took at first, still in the history and instructions of some agents. */
const RENAMED = {
  watchId: { name: "id" },
  command: { name: "condition" },
  machine: { name: "definition" },
  intervalMs: { name: "intervalSeconds", inSeconds: true },
  expiresInMs: { name: "timeoutSeconds", inSeconds: true },
  checkTimeoutMs: { name: "checkTimeoutSeconds", inSeconds: true },
  first: { name: "immediate" },
} as const satisfies Record<string, { readonly name: string; readonly inSeconds?: true }>;

const isOldName = (key: string): key is keyof typeof RENAMED => Object.hasOwn(RENAMED, key);

/** What to send for an old time, or undefined for one that could not have been milliseconds. */
const inSeconds = (value: unknown): number | undefined => {
  const ms = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof ms === "number" && Number.isFinite(ms) && ms >= 1_000 ? ms / 1_000 : undefined;
};

const change = (old: keyof typeof RENAMED, input: Readonly<Record<string, unknown>>): string => {
  const { name, ...renamed } = RENAMED[old];
  const unit = "inSeconds" in renamed ? ", in seconds and not milliseconds" : "";
  // Which of the two was meant is not for T3 Code to guess, even when they agree.
  if (Object.hasOwn(input, name)) {
    return `\`${old}\` and \`${name}\` are the same setting, so send only \`${name}\`${unit}`;
  }
  if (old === "first") {
    return input.first === "now"
      ? "`first: now` is now `immediate: true`"
      : "leave out `first`, as a repeat waits for its interval unless `immediate` is true";
  }
  const seconds = "inSeconds" in renamed ? inSeconds(input[old]) : undefined;
  return seconds === undefined
    ? `\`${old}\` is now \`${name}\`${unit}`
    : `\`${old}: ${seconds * 1_000}\` is now \`${name}: ${seconds}\`${unit}`;
};

/**
 * Refuses a call that uses an old name, and says what to send. None is accepted quietly: an agent
 * that goes on mixing both would sooner or later send milliseconds under a name that means seconds.
 * Texts are not repeated, as they can hold a secret.
 */
export const oldNamesRefusal = (input: Readonly<Record<string, unknown>>): string | undefined => {
  const old = Object.keys(input).filter(isOldName);
  return old.length === 0
    ? undefined
    : `awakes_watch has new argument names, so this call did nothing. Change this and send it again: ${old
        .map((key) => change(key, input))
        .join("; ")}.`;
};
