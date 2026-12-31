// oxlint-disable effecttsgo/global-timers -- The jump atom waits outside an Effect runtime.
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { HtmlRenderReference } from "@t3tools/shared/htmlRender";
import { htmlRenderFromToolItem, sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";

import { runAtomCommand } from "./runtime.ts";
import type {
  createThreadEnvironmentAtoms,
  LoadEarlierThreadHistoryInput,
} from "./threadCommands.ts";
import { isThreadCatchingUp, type EnvironmentThreadState } from "./threadState.ts";

export type ThreadJumpTarget =
  | { readonly kind: "message"; readonly messageId: MessageId }
  | { readonly kind: "preview"; readonly attachmentId: string };

export type ThreadJumpRequest = ScopedThreadRef & ThreadJumpTarget & { readonly key: string };

export type ThreadJumpHistory =
  | { readonly _tag: "loading" }
  | { readonly _tag: "found"; readonly render?: HtmlRenderReference }
  | { readonly _tag: "failed"; readonly message: string };

const LOADING = { _tag: "loading" } as const;
const TOO_FAR = {
  _tag: "failed",
  message: msg("This is too far back to jump to. Scroll up to find it."),
} as const;
const MISSING = { _tag: "failed", message: msg("This is no longer in the chat.") } as const;
export const THREAD_JUMP_LOAD_ERROR = msg(
  "Couldn't load this part of the chat. Tap the link again.",
);
const LOAD_FAILED = { _tag: "failed", message: THREAD_JUMP_LOAD_ERROR } as const;
const MAX_PAGES = 10;
const MAX_FOLDS = 10;
const MAX_NOOP_RETRIES = 2;
const SAVED_COPY_MS = 5_000;
const STALL_MS = 20_000;

function isConfirmed(state: EnvironmentThreadState) {
  return state.status === "live" && !isThreadCatchingUp(state) && Option.isNone(state.error);
}

function loadedTarget(
  request: ThreadJumpRequest,
  state: EnvironmentThreadState,
): ThreadJumpHistory | undefined {
  const rows = Option.getOrNull(state.data)?.visibleTurnItems;
  for (const { item } of rows ?? []) {
    if (request.kind === "preview") {
      if (item.type !== "dynamic_tool" || item.status !== "completed") continue;
      const render = htmlRenderFromToolItem(item);
      if (render?.attachmentId === request.attachmentId) return { _tag: "found", render };
    } else if (
      ((item.type === "user_message" || item.type === "assistant_message") &&
        item.messageId === request.messageId) ||
      (String(item.id) === request.messageId &&
        (item.type === "proposed_plan" ||
          (item.type === "dynamic_tool" &&
            item.status === "completed" &&
            sentMessageFromToolItem(item) !== undefined)))
    ) {
      return { _tag: "found" };
    }
  }
}

function jumpStep(
  request: ThreadJumpRequest,
  state: EnvironmentThreadState,
  pages: number,
  folds: number,
): ThreadJumpHistory | { readonly _tag: "load"; readonly input: LoadEarlierThreadHistoryInput } {
  if (state.status === "deleted") return MISSING;
  if (!isConfirmed(state)) return LOADING;
  const found = loadedTarget(request, state);
  if (found) return found;
  const { history } = state;
  const rows = Option.getOrNull(state.data)?.visibleTurnItems;
  if (history.loading || !rows) return LOADING;
  const fold =
    request.kind === "message"
      ? rows.findLast((row) => row.item.deferredWork?.deferredTurn === true)
      : undefined;
  const gap = history.gaps?.at(-1);
  if (!fold && !gap && !history.hasMoreHistory) return MISSING;
  const canPage = (gap || history.hasMoreHistory) && pages < MAX_PAGES;
  const page = { threadId: request.threadId, singlePage: true };
  // Ask for the page around the message first, then alternate with turns that may hide it.
  if (fold && folds < MAX_FOLDS && (!canPage || folds < pages)) {
    return { _tag: "load", input: { ...page, workAnchorId: fold.sourceItemId } };
  }
  if (!canPage) return pages >= MAX_PAGES ? TOO_FAR : LOAD_FAILED;
  return {
    _tag: "load",
    input:
      request.kind === "message"
        ? { ...page, throughEntryId: request.messageId, detach: true }
        : gap
          ? { ...page, gapSeamItemId: gap.seamItemId }
          : page,
  };
}

/** One search per activation, shared by the chat and its timeline while the jump is pending. */
export function createThreadJumpHistoryAtom(
  stateAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadState>,
  loadEarlier: ReturnType<typeof createThreadEnvironmentAtoms>["loadEarlierHistory"],
) {
  const idle = Atom.make<ThreadJumpHistory>(LOADING);
  return Atom.family((request: ThreadJumpRequest | null) => {
    if (request === null) return idle;
    const state = stateAtom(request);
    return Atom.make((get): ThreadJumpHistory => {
      let pages = 0;
      let folds = 0;
      let noopRetries = 0;
      let loading = false;
      const initial = get.once(state);
      let syncSequence = Option.isSome(initial.data) ? initial.sequence : -1;
      let synced = isConfirmed(initial);
      let waitingForPage = initial.history.loading;
      const controller = new AbortController();
      let savedTimer: ReturnType<typeof setTimeout>;
      let stallTimer: ReturnType<typeof setTimeout>;
      const clearTimers = () => {
        clearTimeout(savedTimer);
        clearTimeout(stallTimer);
      };
      const stop = () => {
        clearTimers();
        controller.abort();
      };
      const finish = (outcome: ThreadJumpHistory) => {
        stop();
        get.setSelf(outcome);
      };
      const restartTimers = () => {
        clearTimers();
        savedTimer = setTimeout(() => {
          // A saved copy can prove a hit, but only a confirmed sync can prove a miss.
          const saved = loadedTarget(request, get.once(state));
          if (saved) finish(saved);
        }, SAVED_COPY_MS);
        stallTimer = setTimeout(() => finish(LOAD_FAILED), STALL_MS);
      };
      restartTimers();
      get.addFinalizer(stop);
      const advance = () => {
        if (controller.signal.aborted || loading) return;
        const snapshot = get.once(state);
        // Stream retries can alternate errors and sync forever without applying anything.
        const confirmed = isConfirmed(snapshot);
        const syncProgress = confirmed
          ? !synced
          : Option.isSome(snapshot.data) && snapshot.sequence > syncSequence;
        const pageFinished =
          waitingForPage && !snapshot.history.loading && snapshot.history.error === null;
        if (syncProgress || pageFinished) restartTimers();
        synced ||= confirmed;
        if (Option.isSome(snapshot.data)) syncSequence = Math.max(syncSequence, snapshot.sequence);
        waitingForPage = snapshot.history.loading;
        const step = jumpStep(request, snapshot, pages, folds);
        if (step._tag === "loading") return;
        if (step._tag !== "load") return finish(step);
        loading = true;
        void runAtomCommand(
          get.registry,
          loadEarlier,
          { environmentId: request.environmentId, input: step.input },
          {
            label: "load deep-linked thread history",
            reportFailure: false,
            signal: controller.signal,
          },
        ).then((result) => {
          if (controller.signal.aborted) return;
          loading = false;
          const outcome = result._tag === "Success" ? result.value._tag : "error";
          if (outcome === "busy" && get.once(state) === snapshot) return;
          if (outcome === "loaded") {
            if (step.input.workAnchorId === undefined) pages++;
            else folds++;
            restartTimers();
          } else if (outcome === "noop") {
            // A replacement snapshot invalidates the in-flight page, even with the same cursor.
            if (get.once(state) === snapshot || ++noopRetries > MAX_NOOP_RETRIES)
              return finish(LOAD_FAILED);
          } else if (outcome === "error") {
            return finish(LOAD_FAILED);
          }
          advance();
        });
      };
      get.subscribe(state, advance);
      queueMicrotask(advance);
      return LOADING;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-jump:${request.key}`));
  });
}
