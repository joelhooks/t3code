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
    action: MenuProps["onPressAction"];
    closed: boolean;
  } | null>(null);
  const [generation, setGeneration] = useState(0);
  const mounted = useRef<{ generation: number; key: string | undefined } | null>(null);
  const onResetRef = useRef(onReset);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Commit the latest native press cleanup before the row's layout effect runs.
  useInsertionEffect(() => {
    onResetRef.current = onReset;
  }, [onReset]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Only the mounted native trigger may start a menu without a touch.
  useLayoutEffect(() => {
    mounted.current = { generation, key: resetKey };
    return () => {
      mounted.current = null;
    };
  }, [generation, resetKey]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Replacing the touched native view cancels recognition or dismisses its open menu.
  useLayoutEffect(() => {
    if (held.current === null || held.current.key === resetKey) return;
    mounted.current = null;
    held.current = null;
    onResetRef.current?.();
    setGeneration((current) => current + 1);
  }, [resetKey]);

  const active = () =>
    mounted.current?.generation === generation && mounted.current.key === resetKey;
  const remember = () => {
    if (!active()) return false;
    if (resetKey !== undefined) {
      held.current = { key: resetKey, action: onPressAction, closed: false };
    }
    return true;
  };
  return {
    generation,
    remember,
    begin() {
      if (!active()) return false;
      // Secondary clicks and accessibility actions can arrive without touch-down.
      if (held.current === null || held.current.closed) return remember();
      return resetKey === undefined || held.current.key === resetKey;
    },
    // UIKit can deliver a selection after dismissal. Keep this action until the next opening.
    close() {
      if (!active()) return false;
      if (held.current !== null) held.current.closed = true;
      return true;
    },
    clear() {
      if (active()) held.current = null;
    },
    select(event: NativeActionEvent) {
      if (!active()) return;
      if (resetKey === undefined) onPressAction?.(event);
      else if (held.current?.key === resetKey) held.current.action?.(event);
    },
  };
}
