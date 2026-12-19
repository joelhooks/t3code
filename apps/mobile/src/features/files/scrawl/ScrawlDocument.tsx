import { useNavigation, usePreventRemove } from "@react-navigation/native";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Keyboard, View } from "react-native";

import { AppBar } from "../../../components/ui/AppBar";
import { EmptyState } from "../../../components/ui/EmptyState";
import { ScreenContent } from "../../../components/ui/ScreenContent";
import { scopedThreadKey } from "../../../lib/scopedEntities";
import { useStableCallback } from "../../../lib/useStableCallback";
import { uuidv4 } from "../../../lib/uuid";
import { HtmlRenderWebView } from "../../threads/HtmlRenderWebView";
import { useScrawlDictation, type ScrawlTranscript } from "../../voice-input/useScrawlDictation";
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
import { useScrawlReview } from "./useScrawlReview";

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
  const [ink, setInk] = useState<"idle" | "empty" | "live" | "saved">("idle");
  const [tool, setTool] = useState<ScrawlTool>("scroll");
  const [notice, setNotice] = useState<string | null>(null);
  const [finishing, setFinishing] = useState(false);
  const canvas = useRef<ScrawlCanvasRef>(null);
  const current = useRef<ScrawlTimeline | null>(null);
  const startedAt = useRef<number | null>(null);
  const release = useStableCallback(() => {
    current.current?.dispose();
    current.current = null;
    startedAt.current = null;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release native images when this source leaves the navigator
  useLayoutEffect(() => release, [release]);

  function reset(message: string | null) {
    release();
    setFinishing(false);
    setNotice(message);
    setInk("idle");
    setTool("scroll");
  }

  const review = useScrawlReview(props.thread, (sent) =>
    reset(sent ? gt`Markup sent` : gt`Markup discarded`),
  );

  const walkthroughTime = () =>
    startedAt.current === null ? 0 : Math.round(performance.now() - startedAt.current);

  function finish(transcript?: ScrawlTranscript) {
    const timeline = current.current;
    if (!timeline || finishing || (!transcript && !timeline.hasMarks)) return;
    const durationMs = transcript
      ? timeline.narrationTime(transcript.durationMs)
      : walkthroughTime();
    setFinishing(true);
    void timeline.finish({ markedOnly: !transcript }).then(({ frames, partial }) => {
      if (timeline !== current.current) return;
      setFinishing(false);
      if (!frames.length) {
        reset(gt`No screenshots were captured. Nothing was sent.`);
        return;
      }
      review.open({
        payload: {
          id: uuidv4(),
          name: props.name,
          durationMs,
          text: transcript?.text ?? "",
          segments: (transcript?.segments ?? []).map(({ text, startMs, endMs }) => ({
            text,
            startMs: timeline.narrationTime(startMs),
            endMs: timeline.narrationTime(endMs),
          })),
          frames,
        },
        partial,
      });
    });
  }

  const voice = useScrawlDictation({
    ownerKey: scopedThreadKey(props.thread.environmentId, props.thread.threadId),
    label: props.name,
    onTranscript: finish,
  });
  const recording = voice.state.phase === "recording";
  const hasInk = ink === "live" || ink === "saved";
  const capturing = !review.props && (ink !== "idle" || voice.isBusy || finishing);
  const editable = capturing && !finishing && (!voice.isBusy || recording);
  const active = capturing || review.props !== null;
  const elapsedMs = useStableCallback(() =>
    voice.isBusy && current.current
      ? current.current.narrationTime(voice.elapsedMs())
      : walkthroughTime(),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- align the first and last WebView snapshots with the native recorder, including automatic stop
  useLayoutEffect(() => {
    if (voice.state.phase === "recording") {
      const now = performance.now();
      if (startedAt.current === null) startedAt.current = now;
      void current.current?.beginNarration(Math.round(now - startedAt.current));
    }
    if (voice.state.phase === "transcribing") void current.current?.capture(elapsedMs());
    if (!active) release();
  }, [voice.state.phase, active, release, elapsedMs]);

  const start = (mode: "pen" | "mic") => {
    if (!ready || voice.isBusy || finishing || review.props) return;
    if (!review.canSend) {
      setNotice(gt`Reconnect to a writable thread to send your markup.`);
      return;
    }
    if (current.current && (mode === "pen" || ink === "idle")) return;
    Keyboard.dismiss();
    setNotice(null);
    if (!current.current) {
      current.current = new ScrawlTimeline(async () => {
        if (!canvas.current) throw new Error("Missing Scrawl canvas");
        return canvas.current.capture();
      }, releaseScrawlCapture);
      setTool(mode === "pen" ? "pen" : "scroll");
    }
    if (mode === "pen") {
      startedAt.current = performance.now();
      setInk("empty");
      if (voice.isAvailable && voice.state.errorAction !== "settings") {
        voice.start();
      }
    } else if (!voice.start()) {
      if (ink === "idle") release();
      setNotice(gt`Voice input is unavailable.`);
    }
  };

  usePreventRemove(active, ({ data }) =>
    review.discard(() => {
      voice.cancel();
      navigation.dispatch(data.action);
    }),
  );

  const scrawl: ScrawlCanvasProps = {
    ref: canvas,
    active,
    tool,
    onReady: (loaded) => {
      setReady(loaded);
      if (!loaded && capturing) {
        voice.cancel();
        reset(gt`The page changed. Your markup was discarded.`);
      }
    },
    onLimit: () => setNotice(gt`Mark limit reached. Undo or clear marks to continue.`),
    onChange: (change) => {
      if (!editable || !current.current) return;
      void current.current.change(change, elapsedMs(), recording);
      setInk(change.markIds.length ? "live" : current.current.hasMarks ? "saved" : "empty");
      setNotice(
        change.reason === "resize"
          ? gt`Layout changed. Previous screenshots are saved for review.`
          : null,
      );
    },
    onScrollEnd: (page) => {
      if (recording) void current.current?.capture(elapsedMs(), page);
    },
  };

  return (
    <View className="flex-1 bg-sheet">
      {active ? (
        <AppBar
          title={review.props ? gt`Review markup` : props.name}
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
            accessibilityElementsHidden={!!review.props}
            importantForAccessibility={review.props ? "no-hide-descendants" : "auto"}
            pointerEvents={active && !editable ? "none" : "auto"}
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
          {review.props ? (
            <ScrawlReview {...review.props} />
          ) : (ready && review.canSend) || capturing || notice || voice.state.error ? (
            <ScrawlControls
              voice={voice}
              finishing={finishing}
              tool={tool}
              marking={ink !== "idle"}
              hasInk={hasInk}
              canUndo={ink === "live"}
              notice={notice}
              onStart={() => start("mic")}
              onDraw={() => start("pen")}
              onCancel={() => {
                voice.cancel();
                if (!voice.isBusy || finishing || !hasInk) {
                  reset(hasInk ? gt`Markup discarded` : null);
                }
              }}
              onDismiss={() => {
                voice.cancel();
                setNotice(null);
              }}
              onStop={recording ? voice.stop : () => finish()}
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
