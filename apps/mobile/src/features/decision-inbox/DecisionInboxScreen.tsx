import { useIsFocused } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { use, useEffect, useState } from "react";
import { Platform, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { EmptyState } from "../../components/ui/EmptyState";
import { dismissKeyboard } from "../../lib/dismissKeyboard";
import { deriveBottomControlInsets, deriveContentSideInsets } from "../../lib/reserved-regions";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { useDeviceType, useNativeLayoutMetrics } from "../../native/native-layout-metrics";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useWorkspaceSettledContentWidth } from "../layout/workspace-content-width";
import { useOverflowNavigationMenu } from "../layout/workspace/useOverflowNavigationMenu";
import { useWorkspaceTabControls } from "../layout/workspace/WorkspaceTabsContext";
import { DecisionInboxView } from "./DecisionInboxView";
import { useDecisionInbox, useDecisionInboxTarget } from "./decisionInboxStore";
import { useDecisionSideChat } from "./useDecisionSideChat";

export function DecisionInboxScreen() {
  const gt = useGT();
  const isFocused = useIsFocused();
  const tabActivity = use(NativeWorkspaceTabActivityContext);
  const headerOnly = tabActivity?.headerOnly === true;
  const tabActive = tabActivity?.active ?? true;
  const visible = isFocused && tabActive && !headerOnly;

  const { environmentId, homeParent, homeLabel, connected } = useDecisionInboxTarget();
  const inbox = useDecisionInbox(environmentId, visible);
  const sideChat = useDecisionSideChat({ environmentId, homeParent });
  const workspaceControls = useWorkspaceTabControls();
  const { menu: moreMenu } = useOverflowNavigationMenu();

  const { width: windowWidth } = useWindowDimensions();
  const settledWidth = useWorkspaceSettledContentWidth();
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const insets = useSafeAreaInsets();
  const deviceType = useDeviceType();
  const nativeMetrics = useNativeLayoutMetrics();
  const sideInsets = deriveContentSideInsets(nativeMetrics);
  const bottomControlInsets = deriveBottomControlInsets(nativeMetrics);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the native composer keyboard whenever Inbox becomes the visible workspace tab
  useEffect(() => {
    if (visible) dismissKeyboard();
  }, [visible]);

  if (headerOnly) {
    return <NativeStackScreenOptions options={{ headerShown: false }} />;
  }

  const width = settledWidth ?? (measuredWidth > 0 ? measuredWidth : windowWidth);
  const containerWidth = measuredWidth > 0 ? measuredWidth : (settledWidth ?? 0);
  const rawLeft = Math.max(insets.left, sideInsets.left);
  const rawRight = Math.max(insets.right, sideInsets.right);
  // On iOS Folded Duo, the native tab container already excludes the vertical rail edge while
  // window safe-area metrics still report it; subtract what the container already claimed.
  const railShortfall =
    Platform.OS === "ios" && nativeMetrics !== null
      ? containerWidth > 0
        ? Math.max(0, nativeMetrics.width - containerWidth)
        : deviceType === "duo-folded"
          ? Math.max(rawLeft, rawRight)
          : 0
      : 0;
  const effectiveInsets = {
    top:
      Platform.OS === "ios" ? Math.max(insets.top, nativeMetrics?.safeArea.top ?? 0) : insets.top,
    left:
      nativeMetrics?.verticalBarEdge === "left"
        ? Math.max(0, rawLeft - railShortfall)
        : nativeMetrics?.verticalBarEdge === "right"
          ? 0
          : rawLeft,
    right:
      nativeMetrics?.verticalBarEdge === "right"
        ? Math.max(0, rawRight - railShortfall)
        : nativeMetrics?.verticalBarEdge === "left"
          ? 0
          : rawRight,
    bottom: Math.max(
      insets.bottom,
      bottomControlInsets.bottom,
      workspaceControls?.bottomClearance ?? 0,
    ),
  };

  return (
    <View
      className="flex-1 bg-screen"
      onLayout={(event) => {
        const nextWidth = Math.round(event.nativeEvent.layout.width);
        if (nextWidth > 0 && nextWidth !== measuredWidth) setMeasuredWidth(nextWidth);
      }}
    >
      <NativeStackScreenOptions options={{ headerShown: false }} />
      {environmentId === null ? (
        <View
          className="flex-1 justify-center"
          style={{
            paddingTop: effectiveInsets.top,
            paddingLeft: effectiveInsets.left,
            paddingRight: effectiveInsets.right,
            paddingBottom: effectiveInsets.bottom,
          }}
        >
          <EmptyState
            variant="plain"
            title={gt`No environment connected`}
            detail={gt`Connect an environment to view waiting decisions.`}
          />
        </View>
      ) : (
        <DecisionInboxView
          environmentId={environmentId}
          homeLabel={homeLabel ?? gt({ context: "fallback label for Home chat" })`Home`}
          inbox={inbox}
          connected={connected}
          width={width}
          insets={effectiveInsets}
          moreMenu={moreMenu}
          startingSideChatItemKey={sideChat.startingItemKey}
          onAskHome={(item) => void sideChat.openOrAsk(item)}
        />
      )}
    </View>
  );
}
