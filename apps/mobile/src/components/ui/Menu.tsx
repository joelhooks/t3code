import { MenuView } from "@react-native-menu/menu";
import {
  cloneElement,
  isValidElement,
  useCallback,
  useMemo,
  useRef,
  type ComponentProps,
  type ReactElement,
} from "react";
import type { ColorValue, PressableProps } from "react-native";
import { withUniwind } from "uniwind";
import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { withMenuActionIconColors } from "../../lib/menu-action-colors";
import { perfProbe } from "../../features/development/perf-probe-hooks";
import type { MenuProps } from "./Menu.types";
import { useMenuTarget } from "./useMenuTarget";

const ThemedMenuView = withUniwind(
  function NativeMenuView({
    iconColor,
    destructiveIconColor,
    ...props
  }: ComponentProps<typeof MenuView> & {
    readonly iconColor?: ColorValue;
    readonly destructiveIconColor?: ColorValue;
  }) {
    const actions = useMemo(
      () =>
        withMenuActionIconColors(props.actions, {
          icon: iconColor,
          destructiveIcon: destructiveIconColor,
        }),
      [props.actions, iconColor, destructiveIconColor],
    );
    return <MenuView {...props} actions={actions} />;
  },
  {
    iconColor: { fromClassName: "iconColorClassName", styleProperty: "accentColor" },
    destructiveIconColor: {
      fromClassName: "destructiveIconColorClassName",
      styleProperty: "accentColor",
    },
  },
);

export function Menu(props: MenuProps) {
  const { themeAppearance } = useAppearancePreferences();
  const isDarkMode = themeAppearance === "dark";
  const menuPress = useRef({ isPreparing: false, isOpen: false, suppressPress: false });
  const pendingPress = useRef<(() => void) | null>(null);

  const resetPress = useCallback(() => {
    pendingPress.current = null;
    menuPress.current = { isPreparing: false, isOpen: false, suppressPress: true };
  }, []);
  const target = useMenuTarget(props, resetPress);
  const { className: _className, resetKey, ...menuProps } = props;
  let children = menuProps.children;
  if (props.shouldOpenOnLongPress && isValidElement(children)) {
    const child = children as ReactElement<Pick<PressableProps, "onTouchStart" | "onPress">>;
    /* oxlint-disable react/refs -- Cloning the trigger installs event callbacks; the refs are accessed when those callbacks run. */
    children = cloneElement(child, {
      onTouchStart: (event) => {
        if (!menuPress.current.isOpen) target.remember();
        // onPressIn can repeat within one gesture when a finger leaves and re-enters the row.
        menuPress.current.isPreparing = false;
        menuPress.current.suppressPress = menuPress.current.isOpen;
        pendingPress.current = null;
        child.props.onTouchStart?.(event);
      },
      onPress: (event) => {
        // Accessibility clicks lack touch identifiers and must ignore previous touch cancellation.
        const isTouch = typeof event.nativeEvent.identifier === "number";
        if (isTouch ? menuPress.current.suppressPress : menuPress.current.isOpen) {
          return;
        }
        if (isTouch && menuPress.current.isPreparing) {
          // A release can precede native display; let UIKit's display/cancel callback decide its outcome.
          event.persist();
          pendingPress.current = () => child.props.onPress?.(event);
          return;
        }
        if (child.props.onPress) {
          child.props.onPress(event);
          if (isTouch && !menuPress.current.isOpen) target.clear();
        }
      },
    });
    /* oxlint-enable react/refs */
    menuProps.onMenuInteractionStart = () => {
      if (!target.begin()) return;
      menuPress.current.isPreparing = true;
      props.onMenuInteractionStart?.();
    };
    menuProps.onOpenMenu = () => {
      if (!target.begin()) return;
      menuPress.current.isPreparing = false;
      menuPress.current.isOpen = true;
      menuPress.current.suppressPress = true;
      pendingPress.current = null;
      props.onOpenMenu?.();
    };
    menuProps.onCloseMenu = () => {
      if (!target.close()) return;
      menuPress.current.isPreparing = false;
      menuPress.current.isOpen = false;
      // Keep cancellation through finger-up even if the menu dismisses first.
      const press = pendingPress.current;
      pendingPress.current = null;
      props.onCloseMenu?.();
      if (!menuPress.current.suppressPress) {
        press?.();
      }
    };
  } else if (resetKey !== undefined) {
    menuProps.onMenuInteractionStart = () => {
      if (!target.remember()) return;
      props.onMenuInteractionStart?.();
    };
    menuProps.onOpenMenu = () => {
      if (!target.begin()) return;
      menuPress.current.isOpen = true;
      props.onOpenMenu?.();
    };
    menuProps.onCloseMenu = () => {
      if (!target.close()) return;
      menuPress.current.isOpen = false;
      props.onCloseMenu?.();
    };
  }
  if (props.onPressAction && (perfProbe || resetKey !== undefined)) {
    menuProps.onPressAction = (event) => {
      perfProbe?.menuAction();
      target.select(event);
    };
  }
  return (
    <ThemedMenuView
      key={target.generation}
      {...menuProps}
      iconColorClassName="accent-icon"
      destructiveIconColorClassName="accent-danger-foreground"
      themeVariant={isDarkMode ? "dark" : "light"}
    >
      {children}
    </ThemedMenuView>
  );
}
