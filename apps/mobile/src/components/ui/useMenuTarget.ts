import type { NativeActionEvent } from "@react-native-menu/menu";
import { useInsertionEffect, useLayoutEffect, useRef, useState } from "react";

import type { MenuProps } from "./Menu.types";

/** UIKit may ask for a menu long after touch-down, when the list has already reused the view. */
export function useMenuTarget(
  props: Pick<MenuProps, "resetKey" | "onPressAction">,
  onReset?: () => void,
) {
  const { resetKey, onPressAction } = props;
  const held = useRef<{
    key: string;
    generation: number;
    action: MenuProps["onPressAction"];
  } | null>(null);
  const [generation, setGeneration] = useState(0);
  const onResetRef = useRef(onReset);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Commit the latest native press cleanup before the row's layout effect runs.
  useInsertionEffect(() => {
    onResetRef.current = onReset;
  }, [onReset]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Ignore queued native selections after the trigger leaves the list.
  useLayoutEffect(
    () => () => {
      held.current = null;
    },
    [],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Replacing the touched native view cancels recognition or dismisses its open menu.
  useLayoutEffect(() => {
    if (held.current === null || held.current.key === resetKey) return;
    held.current = null;
    onResetRef.current?.();
    setGeneration((current) => current + 1);
  }, [resetKey]);

  const current = () => {
    const target = held.current;
    return target?.key === resetKey && target?.generation === generation ? target : null;
  };
  return {
    generation,
    remember() {
      if (resetKey !== undefined)
        held.current = { key: resetKey, generation, action: onPressAction };
    },
    // Only a completed tap releases the target. UIKit can send a selection after dismissal.
    clear() {
      if (current() !== null) held.current = null;
    },
    matches: () => resetKey === undefined || current() !== null,
    select(event: NativeActionEvent) {
      if (resetKey === undefined) onPressAction?.(event);
      else current()?.action?.(event);
    },
  };
}
