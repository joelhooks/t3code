import { use } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { deriveBottomControlInsets } from "../../../lib/reserved-regions";
import { useNativeLayoutMetrics } from "../../../native/native-layout-metrics";
import { NativeWorkspaceModeContext } from "../../../native/v5-workspace-context";
import { WindowHingeContext } from "../../../native/window-hinge-context";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../../layout/adaptive-workspace-context";

export function useScrawlScreenInsets(alignWithContent = false) {
  const safe = useSafeAreaInsets();
  const metrics = useNativeLayoutMetrics();
  const native = use(NativeWorkspaceModeContext);
  const { layout } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const sidebar =
    alignWithContent && native && panes.primarySidebarVisible && layout.usesSplitView
      ? (layout.listPaneWidth ?? 0)
      : 0;
  const hinge =
    use(WindowHingeContext) ??
    metrics?.reservedRegions.find(
      (region) => region.kind === "division" && region.height >= metrics.height / 2,
    );
  const left = Math.max(
    safe.left,
    metrics?.safeArea.left ?? 0,
    sidebar,
    hinge ? hinge.x + hinge.width : 0,
  );
  if (!metrics) return { ...safe, left };
  const safeArea = {
    left,
    right: Math.max(safe.right, metrics.safeArea.right),
    top: Math.max(safe.top, metrics.safeArea.top),
    bottom: Math.max(safe.bottom, metrics.safeArea.bottom),
  };
  // Restrict the window first. The wider pane chosen by default can be left of the hinge.
  const bounds = deriveBottomControlInsets({ ...metrics, safeArea });
  return {
    ...bounds,
    top: safeArea.top,
    bottom: Math.max(safeArea.bottom, bounds.bottom, metrics.bottomBarInset ?? 0),
  };
}
