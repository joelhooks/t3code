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

function jumpStep(
  request: ThreadJumpRequest,
  state: EnvironmentThreadState,
  pages: number,
  loadFailed: boolean,
): ThreadJumpHistory | { readonly _tag: "load"; readonly input: LoadEarlierThreadHistoryInput } {
  const { history } = state;
  const rows = Option.getOrNull(state.data)?.visibleTurnItems;
  if (state.status === "deleted") return MISSING;
  // A saved copy can be missing newer rows or about to be replaced by the sync.
  if (isThreadCatchingUp(state)) return LOADING;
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
  if (history.loading) return LOADING;
  if (history.error !== null || Option.isSome(state.error) || loadFailed) return TOO_FAR;
  if (!rows || state.status !== "live") return LOADING;
  const fold = rows.findLast((row) => row.item.deferredWork?.deferredTurn === true);
  const gap = history.gaps?.at(-1);
  if (!fold && !gap && !history.hasMoreHistory) return MISSING;
  if (pages >= 10) return TOO_FAR;
  const page = { threadId: request.threadId, singlePage: true };
  return {
    _tag: "load",
    input: fold
      ? { ...page, workAnchorId: fold.sourceItemId }
      : request.kind === "message"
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
      let loading = false;
      let loadFailed = false;
      let done = false;
      get.addFinalizer(() => {
        done = true;
      });
      const advance = () => {
        if (done || loading) return;
        const snapshot = get.once(state);
        const step = jumpStep(request, snapshot, pages, loadFailed);
        if (step._tag === "loading") return;
        if (step._tag !== "load") {
          done = true;
          get.setSelf(step);
          return;
        }
        loading = true;
        void runAtomCommand(
          get.registry,
          loadEarlier,
          { environmentId: request.environmentId, input: step.input },
          { label: "load deep-linked thread history", reportFailure: false },
        ).then((result) => {
          if (done) return;
          loading = false;
          // A concurrent load will publish its own state. Don't spin or spend a page on it.
          if (
            result._tag === "Success" &&
            result.value._tag === "busy" &&
            get.once(state) === snapshot
          )
            return;
          loadFailed =
            result._tag === "Failure" ||
            result.value._tag === "error" ||
            result.value._tag === "noop";
          if (result._tag === "Success" && result.value._tag === "loaded") pages++;
          advance();
        });
      };
      get.subscribe(state, advance);
      queueMicrotask(advance);
      return LOADING;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`thread-jump:${request.key}`));
  });
}
