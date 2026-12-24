import { isCursorUsageLimitError } from "@t3tools/provider-cursor/server/CursorAgentSdk";

/** Tags and names of answers in which a provider says that it did not take a prompt. */
const REFUSALS: ReadonlySet<unknown> = new Set([
  // OpenCode 2; its other failures may come after it admitted the prompt.
  "InvalidRequestError",
  "ConflictError",
  "UnauthorizedError",
  "CommandNotFoundError",
  "SkillNotFoundError",
  "SessionNotFoundError",
  // Muse's error reply. A lost host and a timeout have other names.
  "MspError",
  // Cursor.
  "CursorModelUnavailableError",
  "CursorSandboxUnavailableError",
  "AuthenticationError",
  "ConfigurationError",
]);

/** The connection failed before Node could send the request. */
const UNSENT_REQUEST_CODES: ReadonlySet<unknown> = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

const get = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;

const isRefusal = (error: unknown): boolean => {
  const tag = get(error, "_tag");
  if (tag === "CodexAppServerRequestError") {
    // A reply that Codex sent but T3 Code could not read may still have started the turn.
    return get(error, "operation") !== "decode-payload";
  }
  if (tag === "OpenCodeRuntimeError") {
    // Its SDK keeps the HTTP reply's status, or the network error, one cause further down. A server
    // can fail or time out after it began the work, so only the other 4xx replies are refusals.
    const reason = get(get(error, "cause"), "cause");
    const status = get(reason, "status");
    return typeof status === "number"
      ? status >= 400 && status < 500 && status !== 408
      : UNSENT_REQUEST_CODES.has(get(reason, "code"));
  }
  return (
    get(error, "refusedBeforePrompt") === true ||
    REFUSALS.has(tag) ||
    REFUSALS.has(get(error, "name")) ||
    isCursorUsageLimitError(error)
  );
};

/**
 * Whether a failed start proves that the agent never got its prompt. A timeout, a dead process and
 * a lost connection do not, and nor does any failure this does not know.
 */
export const isPromptRefused = (error: unknown): boolean => {
  const seen = new Set<unknown>();
  // Muse's adapter keeps the reply as the payload of its own error.
  const left = [error];
  while (left.length > 0) {
    const next = left.pop();
    if (typeof next !== "object" || next === null || seen.has(next)) continue;
    if (isRefusal(next)) return true;
    seen.add(next);
    left.push(get(next, "cause"), get(next, "payload"));
  }
  return false;
};
