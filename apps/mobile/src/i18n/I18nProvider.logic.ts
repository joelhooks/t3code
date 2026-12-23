export const LOCALE_ACTIVATION_TIMEOUT_MS = 3_000;

export type LocaleActivationBackstopTrigger = "i18n_fallback" | "i18n_timeout";

export type LocaleActivationResult =
  | { readonly status: "aborted" }
  | { readonly status: "keep" }
  | { readonly status: "ready"; readonly formattingLocale: string };

export interface ActivateLocaleSelectionInput {
  readonly catalogLocale: string;
  readonly formattingLocale: string;
  readonly defaultLocale: string;
  readonly alreadyStarted: boolean;
  readonly signal: AbortSignal;
  readonly setLocale: (locale: string) => Promise<void>;
  readonly timeoutMs?: number;
  readonly onWarn?: (message: string, locale: string, error: unknown) => void;
  readonly onBackstop?: (trigger: LocaleActivationBackstopTrigger) => void;
}

const LOCALE_ACTIVATION_TIMEOUT_ERROR_NAME = "LocaleActivationTimeoutError";

function createLocaleActivationTimeoutError(locale: string, timeoutMs: number): Error {
  const error = new Error(`Timed out loading language "${locale}" after ${timeoutMs}ms`);
  error.name = LOCALE_ACTIVATION_TIMEOUT_ERROR_NAME;
  return error;
}

function isLocaleActivationTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.name === LOCALE_ACTIVATION_TIMEOUT_ERROR_NAME;
}

function activateLocaleWithTimeout(
  locale: string,
  timeoutMs: number,
  signal: AbortSignal,
  setLocale: (locale: string) => Promise<void>,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createLocaleActivationTimeoutError(locale, timeoutMs));
    }, timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });

    void Promise.resolve()
      .then(() => setLocale(locale))
      .then(
        () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      );
  });
}

export async function activateLocaleSelection(
  input: ActivateLocaleSelectionInput,
): Promise<LocaleActivationResult> {
  const timeoutMs = input.timeoutMs ?? LOCALE_ACTIVATION_TIMEOUT_MS;
  let next = input.formattingLocale;

  try {
    await activateLocaleWithTimeout(input.catalogLocale, timeoutMs, input.signal, input.setLocale);
  } catch (error) {
    if (input.signal.aborted) return { status: "aborted" };
    input.onWarn?.("Could not load language", input.catalogLocale, error);
    const primaryTimedOut = isLocaleActivationTimeoutError(error);
    if (!input.alreadyStarted) {
      input.onBackstop?.(primaryTimedOut ? "i18n_timeout" : "i18n_fallback");
    }
    if (input.alreadyStarted) return { status: "keep" };
    next = input.defaultLocale;
    if (input.catalogLocale !== input.defaultLocale) {
      try {
        await activateLocaleWithTimeout(
          input.defaultLocale,
          timeoutMs,
          input.signal,
          input.setLocale,
        );
      } catch (fallbackError) {
        if (input.signal.aborted) return { status: "aborted" };
        input.onWarn?.("Could not load fallback language", input.defaultLocale, fallbackError);
        if (!primaryTimedOut && isLocaleActivationTimeoutError(fallbackError)) {
          input.onBackstop?.("i18n_timeout");
        }
      }
    }
  }

  if (input.signal.aborted) return { status: "aborted" };
  return { status: "ready", formattingLocale: next };
}
