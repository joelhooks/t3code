const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);

function parseCsvSet(raw: string | undefined): ReadonlySet<string> | null {
  if (!raw) return null;
  const values = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return values.length > 0 ? new Set(values) : null;
}

/** Off by default until explicitly opted in via `T3CODE_AWAKES_ENABLED=1`. */
export function isAwakesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.T3CODE_AWAKES_ENABLED?.trim().toLowerCase();
  return raw !== undefined && TRUE_VALUES.has(raw);
}

export function isAwakesAllowedForThread(
  threadId: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isAwakesEnabled(env)) return false;
  const allowedThreads = parseCsvSet(env.T3CODE_AWAKES_ALLOWED_THREADS);
  if (allowedThreads === null) return true;
  return threadId !== undefined && allowedThreads.has(threadId);
}

/** Whether the settings name this very thread, rather than let every thread in. */
export function isAwakesThreadNamed(
  threadId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    isAwakesEnabled(env) && parseCsvSet(env.T3CODE_AWAKES_ALLOWED_THREADS)?.has(threadId) === true
  );
}

export function isAwakesActionAllowed(
  action: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isAwakesEnabled(env)) return false;
  const allowedActions = parseCsvSet(env.T3CODE_AWAKES_ALLOWED_ACTIONS);
  return allowedActions === null || allowedActions.has(action);
}
