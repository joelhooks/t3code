import { useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  ReduceMotion,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

import { SymbolView } from "../../components/ui/AppSymbol";
import { MOBILE_MOTION } from "../../lib/designTokens";

const ENTER_TIMING = {
  duration: MOBILE_MOTION.enter,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
};

const COLLAPSE_TIMING = {
  duration: MOBILE_MOTION.exit,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
};

/**
 * Smoothly reveals or collapses content via cubic-out height clipping and opacity on the UI
 * thread. Keeps content mounted until the collapse finishes, then unmounts cleanly.
 */
export function AnimatedDisclosure(props: {
  readonly expanded: boolean;
  readonly children: ReactNode;
}) {
  const { expanded } = props;
  const [mounted, setMounted] = useState(expanded);
  if (expanded && !mounted) setMounted(true);

  const contentHeight = useSharedValue(0);
  const progress = useSharedValue(expanded ? 1 : 0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the Reanimated disclosure progress animation on unmount
  useLayoutEffect(
    () => () => {
      cancelAnimation(progress);
    },
    [progress],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives the Reanimated disclosure height/opacity progress and unmounts after collapse
  useEffect(() => {
    if (expanded) {
      progress.set(withTiming(1, ENTER_TIMING));
      return;
    }
    if (!mounted) {
      progress.set(0);
      return;
    }
    progress.set(
      withTiming(0, COLLAPSE_TIMING, (finished) => {
        if (finished) runOnJS(setMounted)(false);
      }),
    );
  }, [expanded, mounted, progress]);

  const clipStyle = useAnimatedStyle(() => ({
    height: contentHeight.value * progress.value,
    opacity: progress.value,
  }));

  if (!mounted) return null;

  return (
    <Animated.View
      accessibilityElementsHidden={!expanded}
      importantForAccessibility={expanded ? "auto" : "no-hide-descendants"}
      pointerEvents={expanded ? "auto" : "none"}
      style={[{ overflow: "hidden" }, clipStyle]}
    >
      {/* Absolute so the inner view measures its full natural height inside the clipped container. */}
      <View
        className="absolute inset-x-0 top-0"
        onLayout={(event) => contentHeight.set(event.nativeEvent.layout.height)}
      >
        {props.children}
      </View>
    </Animated.View>
  );
}

export function AnimatedDisclosureChevron(props: {
  readonly expanded: boolean;
  readonly name?: "chevron.down" | "chevron.right";
  readonly expandedAngle?: number;
  readonly size?: number;
  readonly tintColorClassName?: string;
}) {
  const {
    expanded,
    name = "chevron.down",
    size = 12,
    tintColorClassName = "accent-chevron",
  } = props;
  const expandedAngle = props.expandedAngle ?? (name === "chevron.right" ? 90 : 180);
  const turn = useSharedValue(expanded ? 1 : 0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the Reanimated chevron rotation on unmount
  useLayoutEffect(
    () => () => {
      cancelAnimation(turn);
    },
    [turn],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rotates the disclosure chevron on the UI thread when expanded changes
  useEffect(() => {
    turn.set(withTiming(expanded ? 1 : 0, expanded ? ENTER_TIMING : COLLAPSE_TIMING));
  }, [expanded, turn]);

  const chevronStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${turn.value * expandedAngle}deg` }],
  }));

  return (
    <Animated.View style={chevronStyle}>
      <SymbolView name={name} size={size} tintColorClassName={tintColorClassName} />
    </Animated.View>
  );
}
