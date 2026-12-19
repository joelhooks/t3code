import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  BackHandler,
  StyleSheet,
  useWindowDimensions,
  View,
  type GestureResponderEvent,
} from "react-native";
import Animated, {
  ReduceMotion,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
} from "react-native-reanimated";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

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
  type DictationMarkupStore,
} from "./dictationMarkupStore";
import { beginMark, MAX_MARKS, moveMark, pagePoint, type InkMark } from "./scrawlInk";

const ThemedPath = withUniwind(Path);

export function MarkupPenIcon(props: { readonly size?: number; readonly colorClassName?: string }) {
  const size = props.size ?? 16;
  const colorClassName = props.colorClassName ?? "accent-icon";
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <ThemedPath
        d="M16.95 2.64a2.75 2.75 0 0 1 3.89 0l.52.52a2.75 2.75 0 0 1 0 3.89l-1.56 1.56-4.41-4.41 1.56-1.56ZM14.12 5.47l4.41 4.41-9.59 9.59a2.5 2.5 0 0 1-1.15.65l-4.53 1.13a.85.85 0 0 1-1.03-1.03l1.13-4.53a2.5 2.5 0 0 1 .65-1.15l9.59-9.59Z"
        colorClassName={colorClassName}
        fill="currentColor"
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
        {stroke.fillPath ? (
          <Path d={stroke.fillPath} fill={MARKUP_INK_COLOR} />
        ) : (
          <Path d={stroke.path} stroke={MARKUP_INK_COLOR} strokeWidth={5.6} />
        )}
      </Svg>
    </Animated.View>
  );
});

export function DictationMarkupOverlay(props: {
  readonly store?: DictationMarkupStore;
  readonly tool: MarkupInkTool;
  readonly canvasBottom: number;
  readonly capture: () => Promise<ScrawlCapture>;
  readonly onClose: () => void;
  readonly onCaptureError?: () => void;
}) {
  const voice = useGlobalVoiceInput();
  const store = props.store ?? dictationMarkupStore;
  const markup = useDictationMarkupState(store);
  const windowSize = useWindowDimensions();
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
  const pendingStrokeCountRef = useRef(0);
  const sessionOwnerRef = useRef<string | null>(null);
  const captureScreen = useStableCallback(props.capture);
  const closeOverlay = useStableCallback(props.onClose);
  const captureFailed = useStableCallback(() => props.onCaptureError?.());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- captures one clean live screen snapshot in the background while keeping the UI transparent and interactive
  useLayoutEffect(() => {
    let unmounted = false;
    const ownerKey = store.getSnapshot().ownerKey;
    sessionOwnerRef.current = ownerKey;
    pendingStrokeCountRef.current = 0;
    const pending = captureScreen().then(
      (shot): DictationMarkupScreen | null => {
        if (unmounted && pendingStrokeCountRef.current === 0) {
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
        if (!store.addScreen(screen, ownerKey ?? undefined)) {
          return null;
        }
        if (!unmounted) {
          screenRef.current = screen;
        }
        return screen;
      },
      () => {
        if (!unmounted) captureFailed();
        return null;
      },
    );
    screenPromiseRef.current = pending;
    if (ownerKey) store.trackPendingCapture(ownerKey, pending);
    return () => {
      unmounted = true;
      const captured = screenRef.current;
      screenRef.current = null;
      screenPromiseRef.current = null;
      if (captured) store.releaseUnusedScreen(captured.id);
    };
  }, [captureFailed, captureScreen, store, voice.session]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Android hardware back turns off drawing while keeping dictation running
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

  const pointFromEvent = (event: GestureResponderEvent) =>
    pagePoint(
      { x: 0, y: 0, width: viewportWidth, height: viewportHeight, zoom: 1 },
      { x: event.nativeEvent.locationX, y: event.nativeEvent.locationY },
    );

  const sampleMetaFromEvent = (event: GestureResponderEvent) => {
    const rawForce = (event.nativeEvent as { readonly force?: number }).force;
    return {
      t: event.nativeEvent.timestamp || performance.now(),
      force: typeof rawForce === "number" && rawForce > 0 ? rawForce : undefined,
    };
  };

  const cancelActiveStroke = () => {
    activeMarkRef.current = null;
    setActiveMark(null);
  };

  const handleGrant = (event: GestureResponderEvent) => {
    if (event.nativeEvent.touches.length !== 1) return;
    if (markup.strokes.length >= MAX_MARKS) return;
    strokeCounter.current += 1;
    activeStartMsRef.current = voice.session.elapsedMs;
    const next = beginMark(
      strokeCounter.current,
      props.tool,
      pointFromEvent(event),
      1,
      sampleMetaFromEvent(event),
    );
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
    const next = moveMark(current, pointFromEvent(event), sampleMetaFromEvent(event));
    if (next === current) return;
    activeMarkRef.current = next;
    setActiveMark(next);
  };

  const handleRelease = (event: GestureResponderEvent) => {
    const current = activeMarkRef.current;
    if (!current) return;
    const finished = moveMark(current, pointFromEvent(event), sampleMetaFromEvent(event));
    activeMarkRef.current = null;
    setActiveMark(null);
    if (finished.tool === "arrow" && finished.samples === 1) return;
    const t0Ms = activeStartMsRef.current;
    const t1Ms = Math.max(t0Ms, voice.session.elapsedMs);
    const fullWidth = viewportWidth;
    const fullHeight = viewportHeight;
    const ownerKey = sessionOwnerRef.current;
    const recordOnScreen = (screen: DictationMarkupScreen) => {
      const viewport = { width: screen.width || fullWidth, height: screen.height || fullHeight };
      const normalizedBounds = normalizeScreenBounds(finished.bounds, viewport);
      const anchor = normalizeScreenPoint(finished.start, viewport);
      return store.addStroke(
        {
          screenId: screen.id,
          t0Ms,
          t1Ms,
          tool: finished.tool,
          path: finished.path,
          ...(finished.fillPath ? { fillPath: finished.fillPath } : {}),
          viewportWidth: viewport.width,
          viewportHeight: viewport.height,
          normalizedBounds,
          anchor,
          region: screenRegionForBounds(normalizedBounds),
        },
        ownerKey ?? undefined,
      );
    };

    const existing = screenRef.current;
    if (existing) {
      const recorded = recordOnScreen(existing);
      if (recorded) setFadingStrokes((list) => [...list, recorded]);
      return;
    }
    const previewStroke: DictationMarkupStroke = {
      id: -finished.id,
      screenId: "pending",
      t0Ms,
      t1Ms,
      tool: finished.tool,
      path: finished.path,
      ...(finished.fillPath ? { fillPath: finished.fillPath } : {}),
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
    const pendingScreen = screenPromiseRef.current;
    if (!pendingScreen) return;
    pendingStrokeCountRef.current += 1;
    const attachStroke = pendingScreen.then((captured) => {
      if (captured) recordOnScreen(captured);
    });
    if (ownerKey) store.trackPendingCapture(ownerKey, attachStroke);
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
      {/* Ink renders over the full viewport so coordinates match the full screen snapshot. */}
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
            {activeMark.fillPath ? (
              <Path d={activeMark.fillPath} fill={MARKUP_INK_COLOR} />
            ) : (
              <Path d={activeMark.path} stroke={MARKUP_INK_COLOR} strokeWidth={5.6} />
            )}
          </Svg>
        ) : null}
      </View>

      {/* Transparent drawing surface stops above the dictation pill so toggles and composer stay live. */}
      <View
        className="absolute inset-x-0 top-0"
        style={{ bottom: props.canvasBottom }}
        onStartShouldSetResponder={() => true}
        onResponderGrant={handleGrant}
        onResponderStart={(event) => {
          if (event.nativeEvent.touches.length > 1) cancelActiveStroke();
        }}
        onResponderMove={handleMove}
        onResponderRelease={handleRelease}
        onResponderTerminate={cancelActiveStroke}
      />
    </View>
  );
}
