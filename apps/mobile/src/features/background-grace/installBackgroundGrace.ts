import { createBackgroundGrace } from "@t3tools/client-runtime/background-grace";
import { directSends } from "@t3tools/client-runtime/state/direct-sends";
import { setPollingPaused } from "@t3tools/client-runtime/state/polling";
import * as Option from "effect/Option";
import type * as Atom from "effect/reactivity/Atom";
import { Platform } from "react-native";

import { isAppForeground, subscribeAppState } from "../../lib/appState";
import { appAtomRegistry } from "../../state/atom-registry";
import { composerAttachmentUploadsAtom } from "../../state/composer-attachment-uploads";
import { flushThreadOutbox, threadOutboxManager } from "../../state/thread-outbox";
import { flushComposerDrafts } from "../../state/use-composer-drafts";
import {
  dispatchingQueuedMessageIdsAtom,
  editingQueuedMessageIdsAtom,
} from "../../state/use-thread-outbox";
import { decisionSubmissionsAtom } from "../decision-inbox/decisionInboxStore";
import { recordBackgroundTime } from "../diagnostics/powerTelemetryReporter";
import { voiceInputAtom } from "../voice-input/VoiceInputProvider";
import { backgroundWork, type BackgroundWork } from "./backgroundWork";

// Looked up, not read: reading would create a recorder for someone who never dictated.
const voiceSession = () => {
  const held = appAtomRegistry.getNodes().get(voiceInputAtom)?.valueOption() as
    | Option.Option<Atom.Type<typeof voiceInputAtom>>
    | undefined;
  return held && Option.isSome(held) ? held.value.session : null;
};

function currentWork() {
  const editing = appAtomRegistry.get(editingQueuedMessageIdsAtom);
  return backgroundWork({
    dictationPhase: voiceSession()?.getSnapshot().state.phase ?? "idle",
    isSendingMessage: Object.keys(appAtomRegistry.get(dispatchingQueuedMessageIdsAtom)).length > 0,
    waitingSince: Object.values(
      appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
    )
      .flat()
      .filter((message) => !editing[message.messageId])
      .map((message) => message.createdAt),
    uploads: Object.values(appAtomRegistry.get(composerAttachmentUploadsAtom)),
    decisions: Object.values(appAtomRegistry.get(decisionSubmissionsAtom)),
    directSends: directSends.count(),
    now: Date.now(),
  });
}

function endBackgroundTime(): void {
  // Lazy, as for the other bridges: loading `expo` at module scope breaks Node tests.
  void import("expo").then(({ requireOptionalNativeModule }) =>
    requireOptionalNativeModule<{ endBackgroundGrace?: () => Promise<void> }>(
      "T3NativeControls",
    )?.endBackgroundGrace?.(),
  );
}

/** iOS ends the time itself after about this long, and the app cannot see when. */
const IOS_LIMIT_SECONDS = 30;

/** Lets iOS suspend the app soon after it leaves the screen, unless something is still in flight. */
export function installBackgroundGrace(): () => void {
  let visit: { readonly since: number; readonly work: Set<BackgroundWork> } | null = null;
  const report = () => {
    if (visit === null) return;
    const seconds = Math.min((Date.now() - visit.since) / 1000, IOS_LIMIT_SECONDS);
    recordBackgroundTime(seconds, [...visit.work]);
    visit = null;
  };
  const grace = createBackgroundGrace({
    isBusy: () => {
      const work = currentWork();
      for (const kind of work) visit?.work.add(kind);
      return work.length > 0;
    },
    save: () => Promise.allSettled([flushComposerDrafts(), flushThreadOutbox()]),
    end: () => {
      endBackgroundTime();
      report();
    },
  });
  const changed = () => grace.workChanged();
  let watching: ReadonlyArray<() => void> = [];

  const returned = () => {
    setPollingPaused(false);
    grace.returned();
    report();
    for (const stop of watching) stop();
    watching = [];
  };
  const update = () => {
    if (isAppForeground()) return returned();
    setPollingPaused(true);
    if (Platform.OS !== "ios" || watching.length > 0) return;
    visit = { since: Date.now(), work: new Set() };
    grace.entered();
    const session = voiceSession();
    watching = [
      appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, changed),
      appAtomRegistry.subscribe(threadOutboxManager.queuedMessagesByThreadKeyAtom, changed),
      appAtomRegistry.subscribe(composerAttachmentUploadsAtom, changed),
      appAtomRegistry.subscribe(decisionSubmissionsAtom, changed),
      directSends.subscribe(changed),
      ...(session ? [session.subscribe(changed)] : []),
    ];
  };
  const unsubscribe = subscribeAppState(update);
  // An update can restart JS while the app is in the background, with iOS's time still running.
  update();
  return () => {
    unsubscribe();
    returned();
  };
}
