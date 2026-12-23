import { Component, type ReactNode } from "react";

const MAX_ERROR_MESSAGE_LENGTH = 240;

export type ObserveModuleLike = {
  readonly Observe?: {
    readonly reportError?: (error: unknown) => void;
  };
};

export type StartupTelemetryModuleLike = {
  readonly recordRenderError?: (boundary: "startup", error: unknown) => void;
};

function defaultLoadObserve(): ObserveModuleLike {
  return require("expo-observe") as ObserveModuleLike;
}

function defaultLoadStartupTelemetry(): StartupTelemetryModuleLike {
  return require("@t3tools/client-runtime/cartridges") as StartupTelemetryModuleLike;
}

export function reportStartupError(
  error: unknown,
  loadObserve: () => ObserveModuleLike = defaultLoadObserve,
  loadTelemetry: () => StartupTelemetryModuleLike = defaultLoadStartupTelemetry,
): void {
  try {
    loadObserve().Observe?.reportError?.(error);
  } catch {
    // Crash reporting must never break startup recovery.
  }
  try {
    loadTelemetry().recordRenderError?.("startup", error);
  } catch {
    // Usage telemetry must never break startup recovery.
  }
}

export function hideStartupSplashSafely(hideSplash: () => void | Promise<void>): void {
  try {
    void Promise.resolve(hideSplash()).catch(() => {});
  } catch {
    // Native splash may already be hidden or unavailable.
  }
}

export function formatStartupError(error: unknown): string {
  let raw: string;
  try {
    if (error instanceof Error) {
      raw = error.message.trim() || error.name || "Unknown startup error";
    } else if (typeof error === "string") {
      raw = error.trim() || "Unknown startup error";
    } else {
      raw = String(error);
    }
  } catch {
    raw = "Unknown startup error";
  }

  const singleLine = raw.replace(/\s+/g, " ").trim() || "Unknown startup error";
  if (singleLine.length <= MAX_ERROR_MESSAGE_LENGTH) return singleLine;
  const cut = MAX_ERROR_MESSAGE_LENGTH - 1;
  const code = singleLine.charCodeAt(cut - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? cut - 1 : cut;
  return `${singleLine.slice(0, end).trimEnd()}…`;
}

export interface StartupErrorBoundaryProps {
  readonly children: ReactNode;
  readonly renderFallback: (props: {
    readonly error: unknown;
    readonly onRetry: () => void;
  }) => ReactNode;
  readonly onRetry?: () => void;
  readonly reportError?: (error: unknown) => void;
  readonly hideSplash: () => void;
}

interface StartupErrorBoundaryState {
  readonly failed: boolean;
  readonly error: unknown;
}

export class StartupErrorBoundary extends Component<
  StartupErrorBoundaryProps,
  StartupErrorBoundaryState
> {
  override state: StartupErrorBoundaryState = {
    failed: false,
    error: null,
  };

  static getDerivedStateFromError(error: unknown): StartupErrorBoundaryState {
    return { failed: true, error };
  }

  override componentDidCatch(error: unknown): void {
    const report = this.props.reportError ?? reportStartupError;
    report(error);
    this.props.hideSplash();
  }

  private readonly handleRetry = () => {
    this.setState({ failed: false, error: null });
    this.props.onRetry?.();
  };

  override render() {
    if (!this.state.failed) return this.props.children;
    return this.props.renderFallback({
      error: this.state.error,
      onRetry: this.handleRetry,
    });
  }
}
