import { useNavigation, usePreventRemove } from "@react-navigation/native";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Keyboard, View } from "react-native";

import { AppBar } from "../../../components/ui/AppBar";
import * as Dialog from "../../../components/ui/Dialog";
import { EmptyState } from "../../../components/ui/EmptyState";
import { ScreenContent } from "../../../components/ui/ScreenContent";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { useStableCallback } from "../../../lib/useStableCallback";
import { uuidv4 } from "../../../lib/uuid";
import { HtmlRenderWebView } from "../../threads/HtmlRenderWebView";
import { useScrawlDictation } from "../../voice-input/useScrawlDictation";
import { WorkspaceFileWebPreview } from "../WorkspaceFileWebPreview";
import {
  releaseScrawlCapture,
  type ScrawlCanvasProps,
  type ScrawlCanvasRef,
  type ScrawlTool,
} from "./ScrawlCanvas";
import { ScrawlControls } from "./ScrawlControls";
import { ScrawlReview } from "./ScrawlReview";
import { ScrawlTimeline } from "./scrawlTimeline";
import {
  useScrawlDelivery,
  type ScrawlDeliveryResult,
  type ScrawlPayload,
} from "./useScrawlDelivery";

type Review = { readonly payload: ScrawlPayload; readonly partial: boolean };

export function ScrawlDocument(props: {
  readonly thread: ScopedThreadRef;
  readonly name: string;
  readonly uri: string;
  readonly htmlRender: boolean;
  readonly header: ReactNode;
  readonly onBack: () => void;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  // A new signature for the same resource must not reload the page mid-stroke.
  const [uri] = useState(props.uri);
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [hasInk, setHasInk] = useState(false);
  const [tool, setTool] = useState<ScrawlTool>("scroll");
  const [notice, setNotice] = useState<string | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [finishing, setFinishing] = useState(false);
  const [status, setStatus] = useState<ScrawlDeliveryResult | "sending" | null>(null);
  const canvas = useRef<ScrawlCanvasRef>(null);
  const current = useRef<ScrawlTimeline | null>(null);
  const upload = useRef<AbortController | null>(null);
  const delivery = useScrawlDelivery(props.thread);

  const release = useStableCallback(() => {
    upload.current?.abort();
    upload.current = null;
    current.current?.dispose();
    current.current = null;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release native images and cancel pending uploads when this source leaves the navigator
  useLayoutEffect(() => release, [release]);

  const voice = useScrawlDictation({
    ownerKey: scopedThreadKey(props.thread.environmentId, props.thread.threadId),
    label: props.name,
    onTranscript: (transcript) => {
      const timeline = current.current;
      if (!timeline) return;
      setFinishing(true);
      void timeline.finish().then(({ frames, partial }) => {
        if (timeline !== current.current) return;
        setFinishing(false);
        if (!frames.length) {
          release();
          setNotice(gt`No screenshots were captured. Nothing was sent.`);
          return;
        }
        setReview({ payload: { id: uuidv4(), name: props.name, ...transcript, frames }, partial });
      });
    },
  });
  const recording = voice.state.phase === "recording";
  const capturing = voice.isBusy || finishing;
  const active = capturing || review !== null;
  const reset = () => {
    release();
    voice.cancel();
    setFinishing(false);
    setStatus(null);
    setReview(null);
    setNotice(null);
    setHasInk(false);
    setTool("scroll");
  };

  const elapsedMs = useStableCallback(voice.elapsedMs);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- align the first and last WebView snapshots with the native recorder, including automatic stop
  useLayoutEffect(() => {
    if (voice.state.phase === "recording") void current.current?.capture(0);
    if (voice.state.phase === "transcribing") void current.current?.capture(elapsedMs());
    if (!active) release();
  }, [voice.state.phase, active, release, elapsedMs]);

  const start = () => {
    if (!ready || !delivery.canSend || current.current) return;
    Keyboard.dismiss();
    setNotice(null);
    setHasInk(false);
    setTool("scroll");
    current.current = new ScrawlTimeline(async () => {
      if (!canvas.current) throw new Error("Missing Scrawl canvas");
      return canvas.current.capture();
    }, releaseScrawlCapture);
    if (!voice.start()) {
      release();
      setNotice(gt`Voice input is unavailable.`);
    }
  };

  const discard = (after?: () => void) => {
    if (upload.current) return;
    void Dialog.confirm({
      title: gt`Discard walkthrough?`,
      confirmText: gt`Discard`,
      destructive: true,
      onConfirm: () => {
        reset();
        after?.();
      },
    });
  };
  usePreventRemove(active, ({ data }) => discard(() => navigation.dispatch(data.action)));

  const send = async () => {
    if (!review || !delivery.canSend || upload.current) return;
    const controller = new AbortController();
    upload.current = controller;
    setStatus("sending");
    const result = await delivery.send(review.payload, controller.signal);
    if (upload.current !== controller) return;
    upload.current = null;
    if (result === "sent") {
      reset();
      setNotice(gt`Walkthrough sent`);
    } else setStatus(result);
  };

  const scrawl: ScrawlCanvasProps = {
    ref: canvas,
    active,
    tool,
    onReady: (loaded) => {
      setReady(loaded);
      if (!loaded && capturing) {
        reset();
        setNotice(gt`The page changed. Recording cancelled.`);
      }
    },
    onLimit: () => setNotice(gt`Mark limit reached. Undo or clear marks to continue.`),
    onChange: (change) => {
      if (!recording) return;
      setHasInk(change.markIds.length !== 0);
      setNotice(
        change.reason === "resize"
          ? gt`Layout changed. Previous screenshots are saved for review.`
          : null,
      );
      void current.current?.change(change, voice.elapsedMs());
    },
    onScrollEnd: (page) => {
      if (recording) void current.current?.capture(voice.elapsedMs(), page);
    },
  };

  return (
    <View className="flex-1 bg-sheet">
      {active ? (
        <AppBar
          title={review ? gt`Review walkthrough` : props.name}
          guardBack
          onBack={props.onBack}
        />
      ) : (
        props.header
      )}
      <ScreenContent>
        <View className="flex-1">
          <View
            className="flex-1"
            accessibilityElementsHidden={!!review}
            importantForAccessibility={review ? "no-hide-descendants" : "auto"}
            pointerEvents={active && !recording ? "none" : "auto"}
          >
            {failed ? (
              <EmptyState
                title={gt`Page unavailable`}
                detail={props.name}
                actionLabel={gt`Try again`}
                onAction={props.onRetry}
              />
            ) : props.htmlRender ? (
              <HtmlRenderWebView
                uri={uri}
                title={props.name}
                nested={false}
                scrawl={scrawl}
                onLoadError={() => setFailed(true)}
              />
            ) : (
              <WorkspaceFileWebPreview uri={uri} scrawl={scrawl} />
            )}
          </View>
          {review ? (
            <ScrawlReview
              {...review}
              canSend={delivery.canSend}
              threadTitle={delivery.threadTitle}
              shared={delivery.guestShare !== null}
              status={status}
              onRemove={(uri) =>
                setReview({
                  ...review,
                  payload: {
                    ...review.payload,
                    frames: review.payload.frames.filter((frame) => frame.uri !== uri),
                  },
                })
              }
              onDiscard={() => discard()}
              onSend={() => void send()}
            />
          ) : (ready && delivery.canSend) || capturing || notice || voice.state.error ? (
            <ScrawlControls
              voice={voice}
              finishing={finishing}
              tool={tool}
              hasInk={hasInk}
              notice={notice}
              onStart={start}
              onCancel={reset}
              onStop={voice.stop}
              onTool={setTool}
              onUndo={() => canvas.current?.undo()}
              onClear={() => canvas.current?.clear()}
            />
          ) : null}
        </View>
      </ScreenContent>
    </View>
  );
}
