import { useAtomValue } from "@effect/atom-react";
import {
  buildDecisionInboxQueue,
  decisionItemKey,
  findDecisionQueueItemById,
} from "@t3tools/client-runtime/cartridges";
import { useIsFocused } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useGT } from "gt-react-native";
import { use, useEffect, useState } from "react";
import { Platform, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { inboxVisible, tap } from "../diagnostics/uiTapCounts";
import { EmptyState } from "../../components/ui/EmptyState";
import { dismissKeyboard } from "../../lib/dismissKeyboard";
import { deriveBottomControlInsets, deriveContentSideInsets } from "../../lib/reserved-regions";
import {
  useDeviceType,
  useNativeColumnLayoutMetrics,
  useNativeLayoutMetrics,
} from "../../native/native-layout-metrics";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useQuietThreadShell } from "../../state/entities";
import { useWorkspaceSettledContentWidth } from "../layout/workspace-content-width";
import { useOverflowNavigationMenu } from "../layout/workspace/useOverflowNavigationMenu";
import { useWorkspaceTabControls } from "../layout/workspace/WorkspaceTabsContext";
import { DecisionInboxView } from "./DecisionInboxView";
import {
  clearPendingDecisionInboxDeepLink,
  decisionInbox,
  pendingDecisionInboxDeepLinkAtom,
  setDecisionOpenItemKey,
  setDecisionWaitingExpanded,
  showDecisionInboxToast,
  useDecisionInbox,
  useDecisionInboxTarget,
} from "./decisionInboxStore";
import { useDecisionSideChat } from "./useDecisionSideChat";

const SPLIT_MIN_WIDTH = 600;

export function DecisionInboxScreen() {
  const gt = useGT();
  const isFocused = useIsFocused();
  const tabActivity = use(NativeWorkspaceTabActivityContext);
  const headerOnly = tabActivity?.headerOnly === true;
  const tabActive = tabActivity?.active ?? true;
  const visible = isFocused && tabActive && !headerOnly;

  const { environmentId, home, homeLabel, connected } = useDecisionInboxTarget();
  // A side chat forks Home as it is now, so this screen follows more of it than its identity.
  const homeParent = useQuietThreadShell(home && scopeThreadRef(home.environmentId, home.id));
  const pendingDeepLink = useAtomValue(pendingDecisionInboxDeepLinkAtom);
  const inbox = useDecisionInbox(environmentId, visible);
  const sideChat = useDecisionSideChat({ environmentId, homeParent });
  const workspaceControls = useWorkspaceTabControls();
  const { menu: moreMenu } = useOverflowNavigationMenu();

  const { width: windowWidth } = useWindowDimensions();
  const settledWidth = useWorkspaceSettledContentWidth();
  const columnMetrics = useNativeColumnLayoutMetrics();
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const insets = useSafeAreaInsets();
  const deviceType = useDeviceType();
  const nativeMetrics = useNativeLayoutMetrics();
  const sideInsets = deriveContentSideInsets(nativeMetrics);
  const bottomControlInsets = deriveBottomControlInsets(nativeMetrics);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the native composer keyboard whenever Inbox becomes the visible workspace tab
  useEffect(() => {
    if (visible) {
      inboxVisible();
      dismissKeyboard();
    }
  }, [visible]);

  const columnWidth =
    columnMetrics !== null && columnMetrics.width > 0 ? Math.round(columnMetrics.width) : 0;
  const fallbackWidth =
    deviceType === "duo-folded"
      ? Math.max(0, windowWidth - Math.max(sideInsets.left, sideInsets.right))
      : windowWidth;
  const containerWidth =
    measuredWidth > 0 ? measuredWidth : (settledWidth ?? (columnWidth > 0 ? columnWidth : 0));
  const width = settledWidth ?? (containerWidth > 0 ? containerWidth : fallbackWidth);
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
  const split = width - effectiveInsets.left - effectiveInsets.right >= SPLIT_MIN_WIDTH;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves a pending /inbox/:environmentId/:itemId deep link once the inbox snapshot is ready
  useEffect(() => {
    if (!visible || pendingDeepLink === null) return;
    if (environmentId === null) return;
    if (environmentId !== pendingDeepLink.environmentId) {
      clearPendingDecisionInboxDeepLink(pendingDeepLink.id);
      return;
    }
    if (pendingDeepLink.itemId === null) {
      if (!split) setDecisionOpenItemKey(null);
      clearPendingDecisionInboxDeepLink(pendingDeepLink.id);
      return;
    }

    const queue = buildDecisionInboxQueue(inbox.value?.items ?? []);
    const match = findDecisionQueueItemById(queue, pendingDeepLink.itemId);
    if (match !== null) {
      if (match.section === "waiting") setDecisionWaitingExpanded(true);
      setDecisionOpenItemKey(decisionItemKey(match.item));
      clearPendingDecisionInboxDeepLink(pendingDeepLink.id);
      return;
    }

    if (connected && !inbox.liveLoaded && !pendingDeepLink.refreshed) {
      void decisionInbox.refresh(environmentId);
      return;
    }

    if (inbox.liveLoaded && pendingDeepLink.refreshed) {
      clearPendingDecisionInboxDeepLink(pendingDeepLink.id);
      if (inbox.value !== null && inbox.value.source !== null) {
        showDecisionInboxToast(gt`Decision is no longer waiting`, "default");
      }
    }
  }, [
    connected,
    environmentId,
    gt,
    inbox.liveLoaded,
    inbox.value,
    pendingDeepLink,
    split,
    visible,
  ]);

  if (headerOnly) {
    return null;
  }

  return (
    <View
      className="flex-1 bg-screen"
      onLayout={(event) => {
        const nextWidth = Math.round(event.nativeEvent.layout.width);
        if (nextWidth > 0 && nextWidth !== measuredWidth) setMeasuredWidth(nextWidth);
      }}
    >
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
          key={environmentId}
          environmentId={environmentId}
          homeLabel={homeLabel ?? gt({ context: "fallback label for Home chat" })`Home`}
          inbox={inbox}
          connected={connected}
          width={width}
          insets={effectiveInsets}
          moreMenu={moreMenu}
          startingSideChatItemKey={sideChat.startingItemKey}
          sendingNoteItemKey={sideChat.sendingNoteItemKey}
          onAskHome={(item) => {
            tap("card.ask");
            void sideChat.openOrAsk(item);
          }}
          onSendNote={(item, note) => sideChat.sendNote(item, note)}
        />
      )}
    </View>
  );
}
