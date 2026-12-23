import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  formatStartupError,
  hideStartupSplashSafely,
  reportStartupError,
  StartupErrorBoundary,
} from "./startupRecovery.logic";

describe("startupRecovery", () => {
  it("formats and truncates startup error messages safely", () => {
    const longMessage = `${"a".repeat(300)}\nsecond line`;
    const formatted = formatStartupError(new Error(longMessage));
    expect(formatted.length).toBeLessThanOrEqual(240);
    expect(formatted.endsWith("…")).toBe(true);
    expect(formatStartupError("   ")).toBe("Unknown startup error");
  });

  it("guards Observe reporting, telemetry, and splash hiding against failures", () => {
    const reported: unknown[] = [];
    const telemetryReported: Array<readonly [string, unknown]> = [];
    const boom = new Error("startup crash");

    reportStartupError(
      boom,
      () => ({
        Observe: {
          reportError: (error) => {
            reported.push(error);
          },
        },
      }),
      () => ({
        recordRenderError: (boundary, error) => {
          telemetryReported.push([boundary, error]);
        },
      }),
    );
    expect(reported).toEqual([boom]);
    expect(telemetryReported).toEqual([["startup", boom]]);

    expect(() =>
      reportStartupError(
        boom,
        () => {
          throw new Error("observe unavailable");
        },
        () => {
          throw new Error("telemetry unavailable");
        },
      ),
    ).not.toThrow();

    expect(() =>
      hideStartupSplashSafely(() => {
        throw new Error("splash native error");
      }),
    ).not.toThrow();

    expect(() =>
      hideStartupSplashSafely(() => Promise.reject(new Error("async splash error"))),
    ).not.toThrow();
  });

  it("catches root render errors, reports and hides splash, and recovers on Retry", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    let shouldThrow = true;
    function UnstableApp() {
      if (shouldThrow) {
        throw new Error("root render explosion");
      }
      return <span data-testid="recovered-app">Healthy app</span>;
    }

    const reportError = vi.fn();
    const hideSplash = vi.fn();
    const onRetry = vi.fn();

    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          <StartupErrorBoundary
            reportError={reportError}
            hideSplash={hideSplash}
            onRetry={onRetry}
            renderFallback={({ error, onRetry: retry }) => (
              <div data-testid="fallback">
                <span>{formatStartupError(error)}</span>
                <button type="button" onClick={retry}>
                  Retry
                </button>
              </div>
            )}
          >
            <UnstableApp />
          </StartupErrorBoundary>,
        );
      });

      expect(reportError).toHaveBeenCalledTimes(1);
      expect(hideSplash).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[data-testid="fallback"]')?.textContent).toContain(
        "root render explosion",
      );

      shouldThrow = false;
      const retryButton = container.querySelector("button");
      expect(retryButton?.textContent).toBe("Retry");

      await act(async () => {
        retryButton?.click();
      });

      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[data-testid="recovered-app"]')?.textContent).toBe(
        "Healthy app",
      );
    } finally {
      await act(async () => root.unmount());
    }
  });
});
