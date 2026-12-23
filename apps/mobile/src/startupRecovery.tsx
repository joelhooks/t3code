import * as SplashScreen from "expo-splash-screen";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import {
  formatStartupError,
  hideStartupSplashSafely,
  reportStartupError,
  StartupErrorBoundary,
} from "./startupRecovery.logic";

export { reportStartupError };

export function hideLaunchSplashSafely(): void {
  hideStartupSplashSafely(SplashScreen.hide);
}

export interface StartupRecoveryViewProps {
  readonly title?: string;
  readonly error: unknown;
  readonly onRetry: () => void;
}

export function StartupRecoveryView(props: StartupRecoveryViewProps) {
  const title = props.title ?? "Something went wrong";
  const message = formatStartupError(props.error);

  return (
    <View style={styles.container}>
      <View style={styles.card}>
        <Text accessibilityRole="header" style={styles.title}>
          {title}
        </Text>
        <View style={styles.messageBox}>
          <Text selectable style={styles.message}>
            {message}
          </Text>
        </View>
        <Pressable accessibilityRole="button" onPress={props.onRetry} style={styles.retryButton}>
          {/* oxlint-disable-next-line t3code/no-untranslated-copy -- pre-i18n recovery UI rendered when GTProvider is unavailable */}
          <Text style={styles.retryLabel}>Retry</Text>
        </Pressable>
      </View>
    </View>
  );
}

export interface RootStartupErrorBoundaryProps {
  readonly children: ReactNode;
  readonly onRetry?: () => void;
}

export function RootStartupErrorBoundary(props: RootStartupErrorBoundaryProps) {
  return (
    <StartupErrorBoundary
      hideSplash={hideLaunchSplashSafely}
      reportError={reportStartupError}
      onRetry={props.onRetry}
      renderFallback={({ error, onRetry }) => (
        <StartupRecoveryView error={error} onRetry={onRetry} />
      )}
    >
      {props.children}
    </StartupErrorBoundary>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: "#0B0D12",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 24,
    paddingVertical: 32,
  },
  card: {
    width: "100%",
    maxWidth: 360,
    alignItems: "center",
    gap: 16,
  },
  title: {
    color: "#F4F6FA",
    fontSize: 20,
    fontWeight: "600",
    textAlign: "center",
  },
  messageBox: {
    width: "100%",
    backgroundColor: "#141821",
    borderColor: "#252B38",
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  message: {
    color: "#C4CBD8",
    fontSize: 13,
    lineHeight: 18,
    textAlign: "center",
  },
  retryButton: {
    minHeight: 44,
    minWidth: 140,
    paddingHorizontal: 24,
    paddingVertical: 12,
    borderRadius: 10,
    backgroundColor: "#F4F6FA",
    alignItems: "center",
    justifyContent: "center",
  },
  retryLabel: {
    color: "#0B0D12",
    fontSize: 15,
    fontWeight: "600",
  },
});
