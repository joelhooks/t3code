import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import { Atom } from "effect/reactivity";
import { View } from "react-native";

import { usePaneRole } from "../../components/ui/Pane";
import { useAccentPalette } from "../settings/appearance/useAccentPalette";
import { threadHasActiveAwakesAtom } from "./awakesStore";

const SIZE = 5;
const NO_AWAKES = Atom.make(false);

/** Marks a thread with an active watch, in the row's side padding so nothing in the row moves. */
export function ThreadAwakesDot(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly lineHeight: number;
}) {
  const palette = useAccentPalette();
  const focused = useIsFocused();
  // The sidebar's route stays unfocused under the page beside it.
  const visible = usePaneRole() === "sidebar" || focused;
  const active = useAtomValue(visible ? threadHasActiveAwakesAtom(threadKey(props)) : NO_AWAKES);
  if (!active) return null;
  return (
    <View
      pointerEvents="none"
      className="absolute rounded-full"
      style={{
        width: SIZE,
        height: SIZE,
        left: -(SIZE + 3),
        top: (props.lineHeight - SIZE) / 2,
        backgroundColor: palette.info,
      }}
    />
  );
}
