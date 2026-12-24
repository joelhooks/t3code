import { isAwakesActionAllowed, isAwakesAllowedForThread, isAwakesEnabled } from "./gate.ts";

const ACTIONS = ["start", "repeat", "machine", "list", "status", "complete", "cancel"];

export const WORKS_INSTEAD =
  "Use `schedule_task` to come back at a set time, or `watch_pull_request` for a pull request.";

/** Why this server's settings refuse a thread's call, and what works instead. */
export const awakesRefusal = (threadId: string, action: string): string | undefined => {
  if (!isAwakesEnabled()) {
    return "Awakes is disabled on this server (set T3CODE_AWAKES_ENABLED=1 to enable).";
  }
  if (!isAwakesAllowedForThread(threadId)) {
    return `Awakes works only in the threads this server's T3CODE_AWAKES_ALLOWED_THREADS names, and ${threadId} is not one of them. ${WORKS_INSTEAD}`;
  }
  if (!isAwakesActionAllowed(action)) {
    const allowed = ACTIONS.filter((candidate) => isAwakesActionAllowed(candidate));
    return `Awakes action "${action}" is not allowed on this server. Allowed: ${allowed.join(", ") || "none"}.`;
  }
  return undefined;
};

/** For a thread whose access is too low to have the server run its commands. */
export const commandsRefusal = (): string => {
  const instead = isAwakesActionAllowed("repeat")
    ? "A `repeat` watch without `condition` works here."
    : "Ask the user to give this thread full access, or use `schedule_task` to come back at a set time.";
  return `T3 Code runs a watch's commands without asking for approval, so arming one needs a full-access/default thread. ${instead}`;
};
