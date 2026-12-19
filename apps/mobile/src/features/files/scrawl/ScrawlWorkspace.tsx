import type { NavigationState } from "@react-navigation/native";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Keyboard, View, type ViewInstance } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";

import { isAppActive, useAppForeground } from "../../../lib/appState";
import { useStableCallback } from "../../../lib/useStableCallback";
import { workspaceRoutesOf } from "../../layout/workspace-overlay-routes";
import { useGlobalVoiceInput } from "../../voice-input/VoiceInputProvider";
import { DictationMarkupMosaic } from "./DictationMarkupMosaic";
import { DictationMarkupOverlay } from "./DictationMarkupOverlay";
import { captureScrawlScreen, type ScrawlCapture } from "./ScrawlCanvas";
import { ScrawlMaskContext } from "./ScrawlPrivacy";
import { dictationMarkupStore, useDictationMarkupState } from "./dictationMarkupStore";
import { useScrawlLocation } from "./useScrawlLocation";

type CaptureRequest = {
  readonly key: string;
  readonly resolve: (image: ScrawlCapture) => void;
  readonly reject: (error: unknown) => void;
};

const KEYBOARD_DISMISS_FALLBACK_MS = 450;

function waitForKeyboardDismissed(): Promise<void> {
  if (!KeyboardController.isVisible()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      subscription.remove();
      requestAnimationFrame(() => resolve());
    };
    const subscription = Keyboard.addListener("keyboardDidHide", done);
    const timer = setTimeout(done, KEYBOARD_DISMISS_FALLBACK_MS);
  });
}

export function ScrawlWorkspace(props: {
  readonly children: ReactNode;
  readonly state: NavigationState;
}) {
  const { state } = props;
  const { overlays } = workspaceRoutesOf(state.routes.slice(0, state.index + 1));
  const current = useScrawlLocation(overlays.length ? undefined : state.routes[state.index]);
  const foreground = useAppForeground();
  const voice = useGlobalVoiceInput();
  const markup = useDictationMarkupState();
  const [request, setRequest] = useState<CaptureRequest | null>(null);
  const view = useRef<ViewInstance>(null);
  const size = useRef({ width: 0, height: 0 });
  const currentRef = useRef(current);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- capture awaits keyboard dismissal and reads the latest committed route key
  useLayoutEffect(() => {
    currentRef.current = current;
  }, [current]);

  const canCapture = foreground && current !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publish workspace screen-capture availability to the composer and edge pill
  useEffect(() => {
    dictationMarkupStore.setCanCapture(canCapture);
  }, [canCapture]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep markup overlay and captured stills aligned with the single voice dictation lifecycle
  useEffect(() => {
    if (!markup.ownerKey) return;
    const { phase } = voice.state;
    if (voice.ownerKey !== markup.ownerKey || voice.rawAudio) {
      dictationMarkupStore.clearSession(markup.ownerKey);
      return;
    }
    if (phase === "idle" || phase === "error") {
      dictationMarkupStore.clearSession(markup.ownerKey);
      return;
    }
    if (phase !== "recording" && markup.overlayOpen) {
      dictationMarkupStore.closeOverlay();
    }
  }, [markup.overlayOpen, markup.ownerKey, voice.ownerKey, voice.rawAudio, voice.state]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- close the frozen drawing overlay if the user leaves foreground or enters an uncapturable route
  useEffect(() => {
    if (markup.overlayOpen && !canCapture) {
      dictationMarkupStore.closeOverlay();
    }
  }, [canCapture, markup.overlayOpen]);

  const capture = useStableCallback(async (): Promise<ScrawlCapture> => {
    if (!foreground || !currentRef.current || request || !isAppActive()) {
      throw new Error("Screen unavailable");
    }
    if (KeyboardController.isVisible()) {
      Keyboard.dismiss();
      await waitForKeyboardDismissed();
    }
    const location = currentRef.current;
    if (!location || !isAppActive()) {
      throw new Error("Screen unavailable");
    }
    const { promise, resolve, reject } = Promise.withResolvers<ScrawlCapture>();
    const pending: CaptureRequest = { key: location.key, resolve, reject };
    setRequest(pending);
    return promise.finally(() => {
      setRequest((active) => (active === pending ? null : active));
    });
  });

  const valid = !!request && canCapture && current?.key === request.key;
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
      cancelled || node !== view.current || measured !== size.current || !isAppActive();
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

  const showOverlay =
    markup.overlayOpen &&
    canCapture &&
    voice.state.phase === "recording" &&
    !voice.rawAudio &&
    voice.ownerKey !== null &&
    voice.ownerKey === markup.ownerKey;

  return (
    <View className="flex-1">
      <View
        className="flex-1"
        collapsable={false}
        ref={view}
        onLayout={({ nativeEvent: { layout } }) => {
          if (layout.width !== size.current.width || layout.height !== size.current.height) {
            size.current = { width: layout.width, height: layout.height };
          }
        }}
        pointerEvents={request ? "none" : "auto"}
      >
        <ScrawlMaskContext value={!!request}>{props.children}</ScrawlMaskContext>
      </View>
      {showOverlay ? (
        <DictationMarkupOverlay
          capture={capture}
          onClose={() => dictationMarkupStore.closeOverlay()}
        />
      ) : null}
      {markup.mosaicJob ? (
        <DictationMarkupMosaic key={markup.mosaicJob.id} job={markup.mosaicJob} />
      ) : null}
    </View>
  );
}
