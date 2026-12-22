import { useAtomValue } from "@effect/atom-react";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useCallback, useEffect, useState } from "react";
import { Platform, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  Easing,
  FadeIn,
  FadeOut,
  ReduceMotion,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets, type EdgeInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { GlassSurface } from "../../components/ui/GlassSurface";
import { IconButton } from "../../components/ui/IconButton";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { useReduceMotionEnabled } from "../../lib/appState";
import { MOBILE_MOTION } from "../../lib/designTokens";
import { isDuoDevice, type DeviceType } from "../../lib/device-type";
import {
  deriveBottomControlInsets,
  deriveContentSideInsets,
  type NativeLayoutMetrics,
} from "../../lib/reserved-regions";
import { useDeviceType, useNativeLayoutMetrics } from "../../native/native-layout-metrics";
import {
  activeAgentUiUndoPatchAtom,
  dismissAgentUiUndoPatch,
  undoAgentUiPreferences,
} from "../../state/agent-ui-preferences";

const DISMISS_TIMING = {
  duration: MOBILE_MOTION.exit,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
};
const UNDO_TOAST_EXITING = FadeOut.duration(MOBILE_MOTION.exit).reduceMotion(ReduceMotion.System);
const MAX_PILL_WIDTH = 400;

export interface AgentUiUndoToastPosition {
  readonly top: number;
  readonly left: number;
  readonly right: number;
  readonly maxWidth: number;
}

/**
 * Anchors the floating Liquid Glass undo pill in the top safe zone below the status bar / Dynamic
 * Island so it never collides with the composer, keyboard, or bottom tab bar, while honoring the
 * Folded Duo vertical rail and Unfolded/Split safe-area divisions.
 */
export function deriveAgentUiUndoToastPosition(input: {
  readonly deviceType: DeviceType;
  readonly nativeMetrics: NativeLayoutMetrics | null;
  readonly safeAreaInsets: EdgeInsets;
}): AgentUiUndoToastPosition {
  const { deviceType, nativeMetrics, safeAreaInsets } = input;
  const sideInsets = deriveContentSideInsets(nativeMetrics);
  const bottomControlInsets = deriveBottomControlInsets(nativeMetrics);
  const baseHorizontalPadding =
    isDuoDevice(deviceType) && nativeMetrics?.verticalBarEdge !== "none" ? 12 : 16;
  const left = Math.max(safeAreaInsets.left, sideInsets.left) + baseHorizontalPadding;
  const right = Math.max(safeAreaInsets.right, sideInsets.right) + baseHorizontalPadding;
  const topBase = Math.max(safeAreaInsets.top, nativeMetrics?.safeArea.top ?? 0);
  // Keep clear of the top bezel/Dynamic Island; leave extra breathing room when bottom chrome shifts up.
  const top = topBase + (bottomControlInsets.bottom > 0 && deviceType === "pad" ? 12 : 8);
  return { top, left, right, maxWidth: MAX_PILL_WIDTH };
}

function AgentUiUndoToastPill(props: {
  readonly patchId: string;
  readonly summary: string;
  readonly position: AgentUiUndoToastPosition;
  readonly reduceMotion: boolean;
}) {
  const gt = useGT();
  const { colorScheme } = useControlTheme();
  const [undoing, setUndoing] = useState(false);
  const [glassReady, setGlassReady] = useState(Platform.OS !== "ios" || props.reduceMotion);
  const finishEntering = useCallback(() => setGlassReady(true), []);
  const translateY = useSharedValue(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels any active swipe animation on unmount
  useEffect(() => {
    return () => {
      cancelAnimation(translateY);
    };
  }, [translateY]);

  const dismiss = () => {
    void Haptics.selectionAsync().catch(() => {});
    dismissAgentUiUndoPatch(props.patchId);
  };

  const handleUndo = () => {
    if (undoing) return;
    setUndoing(true);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    void undoAgentUiPreferences().finally(() => {
      setUndoing(false);
    });
  };

  const gesture = usePanGesture({
    activeOffsetY: [-8, 8],
    onUpdate: (event) => {
      translateY.set(Math.min(12, event.translationY));
    },
    onDeactivate: (event) => {
      if (!event.canceled && (event.translationY < -24 || event.velocityY < -500)) {
        if (props.reduceMotion) {
          runOnJS(dismiss)();
        } else {
          translateY.set(
            withTiming(-72, DISMISS_TIMING, (finished) => {
              if (finished) runOnJS(dismiss)();
            }),
          );
        }
      } else {
        translateY.set(props.reduceMotion ? 0 : withTiming(0, DISMISS_TIMING));
      }
    },
  });

  const animatedStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
  }));

  const entering = props.reduceMotion
    ? undefined
    : FadeIn.duration(MOBILE_MOTION.enter)
        .reduceMotion(ReduceMotion.System)
        .withCallback((finished) => {
          "worklet";
          if (finished) runOnJS(finishEntering)();
        });

  return (
    <Animated.View
      pointerEvents="box-none"
      entering={entering}
      exiting={props.reduceMotion ? undefined : UNDO_TOAST_EXITING}
      className="absolute z-[120] items-center"
      style={{
        top: props.position.top,
        left: props.position.left,
        right: props.position.right,
      }}
    >
      <GestureDetector gesture={gesture}>
        <Animated.View
          collapsable={false}
          style={[{ width: "100%", maxWidth: props.position.maxWidth }, animatedStyle]}
          onAccessibilityEscape={dismiss}
        >
          {/* Remount GlassSurface after entry on iOS so UIKit installs the blur once motion settles. */}
          <GlassSurface
            key={glassReady ? "settled" : "entering"}
            glassEffectStyle="regular"
            chrome={Platform.OS === "ios" && colorScheme === "dark" ? "none" : "default"}
            tintColor={Platform.OS === "ios" ? null : undefined}
            className={Platform.OS === "ios" ? "bg-transparent px-3 py-2" : "px-3 py-2"}
            style={{ borderRadius: 999 }}
          >
            <View className="flex-row items-center gap-2">
              <SymbolView name="slider.horizontal.3" size={16} tintColorClassName="accent-icon" />
              <View className="min-w-0 flex-1" accessibilityLiveRegion="polite">
                <AppText
                  textRole="footnote"
                  className="font-t3-semibold"
                  numberOfLines={1}
                  accessibilityLabel={props.summary}
                >
                  {props.summary}
                </AppText>
              </View>
              <Button label={gt`Undo`} size="compact" disabled={undoing} onPress={handleUndo} />
              <IconButton accessibilityLabel={gt`Dismiss message`} icon="xmark" onPress={dismiss} />
            </View>
          </GlassSurface>
        </Animated.View>
      </GestureDetector>
    </Animated.View>
  );
}

export function AgentUiUndoToast() {
  const activeUndo = useAtomValue(activeAgentUiUndoPatchAtom);
  const nativeMetrics = useNativeLayoutMetrics();
  const deviceType = useDeviceType();
  const safeAreaInsets = useSafeAreaInsets();
  const reduceMotion = useReduceMotionEnabled();

  if (!activeUndo) return null;

  const position = deriveAgentUiUndoToastPosition({
    deviceType,
    nativeMetrics,
    safeAreaInsets,
  });

  return (
    <AgentUiUndoToastPill
      key={activeUndo.lastPatch.id}
      patchId={activeUndo.lastPatch.id}
      summary={activeUndo.lastPatch.summary}
      position={position}
      reduceMotion={reduceMotion}
    />
  );
}
