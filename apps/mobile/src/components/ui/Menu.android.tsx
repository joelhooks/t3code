import * as Haptics from "expo-haptics";
import { cloneElement, isValidElement, type ReactElement } from "react";
import type { PressableProps } from "react-native";

import { isHeldPress } from "../../lib/heldPress";
import { AndroidAnchoredMenu } from "./AndroidAnchoredMenu.android";
import type { MenuProps } from "./Menu.types";
import { useMenuTarget } from "./useMenuTarget";

export function Menu(props: MenuProps) {
  const target = useMenuTarget(props);
  if (props.shouldOpenOnLongPress && isValidElement(props.children)) {
    const child = props.children as ReactElement<
      Pick<PressableProps, "android_disableSound" | "onLongPress" | "onPress" | "onTouchStart">
    >;
    return (
      <AndroidAnchoredMenu
        key={target.generation}
        actions={props.actions}
        resetKey={props.resetKey}
        className={props.className}
        title={props.title}
        style={props.style}
        onPressAction={target.select}
        onCloseMenu={target.close}
      >
        {(open) => {
          const { onPress } = child.props;
          const openFromHold = () => {
            if (!target.begin()) return;
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
            open();
          };
          return cloneElement(child, {
            // A child without a press of its own stays silent when tapped.
            android_disableSound: onPress ? child.props.android_disableSound : true,
            onTouchStart: (event) => {
              target.remember();
              child.props.onTouchStart?.(event);
            },
            onLongPress: openFromHold,
            onPress: (event) => {
              if (isHeldPress(event)) openFromHold();
              else if (onPress) {
                onPress(event);
                target.clear();
              }
            },
          });
        }}
      </AndroidAnchoredMenu>
    );
  }
  return (
    <AndroidAnchoredMenu
      actions={props.actions}
      resetKey={props.resetKey}
      accessibilityLabel={props.accessibilityLabel}
      className={props.className}
      title={props.title}
      style={props.style}
      onPressAction={props.onPressAction}
    >
      {props.children}
    </AndroidAnchoredMenu>
  );
}
