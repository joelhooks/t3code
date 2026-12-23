// Must stay first: the render counter and behavior probe wrap the DevTools hook before any React commit.
import "./src/features/development/render-counter-entry";
import "./src/features/development/behavior-probe-entry";
// Crash reporting loads preferences, which can load GT and capture Hermes's Intl constructors.
import "./src/i18n/intl-polyfills";
import "./src/features/files/text-decoder-polyfill";
import "./src/i18n/initializeI18n";
// Record errors thrown while the rest of the app loads.
import "./src/features/observability/observe";
// Pin the splash screen and start storage/connection startup before evaluating App's UI graph.
import { waitForEarlyStartup } from "./src/startup";
import {
  hideLaunchSplashSafely,
  reportStartupError,
  RootStartupErrorBoundary,
  StartupRecoveryView,
} from "./src/startupRecovery";
import { registerRootComponent } from "expo";
import { createElement, useEffect, useState, type ComponentType } from "react";
import { LogBox } from "react-native";

if (process.env.EXPO_PUBLIC_SHOWCASE === "1") {
  LogBox.ignoreAllLogs();
}

let loadedApp: ComponentType | null = null;
let loadAppPromise: Promise<ComponentType> | null = null;

function loadApp(): ComponentType {
  if (loadedApp !== null) return loadedApp;
  require("react-native-gesture-handler");
  const { featureFlags } = require("react-native-screens") as typeof import("react-native-screens");
  // Enables iOS FormSheet sizing for nested native stacks in non-fitToContents sheets.
  featureFlags.experiment.synchronousScreenUpdatesEnabled = true;
  loadedApp = (require("./src/App") as typeof import("./src/App")).default;
  return loadedApp;
}

function startAppLoad(): Promise<ComponentType> {
  loadAppPromise ??= Promise.resolve()
    .then(() => waitForEarlyStartup())
    .then(loadApp);
  return loadAppPromise;
}

void startAppLoad().catch(() => {});

interface LoadFailure {
  readonly error: unknown;
}

function LaunchRoot() {
  const [App, setApp] = useState<ComponentType | null>(() => loadedApp);
  const [loadFailure, setLoadFailure] = useState<LoadFailure | null>(null);

  useEffect(() => {
    if (App !== null || loadFailure !== null) return;
    let active = true;
    void startAppLoad().then(
      (resolved) => {
        if (!active) return;
        setApp(() => resolved);
      },
      (error: unknown) => {
        if (!active) return;
        reportStartupError(error);
        hideLaunchSplashSafely();
        setLoadFailure({ error });
      },
    );
    return () => {
      active = false;
    };
  }, [App, loadFailure]);

  const handleRetryLoad = () => {
    loadAppPromise = null;
    setLoadFailure(null);
  };

  if (loadFailure !== null) {
    return createElement(StartupRecoveryView, {
      title: "Unable to start app",
      error: loadFailure.error,
      onRetry: handleRetryLoad,
    });
  }

  return App === null ? null : createElement(RootStartupErrorBoundary, null, createElement(App));
}

registerRootComponent(LaunchRoot);
