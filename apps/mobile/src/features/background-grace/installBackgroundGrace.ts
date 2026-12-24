import { createBackgroundGrace } from "@t3tools/client-runtime/background-grace";
import { setPollingPaused } from "@t3tools/client-runtime/state/polling";
import * as Option from "effect/Option";
import type * as Atom from "effect/reactivity/Atom";
import { AppState, Platform } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";
import { composerAttachmentUploadsAtom } from "../../state/composer-attachment-uploads";
import { flushThreadOutbox, threadOutboxManager } from "../../state/thread-outbox";
import { flushComposerDrafts } from "../../state/use-composer-drafts";
import {
  dispatchingQueuedMessageIdsAtom,
  editingQueuedMessageIdsAtom,
} from "../../state/use-thread-outbox";
import { voiceInputAtom } from "../voice-input/VoiceInputProvider";
import { backgroundWork } from "./backgroundWork";
import { markupsBeingSentAtom } from "./markupsBeingSent";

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
    markupsBeingSent: appAtomRegistry.get(markupsBeingSentAtom),
    now: Date.now(),
  });
}

/** iOS keeps the app running after it leaves the screen only while this has a reason for it. */
export function installBackgroundGrace(): () => void {
  const grace = createBackgroundGrace({
    isBusy: () => currentWork().length > 0,
    save: () => Promise.allSettled([flushComposerDrafts(), flushThreadOutbox()]),
    end: () => {
      // Lazy, as for the other bridges: loading `expo` at module scope breaks Node tests.
      void import("expo").then(({ requireOptionalNativeModule }) =>
        requireOptionalNativeModule<{ endBackgroundGrace?: () => Promise<void> }>(
          "T3NativeControls",
        )?.endBackgroundGrace?.(),
      );
    },
  });
  let watching: ReadonlyArray<() => void> = [];

  const onState = (state: string) => {
    if (state === "active") {
      setPollingPaused(false);
      grace.returned();
      for (const stop of watching) stop();
      watching = [];
    } else if (state === "background" && watching.length === 0) {
      setPollingPaused(true);
      if (Platform.OS !== "ios") return;
      grace.entered();
      const changed = () => grace.workChanged();
      const session = voiceSession();
      watching = [
        appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, changed),
        appAtomRegistry.subscribe(threadOutboxManager.queuedMessagesByThreadKeyAtom, changed),
        appAtomRegistry.subscribe(composerAttachmentUploadsAtom, changed),
        appAtomRegistry.subscribe(markupsBeingSentAtom, changed),
        ...(session ? [session.subscribe(changed)] : []),
      ];
    }
  };
  const subscription = AppState.addEventListener("change", onState);
  // An update can restart JS while the app is in the background, with iOS's time still running.
  if (AppState.currentState === "background") onState("background");
  return () => {
    subscription.remove();
    onState("active");
  };
}
