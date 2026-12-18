import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useLayoutEffect, useRef, useState } from "react";
import { BackHandler, View } from "react-native";

import { scopedThreadKey } from "../../../lib/scopedEntities";
import { useStableCallback } from "../../../lib/useStableCallback";
import { uuidv4 } from "../../../lib/uuid";
import { useScrawlDictation, type ScrawlTranscript } from "../../voice-input/useScrawlDictation";
import {
  releaseScrawlCapture,
  type ScrawlCanvasRef,
  type ScrawlCapture,
  type ScrawlChange,
  type ScrawlTool,
} from "./ScrawlCanvas";
import { ScrawlReview } from "./ScrawlReview";
import { ScrawlScreenControls } from "./ScrawlScreenControls";
import { ScrawlStill } from "./ScrawlStill";
import type { ScrawlFrame } from "./scrawlPayload";
import { buildScrawlScreenPayload, canAddScrawlScreen, SCRAWL_MAX_SCREENS } from "./scrawlScreens";
import { useScrawlReview } from "./useScrawlReview";

type InkTool = Exclude<ScrawlTool, "scroll">;
type Mark = { readonly atMs: number; readonly tool: InkTool };

export function ScrawlScreenSession(props: {
  readonly origin: ScopedThreadRef;
  readonly capture: () => Promise<ScrawlCapture>;
  readonly onClose: (sent: boolean | null) => void;
}) {
  const gt = useGT();
  const [start] = useState(() => performance.now());
  const elapsed = () => Math.round(performance.now() - start);
  const voiceStart = useRef(0);
  const canvas = useRef<ScrawlCanvasRef>(null);
  const marks = useRef(new Map<number, Mark>());
  const [hasInk, setHasInk] = useState(false);
  const [still, setStill] = useState<(ScrawlCapture & { atMs: number }) | null>(null);
  const [frames, setFrames] = useState<readonly ScrawlFrame[]>([]);
  const [tool, setTool] = useState<InkTool>("pen");
  const [busy, setBusy] = useState(false);
  const [narration, setNarration] = useState<{
    transcript: ScrawlTranscript;
    view: ScrawlCapture | null;
  } | null>(null);
  const reviewed = useRef<ScrawlTranscript | null>(null);
  const retained = useRef<string | null>(null);
  const [ready, setReady] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const review = useScrawlReview(props.origin, props.onClose);
  const [owned] = useState(() => new Set<string>());
  const pending = useRef<Promise<unknown> | null>(null);
  const limit = gt`Screenshot limit reached. Review the saved views.`;
  const captureFailed = gt`Could not capture this view. Try again.`;

  const voice = useScrawlDictation({
    ownerKey: scopedThreadKey(props.origin.environmentId, props.origin.threadId),
    label: review.threadTitle ?? gt`this thread`,
    onTranscript: (transcript) => setNarration({ transcript, view: ready ? still : null }),
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- use the recorder's actual start, excluding permission and preparation time
  useLayoutEffect(() => {
    if (voice.state.phase === "recording") {
      voiceStart.current = Math.round(performance.now() - start);
    }
  }, [start, voice.state.phase]);

  const run = (work: () => Promise<ScrawlCapture>, accept: (capture: ScrawlCapture) => void) => {
    if (pending.current) return;
    setBusy(true);
    setNotice(null);
    const job = work()
      .then(
        (capture) => {
          if (job !== pending.current) {
            releaseScrawlCapture(capture.uri);
            return;
          }
          owned.add(capture.uri);
          accept(capture);
        },
        () => {
          if (job === pending.current) setNotice(captureFailed);
        },
      )
      .finally(() => {
        if (job === pending.current) {
          pending.current = null;
          setBusy(false);
        }
      });
    pending.current = job;
  };

  const freeze = useStableCallback((next: InkTool) => {
    if (frames.length >= SCRAWL_MAX_SCREENS) {
      setNotice(limit);
      return;
    }
    setTool(next);
    run(props.capture, (source) => {
      setReady(false);
      setStill({ ...source, atMs: elapsed() });
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the initial pencil tap takes one masked native snapshot; release all files when its owner leaves
  useLayoutEffect(() => {
    freeze("pen");
    return () => {
      pending.current = null;
      for (const uri of owned) releaseScrawlCapture(uri);
      owned.clear();
    };
  }, [freeze, owned]);

  const cancel = useStableCallback(() => {
    const confirm = voice.isBusy || narration || hasInk || frames.length !== 0 || review.props;
    if (confirm) review.discard();
    else props.onClose(null);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Android back closes the annotation layer before navigating away
  useLayoutEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      cancel();
      return true;
    });
    return () => subscription.remove();
  }, [cancel]);

  const unfreeze = () => {
    if (still && owned.delete(still.uri)) releaseScrawlCapture(still.uri);
    marks.current.clear();
    setStill(null);
    setHasInk(false);
    setReady(false);
  };

  const change = (event: ScrawlChange) => {
    const id = event.markIds.at(-1);
    if (event.reason === "draw" && id !== undefined) {
      marks.current.set(id, { atMs: elapsed(), tool: event.tool });
    } else {
      for (const key of marks.current.keys())
        if (!event.markIds.includes(key)) marks.current.delete(key);
    }
    setHasInk(marks.current.size > 0);
    setNotice(null);
  };

  const save = (after?: (selected: readonly ScrawlFrame[]) => void) => {
    const view = canvas.current;
    if (!still || !hasInk) {
      unfreeze();
      after?.(frames);
      return;
    }
    if (!view || !ready) {
      setNotice(captureFailed);
      return;
    }
    run(view.capture, (image) => {
      const strokes = image.markIds.flatMap((id) => marks.current.get(id) ?? []);
      const frame = {
        atMs: strokes.at(-1)?.atMs ?? elapsed(),
        uri: image.uri,
        sizeBytes: image.sizeBytes,
        mimeType: image.mimeType,
        marks: strokes,
        markCount: strokes.length,
      };
      if (!strokes.length || !canAddScrawlScreen(frames, frame)) {
        if (owned.delete(image.uri)) releaseScrawlCapture(image.uri);
        setNotice(strokes.length ? limit : captureFailed);
        return;
      }
      const selected = [...frames, frame];
      setFrames(selected);
      unfreeze();
      after?.(selected);
    });
  };

  const finish = useStableCallback((automatic = false) => {
    if (review.props) return;
    const transcript = narration?.transcript;
    const voiceStartMs = voiceStart.current;
    const durationMs = Math.max(elapsed(), voiceStartMs + (transcript?.durationMs ?? 0));
    const open = (selected: readonly ScrawlFrame[]) => {
      if (!selected.length) {
        setNotice(
          transcript
            ? gt`Narration saved. Tap the pencil to choose a view.`
            : gt`No screenshots were captured. Nothing was sent.`,
        );
        return;
      }
      review.open({
        payload: buildScrawlScreenPayload({
          id: uuidv4(),
          frames: selected,
          transcript,
          voiceStartMs,
          durationMs,
        }),
        partial: false,
      });
    };
    // Stop on a deliberately frozen screen keeps its masked JPEG. Browsing and a
    // pending freeze never opt the newly visible page into the walkthrough.
    if (still && ready && !hasInk && transcript && (!automatic || narration.view === still)) {
      const { atMs, uri, mimeType, sizeBytes } = still;
      const frame = { atMs, uri, mimeType, sizeBytes, shownUntilMs: durationMs };
      if (!canAddScrawlScreen(frames, frame)) {
        setNotice(limit);
        return;
      }
      retained.current = uri;
      open([...frames, frame]);
    } else save(open);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- automatic stop can finish during a native save; wait for its selected frames to commit
  useLayoutEffect(() => {
    if (!narration || narration.transcript === reviewed.current || busy || (still && !ready))
      return;
    reviewed.current = narration.transcript;
    finish(true);
  }, [busy, narration, finish, ready, still]);

  const choose = (next: ScrawlTool) => {
    if (busy) return;
    if (next === "scroll" || (still && next === tool)) save();
    else if (still) setTool(next);
    else freeze(next);
  };

  if (review.props) return <ScrawlReview {...review.props} />;

  return (
    <View
      pointerEvents={still || busy ? "auto" : "box-none"}
      className="absolute inset-0"
      accessibilityViewIsModal={!!still}
      onAccessibilityEscape={cancel}
    >
      {still ? (
        <View
          className="absolute inset-0 bg-screen"
          pointerEvents={
            busy || (voice.isBusy && voice.state.phase !== "recording") ? "none" : "auto"
          }
        >
          <ScrawlStill
            key={still.uri}
            ref={canvas}
            source={still}
            tool={tool}
            onChange={change}
            onReady={(loaded) => {
              if (!owned.has(still.uri) || retained.current === still.uri) return;
              if (loaded) setReady(true);
              else {
                unfreeze();
                setNotice(gt`Layout changed. Previous screenshots are saved for review.`);
              }
            }}
            onLimit={() => setNotice(gt`Mark limit reached. Undo or clear marks to continue.`)}
          />
        </View>
      ) : null}
      <ScrawlScreenControls
        voice={voice}
        tool={still ? tool : "scroll"}
        busy={busy || (!!still && !ready)}
        hasInk={hasInk}
        hasNarration={!!narration}
        count={frames.length}
        notice={notice}
        threadTitle={review.threadTitle ?? gt`this thread`}
        onCancel={cancel}
        onReview={() => (voice.state.phase === "recording" ? voice.stop() : finish())}
        onStart={() => {
          setNotice(null);
          if (!voice.start()) setNotice(gt`Voice input is unavailable.`);
        }}
        onTool={choose}
        onUndo={() => canvas.current?.undo()}
        onClear={() => canvas.current?.clear()}
      />
    </View>
  );
}
