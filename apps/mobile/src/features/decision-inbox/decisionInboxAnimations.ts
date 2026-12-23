import {
  Easing,
  FadeIn,
  FadeOut,
  LinearTransition,
  ReduceMotion,
  withDelay,
  withTiming,
  type EntryExitAnimationFunction,
  type LayoutAnimation,
} from "react-native-reanimated";

import { MOBILE_MOTION } from "../../lib/designTokens";

export const DETAIL_ENTER_TIMING = {
  duration: MOBILE_MOTION.enter,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
};

export const DETAIL_EXIT_TIMING = {
  duration: MOBILE_MOTION.exit,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
};

export const DETAIL_COMPLETE_EXIT_TIMING = {
  duration: 180,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
};

export const CARD_EXIT_SELECT = 0;
export const CARD_EXIT_ADVANCE = 1;
export const CARD_EXIT_RESTORE = 2;

export function buildCardAdvanceExit(): LayoutAnimation {
  "worklet";
  const timing = {
    duration: 160,
    easing: Easing.out(Easing.cubic),
    reduceMotion: ReduceMotion.System,
  };
  return {
    initialValues: {
      opacity: 1,
      transform: [{ translateY: 0 }, { scale: 1 }],
    },
    animations: {
      opacity: withTiming(0, timing),
      transform: [{ translateY: withTiming(-20, timing) }, { scale: withTiming(0.97, timing) }],
    },
  };
}

export const CARD_ADVANCE_ENTERING: EntryExitAnimationFunction = () => {
  "worklet";
  const timing = {
    duration: 210,
    easing: Easing.out(Easing.cubic),
    reduceMotion: ReduceMotion.System,
  };
  return {
    initialValues: {
      opacity: 0,
      transform: [{ translateY: 22 }, { scale: 0.985 }],
    },
    animations: {
      opacity: withDelay(55, withTiming(1, timing), ReduceMotion.System),
      transform: [
        { translateY: withDelay(55, withTiming(0, timing), ReduceMotion.System) },
        { scale: withDelay(55, withTiming(1, timing), ReduceMotion.System) },
      ],
    },
  };
};

export function buildCardRestoreExit(): LayoutAnimation {
  "worklet";
  const timing = {
    duration: 150,
    easing: Easing.out(Easing.cubic),
    reduceMotion: ReduceMotion.System,
  };
  return {
    initialValues: {
      opacity: 1,
      transform: [{ translateY: 0 }],
    },
    animations: {
      opacity: withTiming(0, timing),
      transform: [{ translateY: withTiming(16, timing) }],
    },
  };
}

export const CARD_RESTORE_ENTERING: EntryExitAnimationFunction = () => {
  "worklet";
  const timing = {
    duration: 200,
    easing: Easing.out(Easing.cubic),
    reduceMotion: ReduceMotion.System,
  };
  return {
    initialValues: {
      opacity: 0,
      transform: [{ translateY: -18 }],
    },
    animations: {
      opacity: withDelay(45, withTiming(1, timing), ReduceMotion.System),
      transform: [{ translateY: withDelay(45, withTiming(0, timing), ReduceMotion.System) }],
    },
  };
};

export function buildCardSelectExit(): LayoutAnimation {
  "worklet";
  return {
    initialValues: {
      opacity: 1,
    },
    animations: {
      opacity: withTiming(0, {
        duration: 110,
        easing: Easing.out(Easing.cubic),
        reduceMotion: ReduceMotion.System,
      }),
    },
  };
}

export const CARD_SELECT_ENTERING: EntryExitAnimationFunction = () => {
  "worklet";
  const timing = {
    duration: 160,
    easing: Easing.out(Easing.cubic),
    reduceMotion: ReduceMotion.System,
  };
  return {
    initialValues: {
      opacity: 0,
      transform: [{ translateY: 10 }],
    },
    animations: {
      opacity: withTiming(1, timing),
      transform: [{ translateY: withTiming(0, timing) }],
    },
  };
};

export const SPLIT_WORKSPACE_EXITING: EntryExitAnimationFunction = () => {
  "worklet";
  const timing = {
    duration: 170,
    easing: Easing.out(Easing.cubic),
    reduceMotion: ReduceMotion.System,
  };
  return {
    initialValues: {
      opacity: 1,
      transform: [{ translateY: 0 }, { scale: 1 }],
    },
    animations: {
      opacity: withTiming(0, timing),
      transform: [{ translateY: withTiming(-18, timing) }, { scale: withTiming(0.98, timing) }],
    },
  };
};

export const ALL_CAUGHT_UP_ENTERING: EntryExitAnimationFunction = () => {
  "worklet";
  const timing = {
    duration: 220,
    easing: Easing.out(Easing.cubic),
    reduceMotion: ReduceMotion.System,
  };
  return {
    initialValues: {
      opacity: 0,
      transform: [{ translateY: 14 }, { scale: 0.98 }],
    },
    animations: {
      opacity: withDelay(60, withTiming(1, timing), ReduceMotion.System),
      transform: [
        { translateY: withDelay(60, withTiming(0, timing), ReduceMotion.System) },
        { scale: withDelay(60, withTiming(1, timing), ReduceMotion.System) },
      ],
    },
  };
};

export const ALL_CAUGHT_UP_CHECKMARK_ENTERING: EntryExitAnimationFunction = () => {
  "worklet";
  const timing = {
    duration: 220,
    easing: Easing.out(Easing.cubic),
    reduceMotion: ReduceMotion.System,
  };
  return {
    initialValues: {
      opacity: 0,
      transform: [{ scale: 0.75 }],
    },
    animations: {
      opacity: withDelay(60, withTiming(1, timing), ReduceMotion.System),
      transform: [{ scale: withDelay(60, withTiming(1, timing), ReduceMotion.System) }],
    },
  };
};

export const QUEUE_ROW_LAYOUT = LinearTransition.duration(200)
  .easing(Easing.out(Easing.cubic))
  .reduceMotion(ReduceMotion.System);
export const QUEUE_ROW_ENTERING = FadeIn.duration(180).reduceMotion(ReduceMotion.System);
export const QUEUE_ROW_EXITING = FadeOut.duration(150).reduceMotion(ReduceMotion.System);
export const URGENT_EMPTY_ENTERING = FadeIn.duration(180).reduceMotion(ReduceMotion.System);

export const HIDE_BUTTON_ENTERING = FadeIn.duration(MOBILE_MOTION.adjust).reduceMotion(
  ReduceMotion.System,
);
export const HIDE_BUTTON_EXITING = FadeOut.duration(MOBILE_MOTION.exit).reduceMotion(
  ReduceMotion.System,
);

export const PILL_PRESS_IN_TIMING = {
  duration: 90,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
};

export const PILL_PRESS_OUT_TIMING = {
  duration: 140,
  easing: Easing.out(Easing.cubic),
  reduceMotion: ReduceMotion.System,
};

export const ACCEPTED_CHECKMARK_ENTERING: EntryExitAnimationFunction = () => {
  "worklet";
  const timing = {
    duration: 160,
    easing: Easing.out(Easing.cubic),
    reduceMotion: ReduceMotion.System,
  };
  return {
    initialValues: {
      opacity: 0,
      transform: [{ scale: 0.55 }],
    },
    animations: {
      opacity: withTiming(1, timing),
      transform: [{ scale: withTiming(1, timing) }],
    },
  };
};
