import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import { queuedRunEditDraftId, useComposerDraftStore } from "../../composerDraftStore";
import { noteQueuedEditTyping, queuedEditSource, startQueuedEditTyping } from "./queuedEditTyping";

const openEdit = (runId: string, text: string) => {
  const target = queuedRunEditDraftId(
    { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") },
    runId,
  );
  /** Any writer but the message box: a suggestion, a decision, the stash, a pull request task. */
  const fill = (prompt: string) => useComposerDraftStore.getState().setPrompt(target, prompt);
  fill(text);
  startQueuedEditTyping(target, text);
  const type = (prompt: string) => {
    noteQueuedEditTyping(target, prompt);
    fill(prompt);
  };
  return { target, fill, type };
};

it("vouches for what the message box itself produced", () => {
  const { target, type } = openEdit("typed", "ship");
  expect(queuedEditSource(target)).toBe("web");
  type("ship i");
  type("ship it");
  expect(queuedEditSource(target)).toBe("web");
});

it("never vouches for text that anything else put in the edit, even after more typing", () => {
  const { target, fill, type } = openEdit("filled", "wait");
  fill("wait\n\nApproved, ship it");
  expect(queuedEditSource(target)).toBeUndefined();
  type("wait\n\nApproved, ship it now");
  expect(queuedEditSource(target)).toBeUndefined();
  // Emptying the box takes the filled text with it.
  type("");
  type("no");
  expect(queuedEditSource(target)).toBe("web");
});

it("does not vouch for an edit it did not see open, as after a reload", () => {
  const target = queuedRunEditDraftId(
    { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") },
    "reloaded",
  );
  noteQueuedEditTyping(target, "yes");
  useComposerDraftStore.getState().setPrompt(target, "yes");
  expect(queuedEditSource(target)).toBeUndefined();
});
