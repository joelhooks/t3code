import { describe, expect, it, vi } from "vite-plus/test";

import { activateLocaleSelection, LOCALE_ACTIVATION_TIMEOUT_MS } from "./I18nProvider.logic";

describe("activateLocaleSelection", () => {
  it("falls back to defaultLocale when both requested and default setLocale reject", async () => {
    const calls: string[] = [];
    const warnings: Array<readonly [string, string]> = [];
    const backstops: string[] = [];
    const controller = new AbortController();

    const result = await activateLocaleSelection({
      catalogLocale: "es",
      formattingLocale: "es-ES",
      defaultLocale: "en",
      alreadyStarted: false,
      signal: controller.signal,
      setLocale: async (locale) => {
        calls.push(locale);
        throw new Error(`failed to load ${locale}`);
      },
      onWarn: (message, locale) => {
        warnings.push([message, locale]);
      },
      onBackstop: (trigger) => {
        backstops.push(trigger);
      },
    });

    expect(calls).toEqual(["es", "en"]);
    expect(warnings).toEqual([
      ["Could not load language", "es"],
      ["Could not load fallback language", "en"],
    ]);
    expect(backstops).toEqual(["i18n_fallback"]);
    expect(result).toEqual({ status: "ready", formattingLocale: "en" });
  });

  it("unblocks with defaultLocale when both requested and default setLocale time out", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const warnings: Array<readonly [string, string]> = [];
    const backstops: string[] = [];
    const controller = new AbortController();

    try {
      const pending = activateLocaleSelection({
        catalogLocale: "es",
        formattingLocale: "es-ES",
        defaultLocale: "en",
        alreadyStarted: false,
        signal: controller.signal,
        setLocale: (locale) => {
          calls.push(locale);
          return new Promise<void>(() => {});
        },
        onWarn: (message, locale) => {
          warnings.push([message, locale]);
        },
        onBackstop: (trigger) => {
          backstops.push(trigger);
        },
      });

      await vi.advanceTimersByTimeAsync(LOCALE_ACTIVATION_TIMEOUT_MS);
      expect(calls).toEqual(["es", "en"]);

      await vi.advanceTimersByTimeAsync(LOCALE_ACTIVATION_TIMEOUT_MS);
      const result = await pending;

      expect(warnings).toEqual([
        ["Could not load language", "es"],
        ["Could not load fallback language", "en"],
      ]);
      expect(backstops).toEqual(["i18n_timeout"]);
      expect(result).toEqual({ status: "ready", formattingLocale: "en" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry defaultLocale twice when catalogLocale is already defaultLocale", async () => {
    const calls: string[] = [];
    const controller = new AbortController();

    const result = await activateLocaleSelection({
      catalogLocale: "en",
      formattingLocale: "en-US",
      defaultLocale: "en",
      alreadyStarted: false,
      signal: controller.signal,
      setLocale: async (locale) => {
        calls.push(locale);
        throw new Error("default catalog failed");
      },
    });

    expect(calls).toEqual(["en"]);
    expect(result).toEqual({ status: "ready", formattingLocale: "en" });
  });

  it("keeps the active locale when a post-startup language change fails", async () => {
    const calls: string[] = [];
    const controller = new AbortController();

    const result = await activateLocaleSelection({
      catalogLocale: "ja",
      formattingLocale: "ja-JP",
      defaultLocale: "en",
      alreadyStarted: true,
      signal: controller.signal,
      setLocale: async (locale) => {
        calls.push(locale);
        throw new Error("catalog missing");
      },
    });

    expect(calls).toEqual(["ja"]);
    expect(result).toEqual({ status: "keep" });
  });
});
