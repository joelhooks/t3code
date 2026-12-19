import { useGT } from "gt-react-native";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  BackHandler,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type GestureResponderEvent,
} from "react-native";
import Animated, {
  FadeIn,
  ReduceMotion,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from "react-native-reanimated";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

import { ComposerSurface } from "../../../components/ComposerSurface";
import { IconButton } from "../../../components/ui/IconButton";
import { useStableCallback } from "../../../lib/useStableCallback";
import { uuidv4 } from "../../../lib/uuid";
import { useGlobalVoiceInput } from "../../voice-input/VoiceInputProvider";
import { releaseScrawlCapture, type ScrawlCapture } from "./ScrawlCanvas";
import {
  MARKUP_FADE_DURATION_MS,
  MARKUP_FADE_HOLD_MS,
  MARKUP_INK_COLOR,
  normalizeScreenBounds,
  normalizeScreenPoint,
  screenRegionForBounds,
  type DictationMarkupScreen,
  type DictationMarkupStroke,
  type MarkupInkTool,
} from "./dictationMarkup";
import {
  dictationMarkupStore,
  useDictationMarkupState,
  type DictationMarkupAnchor,
} from "./dictationMarkupStore";
import { beginMark, MAX_MARKS, moveMark, pagePoint, type InkMark } from "./scrawlInk";
import { useScrawlScreenInsets } from "./useScrawlScreenInsets";

const PILL_ENTERING = FadeIn.duration(120).reduceMotion(ReduceMotion.System);
const ThemedPath = withUniwind(Path);

export function MarkupPenIcon(props: { readonly size?: number; readonly colorClassName?: string }) {
  const size = props.size ?? 22;
  const colorClassName = props.colorClassName ?? "text-foreground";
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <ThemedPath
        d="M16.862 3.487a2.1 2.1 0 0 1 2.97 2.97L8.95 17.34a2 2 0 0 1-.89.51l-3.76 1.05 1.05-3.76a2 2 0 0 1 .51-.89L16.862 3.487Z"
        colorClassName={colorClassName}
        stroke="currentColor"
        strokeWidth={2.2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <ThemedPath
        d="M14.2 6.15 17.85 9.8"
        colorClassName={colorClassName}
        stroke="currentColor"
        strokeWidth={2.2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

const FadingInkStroke = memo(function FadingInkStroke(props: {
  readonly stroke: DictationMarkupStroke;
  readonly onFadeComplete: (id: number) => void;
}) {
  const { stroke, onFadeComplete } = props;
  const opacity = useSharedValue(1);
  const finish = useStableCallback(() => onFadeComplete(stroke.id));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- runs a finite one-shot hold-and-fade animation after finger lift
  useEffect(() => {
    opacity.set(
      withDelay(
        MARKUP_FADE_HOLD_MS,
        withTiming(
          0,
          { duration: MARKUP_FADE_DURATION_MS, reduceMotion: ReduceMotion.System },
          (finished) => {
            if (finished) runOnJS(finish)();
          },
        ),
      ),
    );
  }, [finish, opacity]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
  }));

  return (
    <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, animatedStyle]}>
      <Svg
        width="100%"
        height="100%"
        viewBox={`0 0 ${stroke.viewportWidth} ${stroke.viewportHeight}`}
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <Path d={stroke.path} stroke={MARKUP_INK_COLOR} strokeWidth={3.5} />
      </Svg>
    </Animated.View>
  );
});

export function DictationMarkupOverlay(props: {
  readonly anchor: DictationMarkupAnchor | null;
  readonly capture: () => Promise<ScrawlCapture>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const voice = useGlobalVoiceInput();
  const markup = useDictationMarkupState();
  const bounds = useScrawlScreenInsets(true);
  const windowSize = useWindowDimensions();
  const [tool, setTool] = useState<MarkupInkTool>("pen");
  const [viewportSize, setViewportSize] = useState<{
    readonly width: number;
    readonly height: number;
  }>({ width: windowSize.width, height: windowSize.height });
  const [activeMark, setActiveMark] = useState<InkMark | null>(null);
  const [fadingStrokes, setFadingStrokes] = useState<readonly DictationMarkupStroke[]>([]);
  const activeMarkRef = useRef<InkMark | null>(null);
  const activeStartMsRef = useRef(0);
  const strokeCounter = useRef(0);
  const screenRef = useRef<DictationMarkupScreen | null>(null);
  const screenPromiseRef = useRef<Promise<DictationMarkupScreen | null> | null>(null);
  const captureScreen = useStableCallback(props.capture);
  const closeOverlay = useStableCallback(props.onClose);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures one clean live screen snapshot in the background while keeping the UI transparent and interactive
  useLayoutEffect(() => {
    let cancelled = false;
    const pending = captureScreen().then(
      (shot): DictationMarkupScreen | null => {
        if (cancelled) {
          releaseScrawlCapture(shot.uri);
          return null;
        }
        const screen: DictationMarkupScreen = {
          id: uuidv4(),
          uri: shot.uri,
          width: shot.width,
          height: shot.height,
          capturedAtMs: voice.session.elapsedMs,
        };
        screenRef.current = screen;
        dictationMarkupStore.addScreen(screen);
        return screen;
      },
      () => null,
    );
    screenPromiseRef.current = pending;
    return () => {
      cancelled = true;
      const captured = screenRef.current;
      screenRef.current = null;
      screenPromiseRef.current = null;
      if (captured) dictationMarkupStore.releaseUnusedScreen(captured.id);
    };
  }, [captureScreen, voice.session]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Android hardware back closes Markup mode while keeping dictation running
  useLayoutEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      closeOverlay();
      return true;
    });
    return () => subscription.remove();
  }, [closeOverlay]);

  const handleFadeComplete = useStableCallback((id: number) => {
    setFadingStrokes((current) => current.filter((item) => item.id !== id));
  });

  const viewportWidth = viewportSize.width || windowSize.width || 1;
  const viewportHeight = viewportSize.height || windowSize.height || 1;
  const pillRight = props.anchor ? props.anchor.right : bounds.right + 12;
  const pillBottom = props.anchor ? props.anchor.bottom : bounds.bottom + 8;

  const pointFromEvent = (event: GestureResponderEvent) =>
    pagePoint(
      { x: 0, y: 0, width: viewportWidth, height: viewportHeight, zoom: 1 },
      { x: event.nativeEvent.locationX, y: event.nativeEvent.locationY },
    );

  const cancelActiveStroke = () => {
    activeMarkRef.current = null;
    setActiveMark(null);
  };

  const handleGrant = (event: GestureResponderEvent) => {
    if (event.nativeEvent.touches.length !== 1) return;
    if (markup.strokes.length >= MAX_MARKS) return;
    strokeCounter.current += 1;
    activeStartMsRef.current = voice.session.elapsedMs;
    const next = beginMark(strokeCounter.current, tool, pointFromEvent(event), 1);
    activeMarkRef.current = next;
    setActiveMark(next);
  };

  const handleMove = (event: GestureResponderEvent) => {
    const current = activeMarkRef.current;
    if (!current) return;
    if (event.nativeEvent.touches.length !== 1) {
      cancelActiveStroke();
      return;
    }
    const next = moveMark(current, pointFromEvent(event));
    if (next === current) return;
    activeMarkRef.current = next;
    setActiveMark(next);
  };

  const handleRelease = (event: GestureResponderEvent) => {
    const current = activeMarkRef.current;
    if (!current) return;
    const finished = moveMark(current, pointFromEvent(event));
    activeMarkRef.current = null;
    setActiveMark(null);
    if (finished.tool === "arrow" && finished.samples === 1) return;
    const t0Ms = activeStartMsRef.current;
    const t1Ms = Math.max(t0Ms, voice.session.elapsedMs);
    const fullWidth = viewportWidth;
    const fullHeight = viewportHeight;
    const recordOnScreen = (screen: DictationMarkupScreen) => {
      const viewport = { width: screen.width || fullWidth, height: screen.height || fullHeight };
      const normalizedBounds = normalizeScreenBounds(finished.bounds, viewport);
      const anchor = normalizeScreenPoint(finished.start, viewport);
      return dictationMarkupStore.addStroke({
        screenId: screen.id,
        t0Ms,
        t1Ms,
        tool: finished.tool,
        path: finished.path,
        viewportWidth: viewport.width,
        viewportHeight: viewport.height,
        normalizedBounds,
        anchor,
        region: screenRegionForBounds(normalizedBounds),
      });
    };

    const existing = screenRef.current;
    if (existing) {
      const recorded = recordOnScreen(existing);
      setFadingStrokes((list) => [...list, recorded]);
      return;
    }
    const previewStroke: DictationMarkupStroke = {
      id: -finished.id,
      screenId: "pending",
      t0Ms,
      t1Ms,
      tool: finished.tool,
      path: finished.path,
      viewportWidth: fullWidth,
      viewportHeight: fullHeight,
      normalizedBounds: normalizeScreenBounds(finished.bounds, {
        width: fullWidth,
        height: fullHeight,
      }),
      anchor: normalizeScreenPoint(finished.start, { width: fullWidth, height: fullHeight }),
      region: "center",
    };
    setFadingStrokes((list) => [...list, previewStroke]);
    void screenPromiseRef.current?.then((captured) => {
      if (captured) recordOnScreen(captured);
    });
  };

  return (
    <View
      pointerEvents="box-none"
      className="absolute inset-0"
      onLayout={({
        nativeEvent: {
          layout: { width, height },
        },
      }) => {
        if (width > 0 && height > 0) {
          setViewportSize((current) =>
            current.width === width && current.height === height ? current : { width, height },
          );
        }
      }}
    >
      {/* Ink stays rendered over the full viewport so coordinates match the full screen snapshot. */}
      <View pointerEvents="none" className="absolute inset-0">
        {fadingStrokes.map((stroke) => (
          <FadingInkStroke key={stroke.id} stroke={stroke} onFadeComplete={handleFadeComplete} />
        ))}
        {activeMark ? (
          <Svg
            width="100%"
            height="100%"
            pointerEvents="none"
            style={StyleSheet.absoluteFill}
            viewBox={`0 0 ${viewportWidth} ${viewportHeight}`}
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <Path d={activeMark.path} stroke={MARKUP_INK_COLOR} strokeWidth={3.5} />
          </Svg>
        ) : null}
      </View>

      {/* Transparent drawing surface stops at the composer top so Stop/Send stay live below. */}
      <View
        className="absolute inset-x-0 top-0"
        style={{ bottom: props.anchor ? props.anchor.bottom : 0 }}
        onStartShouldSetResponder={() => true}
        onResponderGrant={handleGrant}
        onResponderStart={(event) => {
          if (event.nativeEvent.touches.length > 1) cancelActiveStroke();
        }}
        onResponderMove={handleMove}
        onResponderRelease={handleRelease}
        onResponderTerminate={cancelActiveStroke}
      />

      {/* Pop-out pill anchored directly over the circular pencil button. */}
      <Animated.View
        entering={PILL_ENTERING}
        pointerEvents="box-none"
        className="absolute"
        style={{ right: pillRight, bottom: pillBottom }}
      >
        <ComposerSurface
          animateLayout={false}
          style={{
            borderRadius: 26,
            borderCurve: "circular",
            paddingHorizontal: 6,
            paddingVertical: 4,
          }}
        >
          <View className="flex-row items-center gap-1">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Draw freehand`}
              accessibilityState={{ selected: tool === "pen" }}
              className={
                tool === "pen"
                  ? "size-[44px] items-center justify-center rounded-full bg-primary active:opacity-70"
                  : "size-[44px] items-center justify-center rounded-full active:opacity-70"
              }
              onPress={() => setTool("pen")}
            >
              <MarkupPenIcon
                size={21}
                colorClassName={tool === "pen" ? "text-primary-foreground" : "text-foreground"}
              />
            </Pressable>
            <IconButton
              minimumSize={44}
              icon="arrow.up.right"
              accessibilityLabel={gt`Draw an arrow`}
              selected={tool === "arrow"}
              variant={tool === "arrow" ? "primary" : "standard"}
              onPress={() => setTool("arrow")}
            />
            <IconButton
              minimumSize={44}
              icon="xmark"
              accessibilityLabel={gt`Close markup`}
              onPress={closeOverlay}
            />
          </View>
        </ComposerSurface>
      </Animated.View>
    </View>
  );
}
