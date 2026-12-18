import type { NavigationState } from "@react-navigation/native";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { BackHandler, Pressable, View, type ViewInstance } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import { KeyboardController, useKeyboardState } from "react-native-keyboard-controller";
import Animated, { clamp, useAnimatedStyle, useSharedValue } from "react-native-reanimated";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText } from "../../../components/ui/AppText";
import { isAppActive, useAppForeground } from "../../../lib/appState";
import { useStableCallback } from "../../../lib/useStableCallback";
import { workspaceRoutesOf } from "../../layout/workspace-overlay-routes";
import { captureScrawlScreen, type ScrawlCapture } from "./ScrawlCanvas";
import { ScrawlDestination } from "./ScrawlDestination";
import { ScrawlMaskContext } from "./ScrawlPrivacy";
import { ScrawlScreenSession } from "./ScrawlScreenSession";
import { matchesScrawlOrigin } from "./scrawlWorkspaceRoute";
import { useScrawlLocation } from "./useScrawlLocation";
import { useScrawlScreenInsets } from "./useScrawlScreenInsets";

type Target = { readonly key: string; readonly origin: ScopedThreadRef | null };
type Request = {
  readonly target: Target;
  readonly key: string;
  readonly resolve: (image: ScrawlCapture) => void;
  readonly reject: (error: unknown) => void;
};

function ScrawlLauncher(props: {
  readonly visible: boolean;
  readonly notice: string | null;
  readonly onDismiss: () => void;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const bounds = useScrawlScreenInsets();
  const travel = useSharedValue(0);
  const fraction = useSharedValue(0.64);
  const initial = useSharedValue(0);
  const drag = usePanGesture({
    activeOffsetY: [-6, 6],
    onBegin: () => initial.set(fraction.value),
    onUpdate: ({ translationY }) => {
      if (travel.value > 0) fraction.set(clamp(initial.value + translationY / travel.value, 0, 1));
    },
  });
  const position = useAnimatedStyle(() => ({
    transform: [{ translateY: travel.value * fraction.value }],
  }));
  if (!props.visible) return null;
  return (
    <View
      pointerEvents="box-none"
      className="absolute"
      style={{
        left: bounds.left + 10,
        right: bounds.right + 8,
        top: bounds.top + 60,
        bottom: bounds.bottom + 112,
      }}
      onLayout={({ nativeEvent }) => travel.set(Math.max(0, nativeEvent.layout.height - 46))}
    >
      <Animated.View
        pointerEvents="box-none"
        className="flex-row items-center justify-end gap-2"
        style={position}
      >
        {props.notice ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={props.notice}
            accessibilityHint={gt`Dismiss`}
            className="min-h-[44px] shrink justify-center rounded-2xl border border-border bg-card px-3 py-2"
            onPress={props.onDismiss}
          >
            <AppText accessibilityRole="alert" className="text-sm">
              {props.notice}
            </AppText>
          </Pressable>
        ) : null}
        <GestureDetector gesture={drag}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Open Markup`}
            accessibilityHint={gt`Freeze this view to draw. Tap the mic to record. Review before sending.`}
            accessibilityActions={[
              { name: "up", label: gt`Move controls to top` },
              { name: "down", label: gt`Move controls to bottom` },
            ]}
            onAccessibilityAction={({ nativeEvent }) =>
              fraction.set(nativeEvent.actionName === "up" ? 0 : 1)
            }
            onPress={props.onPress}
            className="min-h-[46px] min-w-[46px] items-center justify-center rounded-2xl border border-border bg-card px-2 py-1 shadow-md shadow-black/10 active:opacity-60"
          >
            <SymbolView name="pencil" size={18} tintColorClassName="accent-foreground" />
            <AppText className="text-xs font-t3-medium">
              {gt({ context: "drawing and narration tool" })`Markup`}
            </AppText>
          </Pressable>
        </GestureDetector>
      </Animated.View>
    </View>
  );
}

export function ScrawlWorkspace(props: {
  readonly children: ReactNode;
  readonly state: NavigationState;
}) {
  const gt = useGT();
  const { state } = props;
  const { overlays } = workspaceRoutesOf(state.routes.slice(0, state.index + 1));
  const current = useScrawlLocation(overlays.length ? undefined : state.routes[state.index]);
  const foreground = useAppForeground();
  const keyboard = useKeyboardState((value) => value.isVisible);
  const location = foreground && !keyboard ? current : null;
  const [target, setTarget] = useState<Target | null>(null);
  const [request, setRequest] = useState<Request | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const view = useRef<ViewInstance>(null);
  const size = useRef({ width: 0, height: 0 });
  const allowed = target?.origin
    ? matchesScrawlOrigin(location, target.origin)
    : location && target?.key === location.key;

  if (target && !allowed) {
    setTarget(null);
    if (target.origin) setNotice(gt`Markup cancelled`);
  }

  const close = (sent: boolean | null) => {
    setRequest(null);
    setTarget(null);
    if (sent !== null) setNotice(sent ? gt`Markup sent` : gt`Markup discarded`);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- intercept Android back only while the destination picker is open
  useLayoutEffect(() => {
    if (!target || target.origin) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      setTarget(null);
      return true;
    });
    return () => subscription.remove();
  }, [target]);

  const capture = useStableCallback(async () => {
    if (
      !target?.origin ||
      !location ||
      request ||
      !allowed ||
      !isAppActive() ||
      KeyboardController.isVisible()
    )
      throw new Error("Screen unavailable");
    const { promise, resolve, reject } = Promise.withResolvers<ScrawlCapture>();
    const pending = { target, key: location.key, resolve, reject };
    setRequest(pending);
    return promise.finally(() => {
      setRequest((current) => (current === pending ? null : current));
    });
  });

  const valid =
    !!request && request.target === target && location?.key === request.key && !!allowed;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- commit opaque masks before the native snapshot and reject any route or layout change during capture
  useLayoutEffect(() => {
    if (!request) return;
    if (!valid) {
      request.reject(new Error("Screen changed"));
      return;
    }
    const node = view.current;
    const measured = size.current;
    let cancelled = false;
    const stale = () =>
      cancelled ||
      node !== view.current ||
      measured !== size.current ||
      !isAppActive() ||
      KeyboardController.isVisible();
    const frame = requestAnimationFrame(() => {
      const shot =
        node && !stale()
          ? captureScrawlScreen(node, measured, stale)
          : Promise.reject<ScrawlCapture>(new Error("Screen changed"));
      void shot.then(request.resolve, request.reject);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      request.reject(new Error("Screen changed"));
    };
  }, [request, valid]);

  const start = () => {
    if (!location || !isAppActive() || KeyboardController.isVisible()) return;
    setNotice(null);
    setTarget({ key: location.key, origin: location.thread });
  };

  return (
    <View className="flex-1">
      <View
        className="flex-1"
        collapsable={false}
        ref={view}
        onLayout={({ nativeEvent: { layout } }) => {
          if (layout.width !== size.current.width || layout.height !== size.current.height)
            size.current = { width: layout.width, height: layout.height };
        }}
        pointerEvents={request ? "none" : "auto"}
      >
        <ScrawlMaskContext value={!!request}>{props.children}</ScrawlMaskContext>
      </View>
      {target && location && allowed ? (
        target.origin ? (
          <ScrawlScreenSession origin={target.origin} capture={capture} onClose={close} />
        ) : (
          <ScrawlDestination
            environmentId={location.environmentId}
            onChoose={(origin) => setTarget({ key: location.key, origin })}
            onCancel={() => close(null)}
          />
        )
      ) : null}
      <ScrawlLauncher
        visible={!!location && !target}
        notice={notice}
        onDismiss={() => setNotice(null)}
        onPress={start}
      />
    </View>
  );
}
