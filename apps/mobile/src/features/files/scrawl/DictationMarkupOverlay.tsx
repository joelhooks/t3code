import { Image } from "expo-image";
import { useGT } from "gt-react-native";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { BackHandler, StyleSheet, View, type GestureResponderEvent } from "react-native";
import Animated, {
  ReduceMotion,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from "react-native-reanimated";
import Svg, { Path } from "react-native-svg";

import { ComposerSurface } from "../../../components/ComposerSurface";
import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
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
import { dictationMarkupStore, useDictationMarkupState } from "./dictationMarkupStore";
import { beginMark, MAX_MARKS, moveMark, pagePoint, type InkMark } from "./scrawlInk";
import { useScrawlScreenInsets } from "./useScrawlScreenInsets";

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
  readonly capture: () => Promise<ScrawlCapture>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const voice = useGlobalVoiceInput();
  const markup = useDictationMarkupState();
  const bounds = useScrawlScreenInsets(true);
  const [tool, setTool] = useState<MarkupInkTool>("pen");
  const [still, setStill] = useState<DictationMarkupScreen | null>(null);
  const [displayed, setDisplayed] = useState(false);
  const [viewportSize, setViewportSize] = useState<{
    readonly width: number;
    readonly height: number;
  }>({ width: 0, height: 0 });
  const [activeMark, setActiveMark] = useState<InkMark | null>(null);
  const [fadingStrokes, setFadingStrokes] = useState<readonly DictationMarkupStroke[]>([]);
  const activeMarkRef = useRef<InkMark | null>(null);
  const activeStartMsRef = useRef(0);
  const strokeCounter = useRef(0);
  const screenIdRef = useRef<string | null>(null);
  const captureScreen = useStableCallback(props.capture);
  const closeOverlay = useStableCallback(props.onClose);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures one masked screen still on mount and releases it if unused on exit
  useLayoutEffect(() => {
    let cancelled = false;
    void captureScreen().then(
      (shot) => {
        if (cancelled) {
          releaseScrawlCapture(shot.uri);
          return;
        }
        const screen: DictationMarkupScreen = {
          id: uuidv4(),
          uri: shot.uri,
          width: shot.width,
          height: shot.height,
          capturedAtMs: voice.session.elapsedMs,
        };
        screenIdRef.current = screen.id;
        setViewportSize({ width: shot.width, height: shot.height });
        dictationMarkupStore.addScreen(screen);
        setStill(screen);
      },
      () => {
        if (!cancelled) closeOverlay();
      },
    );
    return () => {
      cancelled = true;
      const screenId = screenIdRef.current;
      screenIdRef.current = null;
      if (screenId) dictationMarkupStore.releaseUnusedScreen(screenId);
    };
  }, [captureScreen, closeOverlay, voice.session]);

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

  const viewportWidth = viewportSize.width || still?.width || 1;
  const viewportHeight = viewportSize.height || still?.height || 1;
  const ready = still !== null && displayed;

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
    if (!ready || !still || event.nativeEvent.touches.length !== 1) return;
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
    if (!current || !still) return;
    const finished = moveMark(current, pointFromEvent(event));
    activeMarkRef.current = null;
    setActiveMark(null);
    if (finished.tool === "arrow" && finished.samples === 1) return;
    const viewport = { width: viewportWidth, height: viewportHeight };
    const t0Ms = activeStartMsRef.current;
    const t1Ms = Math.max(t0Ms, voice.session.elapsedMs);
    const normalizedBounds = normalizeScreenBounds(finished.bounds, viewport);
    const anchor = normalizeScreenPoint(finished.start, viewport);
    const recorded = dictationMarkupStore.addStroke({
      screenId: still.id,
      t0Ms,
      t1Ms,
      tool: finished.tool,
      path: finished.path,
      viewportWidth,
      viewportHeight,
      normalizedBounds,
      anchor,
      region: screenRegionForBounds(normalizedBounds),
    });
    setFadingStrokes((list) => [...list, recorded]);
  };

  return (
    <View
      pointerEvents="auto"
      className="absolute inset-0"
      accessibilityViewIsModal
      onAccessibilityEscape={closeOverlay}
    >
      {still ? (
        <View
          className="absolute inset-0 bg-screen"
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
          <Image
            source={{ uri: still.uri }}
            style={StyleSheet.absoluteFill}
            pointerEvents="none"
            contentFit="fill"
            cachePolicy="none"
            onDisplay={() => setDisplayed(true)}
            onError={closeOverlay}
          />
          {ready ? (
            <View
              className="absolute inset-0"
              onStartShouldSetResponder={() => true}
              onResponderGrant={handleGrant}
              onResponderStart={(event) => {
                if (event.nativeEvent.touches.length > 1) cancelActiveStroke();
              }}
              onResponderMove={handleMove}
              onResponderRelease={handleRelease}
              onResponderTerminate={cancelActiveStroke}
            >
              {fadingStrokes.map((stroke) => (
                <FadingInkStroke
                  key={stroke.id}
                  stroke={stroke}
                  onFadeComplete={handleFadeComplete}
                />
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
          ) : null}
        </View>
      ) : (
        <View className="absolute inset-0 items-center justify-center bg-screen/40">
          <AppActivityIndicator size="small" />
        </View>
      )}

      <View
        pointerEvents="box-none"
        className="absolute items-center"
        style={{
          left: bounds.left + 12,
          right: bounds.right + 12,
          bottom: bounds.bottom + 8,
        }}
      >
        <ComposerSurface
          animateLayout={false}
          style={{
            borderRadius: 27,
            borderCurve: "circular",
            paddingHorizontal: 8,
            paddingVertical: 4,
          }}
        >
          <View className="flex-row items-center gap-2">
            <IconButton
              minimumSize={44}
              icon="pencil"
              accessibilityLabel={gt`Draw freehand`}
              selected={tool === "pen"}
              variant={tool === "pen" ? "primary" : "standard"}
              disabled={!ready}
              onPress={() => setTool("pen")}
            />
            <IconButton
              minimumSize={44}
              icon="arrow.up.right"
              accessibilityLabel={gt`Draw an arrow`}
              selected={tool === "arrow"}
              variant={tool === "arrow" ? "primary" : "standard"}
              disabled={!ready}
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
      </View>
    </View>
  );
}
