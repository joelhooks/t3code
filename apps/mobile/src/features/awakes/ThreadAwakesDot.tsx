import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import { use } from "react";
import { View } from "react-native";

import { usePaneRole } from "../../components/ui/Pane";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { useAccentPalette } from "../settings/appearance/useAccentPalette";
import { threadAwakesMarkAtom } from "./awakesStore";

const SIZE = 5;
const NO_AWAKES = Atom.make(null);

/** Marks a thread with a watch or a waiting wake, in the side padding so nothing in the row moves. */
export function ThreadAwakesDot(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly lineHeight: number;
}) {
  const palette = useAccentPalette();
  const focused = useIsFocused();
  // Every workspace tab keeps its list, and all of them share the Home route's focus.
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  // The sidebar's route stays unfocused under the page beside it.
  const inSidebar = usePaneRole() === "sidebar";
  const visible = tabActive && (inSidebar || focused);
  const mark = useAtomValue(visible ? threadAwakesMarkAtom(threadKey(props)) : NO_AWAKES);
  if (mark === null) return null;
  return (
    <View
      pointerEvents="none"
      className="absolute rounded-full"
      style={{
        width: SIZE,
        height: SIZE,
        left: -(SIZE + 3),
        top: (props.lineHeight - SIZE) / 2,
        backgroundColor: mark === "waiting" ? palette.urgent : palette.info,
      }}
    />
  );
}
