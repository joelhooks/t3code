import { useGT } from "gt-react-native";

import { tap } from "../../diagnostics/uiTapCounts";
import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { useWorkspaceTabControls } from "./WorkspaceTabsContext";

export function useWorkspaceCompose() {
  const gt = useGT();
  const workspace = useWorkspaceTabControls();
  const { startNewTask } = useAdaptiveWorkspaceLayout();
  if (!workspace) return null;
  return {
    label: gt`New chat`,
    onPress: () => {
      tap("top.compose");
      startNewTask();
    },
  } as const;
}
