import {
  classifyDecisionInboxFailure,
  createDecisionInboxEnvironmentCommands,
  decisionAfterInSection,
  decisionAnswerSummaryLabel,
  decisionDraftKey,
  decisionDraftStoreKey,
  offerDecisionUndo,
  decisionItemKey,
  editDecisionNote,
  groupDecisionInboxItems,
  mergeDecisionInboxState,
  parseCachedDecisionInbox,
  prepareDecisionAnswerRequest,
  resolveDecisionAction,
  resolveDecisionAnswerDraft,
  resolveDecisionInboxLiveState,
  withDecisionReopened,
  withDecisionStatus,
  type DecisionAnswerDraft,
  type DecisionInboxFailure,
  type DecisionQueueSelection,
} from "@t3tools/client-runtime/cartridges";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  environmentSessionGenerationAtom,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { sideChatHasStarted } from "@t3tools/client-runtime/unconfirmed-side-chat-fork";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DecisionInboxItem,
  DecisionInboxListResponse,
} from "@t3tools/contracts/decisionInbox";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useAtomValue } from "@effect/atom-react";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Crypto from "expo-crypto";
import * as Haptics from "expo-haptics";
import { msg } from "gt-react-native";
import { AppState } from "react-native";

import { inboxAnswered, tap } from "../diagnostics/uiTapCounts";
import { connectionAtomRuntime } from "../../connection/runtime";
import type { MessageResolver } from "../../i18n/messages";
import { dismissKeyboard } from "../../lib/dismissKeyboard";
import { createCacheSave, saveDecisionInbox } from "../../persistence/cache-save";
import * as MobileDatabase from "../../persistence/mobile-database";
import { appAtomRegistry } from "../../state/atom-registry";
import { createPolledResource, type PolledState } from "../../state/polled-resource";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { useConfiguredHomeThread } from "../threads/homeThread";
import {
  clearDecisionSideChatLink,
  getDecisionSideChatLinkForItem,
  syncDecisionSideChatItems,
} from "./decisionSideChatStore";
import {
  INITIAL_DECISION_TRANSITION,
  applyDecisionNavigationTransition,
  clearPinnedSelectionIfMatches,
  pinAcceptedTransition,
  preparePendingTransition,
  type DecisionTransitionKind,
  type DecisionTransitionState,
} from "./decisionInboxTransitions";

const CACHE_KEY = "latest";
const ACCEPTED_HOLD_MS = 220;
const TOAST_DURATION_MS = 4_000;
const QUIET = { reportFailure: false, reportDefect: false } as const;

const decisionInboxCommands = createDecisionInboxEnvironmentCommands(connectionAtomRuntime);

// Shown until the first read lands, so Inbox opens with cached items already in place.
const cachedInboxAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime
    .atom(
      Effect.gen(function* () {
        const database = yield* MobileDatabase.MobileDatabase;
        const raw = yield* database.loadCache(environmentId, "decision-inbox", CACHE_KEY);
        const parsed = parseCachedDecisionInbox(
          Option.getOrNull(raw),
          yield* Clock.currentTimeMillis,
        );
        if (parsed !== null) {
          void Promise.resolve().then(() => syncDecisionSideChatItems(environmentId, parsed.items));
        }
        return parsed;
      }).pipe(Effect.orElseSucceed(() => null)),
    )
    .pipe(Atom.keepAlive, Atom.withLabel(`mobile:decision-inbox-cache:${environmentId}`)),
);
const NO_CACHED_INBOX = Atom.make(AsyncResult.success<DecisionInboxListResponse | null>(null));
const NO_LIVE_INBOX = Atom.make(AsyncResult.initial<DecisionInboxListResponse, never>());

const persistInbox = createCacheSave(connectionAtomRuntime, {
  label: "mobile:decision-inbox-cache:persist",
  save: saveDecisionInbox,
});

const confirmedPollSessions = new WeakMap<DecisionInboxListResponse, number>();

const liveInboxAtom = Atom.family((environmentId: EnvironmentId) => {
  const liveAtom = serverEnvironment.decisionInboxLive({ environmentId, input: undefined });
  const sessionGenAtom = environmentSessionGenerationAtom(connectionAtomRuntime, environmentId);
  let lastLiveResponse: DecisionInboxListResponse | null = null;
  let lastSessionGen: number | null = null;
  let confirmedSession: number | null = null;
  return Atom.make((get) => {
    const sessionGen = get(sessionGenAtom);
    const result = get(liveAtom);
    if (lastSessionGen !== null && lastSessionGen !== sessionGen && AsyncResult.isFailure(result)) {
      lastSessionGen = sessionGen;
      get.registry.schedulerAsync.makeDispatcher().scheduleTask(() => {
        if (AsyncResult.isFailure(get.once(liveAtom))) get.refresh(liveAtom);
      }, 0);
      return result;
    }
    lastSessionGen = sessionGen;
    if (AsyncResult.isSuccess(result) && result.value !== lastLiveResponse) {
      const response = result.value;
      lastLiveResponse = response;
      confirmedSession = sessionGen;
      get.registry.schedulerAsync.makeDispatcher().scheduleTask(() => {
        persistInbox({ environmentId, response, refresh: response.unchanged === true });
        syncDecisionSideChatItems(environmentId, response.items);
      }, 0);
    }
    const live = resolveDecisionInboxLiveState(result);
    if (live.status === "live" || live.status === "unsupported") {
      const subscription = AppState.addEventListener("change", (state) => {
        if (
          state !== "background" ||
          get.once(environmentPresentations.connectionPhaseAtom(environmentId)) !== "connected" ||
          get.once(sessionGenAtom) !== sessionGen
        )
          return;

        const response =
          live.status === "live" ? live.response : confirmedPoll(environmentId, sessionGen);
        if (response?.source == null || (live.status === "live" && confirmedSession !== sessionGen))
          return;
        persistInbox({ environmentId, response, refresh: true });
      });
      get.addFinalizer(() => subscription.remove());
    }
    return result;
  }).pipe(Atom.withLabel(`mobile:decision-inbox-live:${environmentId}`));
});

const polledDecisionInbox = createPolledResource({
  label: "mobile:decision-inbox",
  intervalMs: 30_000,
  environmentId: EnvironmentId.make,
  read: (key) =>
    runAtomCommand(
      appAtomRegistry,
      decisionInboxCommands.list,
      { environmentId: EnvironmentId.make(key), input: undefined },
      QUIET,
    ),
  onValue: (key, response) => {
    const envId = EnvironmentId.make(key);
    confirmedPollSessions.set(
      response,
      appAtomRegistry.get(environmentSessionGenerationAtom(connectionAtomRuntime, envId)),
    );
    persistInbox({ environmentId: envId, response });
    syncDecisionSideChatItems(envId, response.items);
  },
});

function confirmedPoll(environmentId: EnvironmentId, sessionGen: number) {
  const { value, error } = appAtomRegistry.get(polledDecisionInbox.stateAtom(environmentId));
  return !error && value && confirmedPollSessions.get(value) === sessionGen ? value : null;
}

function retryLiveInboxIfFailed(environmentId: EnvironmentId): void {
  const liveAtom = serverEnvironment.decisionInboxLive({ environmentId, input: undefined });
  const current = appAtomRegistry.get(liveAtom);
  // Unsupported stays unsupported for the life of the session; sessionGen retries on reconnect.
  if (resolveDecisionInboxLiveState(current).status === "error") {
    appAtomRegistry.refresh(liveAtom);
  }
}

function isLiveInboxStreamActive(environmentId: EnvironmentId): boolean {
  const liveAtom = serverEnvironment.decisionInboxLive({ environmentId, input: undefined });
  return AsyncResult.isSuccess(appAtomRegistry.get(liveAtom));
}

export const decisionInbox = {
  ...polledDecisionInbox,
  refresh: (key: string): Promise<void> => {
    retryLiveInboxIfFailed(EnvironmentId.make(key));
    return polledDecisionInbox.refresh(key);
  },
};

export interface MobileDecisionInboxState extends PolledState<DecisionInboxListResponse> {
  /** True once a live server read has settled (either value or error), not just local SQLite cache. */
  readonly liveLoaded: boolean;
}

export function useLiveDecisionInbox(environmentId: EnvironmentId | null) {
  return resolveDecisionInboxLiveState(
    useAtomValue(environmentId === null ? NO_LIVE_INBOX : liveInboxAtom(environmentId)),
  );
}

export function useDecisionInbox(
  environmentId: EnvironmentId | null,
  visible: boolean,
): MobileDecisionInboxState {
  const liveState = useLiveDecisionInbox(environmentId);
  const polled = decisionInbox.usePolled(
    environmentId,
    visible && liveState.status === "unsupported",
  );
  const cached = useAtomValue(
    environmentId === null ? NO_CACHED_INBOX : cachedInboxAtom(environmentId),
  );
  const merged = mergeDecisionInboxState({
    live: liveState,
    polled,
    cached: AsyncResult.getOrElse(cached, () => null),
  });
  return {
    value: merged.value,
    error: merged.error,
    liveLoaded: merged.liveLoaded,
  };
}

export interface PendingDecisionInboxDeepLink {
  readonly id: number;
  readonly environmentId: EnvironmentId;
  readonly itemId: string | null;
  readonly refreshed: boolean;
}

/** Pending `/inbox/:environmentId/:itemId` deep-link target waiting for Inbox to mount/load. */
export const pendingDecisionInboxDeepLinkAtom = Atom.make<PendingDecisionInboxDeepLink | null>(
  null,
).pipe(Atom.keepAlive, Atom.withLabel("mobile:decision-inbox-pending-deep-link"));

/** Optional environment override set when a deep link explicitly names an environment. */
export const decisionInboxEnvironmentOverrideAtom = Atom.make<EnvironmentId | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:decision-inbox-environment-override"),
);

let pendingDeepLinkSequence = 0;

export function requestDecisionInboxDeepLink(input: {
  readonly environmentId: EnvironmentId;
  readonly itemId?: string | null | undefined;
}): number {
  pendingDeepLinkSequence += 1;
  const id = pendingDeepLinkSequence;
  const itemId = input.itemId?.trim() || null;
  appAtomRegistry.set(decisionInboxEnvironmentOverrideAtom, input.environmentId);
  appAtomRegistry.set(pendingDecisionInboxDeepLinkAtom, {
    id,
    environmentId: input.environmentId,
    itemId,
    refreshed: itemId === null,
  });
  if (itemId !== null) {
    void decisionInbox.refresh(input.environmentId).finally(() => {
      const current = appAtomRegistry.get(pendingDecisionInboxDeepLinkAtom);
      if (current?.id === id) {
        appAtomRegistry.set(pendingDecisionInboxDeepLinkAtom, { ...current, refreshed: true });
      }
    });
  }
  return id;
}

export function clearPendingDecisionInboxDeepLink(id?: number): void {
  const current = appAtomRegistry.get(pendingDecisionInboxDeepLinkAtom);
  if (current === null) return;
  if (id !== undefined && current.id !== id) return;
  appAtomRegistry.set(pendingDecisionInboxDeepLinkAtom, null);
}

/** Resolves which environment and Home thread back the Inbox tab. */
export function useDecisionInboxTarget() {
  const { homeParent: home, homeLabel } = useConfiguredHomeThread();
  const environments = useWorkspaceEnvironments();
  const environmentOverride = useAtomValue(decisionInboxEnvironmentOverrideAtom);
  const overrideEnvironment =
    environmentOverride === null
      ? null
      : (environments.find((environment) => environment.environmentId === environmentOverride) ??
        null);
  const fallbackEnvironment =
    environments.find((environment) => environment.connectionState === "connected") ??
    environments.find((environment) => environment.isEnabled) ??
    environments[0] ??
    null;
  const environmentId =
    overrideEnvironment?.environmentId ??
    (environmentOverride !== null && environments.length === 0 ? environmentOverride : null) ??
    home?.environmentId ??
    fallbackEnvironment?.environmentId ??
    null;
  const activeEnvironment =
    environmentId === null
      ? null
      : (environments.find((environment) => environment.environmentId === environmentId) ?? null);
  const connected = activeEnvironment?.connectionState === "connected";
  return {
    environmentId,
    home,
    homeLabel,
    connected,
  };
}

/** Urgent (`now`) decision count for the workspace tab badge. */
export function useDecisionInboxUrgentCount(): number {
  const { environmentId } = useDecisionInboxTarget();
  const inbox = useDecisionInbox(environmentId, true);
  return groupDecisionInboxItems(inbox.value?.items ?? []).now.length;
}

/** Unsent answers. Kept outside the view so asking Home or switching tabs preserves picks. */
export const decisionDraftsAtom = Atom.make<Readonly<Record<string, DecisionAnswerDraft>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:decision-inbox-drafts"),
);

const decisionSubmissionKeys = new Map<string, { readonly terms: string; readonly key: string }>();

function getOrCreateDecisionSubmissionKey(storeKey: string, terms: string): string {
  const existing = decisionSubmissionKeys.get(storeKey);
  if (existing !== undefined && existing.terms === terms) return existing.key;
  const created = Crypto.randomUUID();
  decisionSubmissionKeys.set(storeKey, { terms, key: created });
  return created;
}

export function setDecisionDraft(key: string, draft: DecisionAnswerDraft): void {
  decisionSubmissionKeys.delete(key);
  appAtomRegistry.set(decisionDraftsAtom, {
    ...appAtomRegistry.get(decisionDraftsAtom),
    [key]: draft,
  });
}

function clearDecisionDraft(key: string): void {
  decisionSubmissionKeys.delete(key);
  const { [key]: _cleared, ...rest } = appAtomRegistry.get(decisionDraftsAtom);
  appAtomRegistry.set(decisionDraftsAtom, rest);
}

/** Clears only the card's unsent note draft once queued to side chat, keeping any selected choices. */
export function clearDecisionDraftNote(key: string): void {
  decisionSubmissionKeys.delete(key);
  const current = appAtomRegistry.get(decisionDraftsAtom)[key];
  if (current === undefined || current.note.length === 0) return;
  appAtomRegistry.set(decisionDraftsAtom, {
    ...appAtomRegistry.get(decisionDraftsAtom),
    [key]: editDecisionNote(current, "", "unverified"),
  });
}

/** Drops choices/rows when terms change while preserving any note the user already typed. */
function resetDecisionDraftSelections(key: string): void {
  decisionSubmissionKeys.delete(key);
  const current = appAtomRegistry.get(decisionDraftsAtom)[key];
  if (current === undefined) return;
  appAtomRegistry.set(decisionDraftsAtom, {
    ...appAtomRegistry.get(decisionDraftsAtom),
    [key]: { ...current, terms: "", values: {}, rows: [] },
  });
}

export type DecisionSubmission =
  | { readonly tag: "submitting"; readonly action: "answer" | "defer" }
  | {
      readonly tag: "accepted";
      readonly settlement: "admitted" | "recorded";
      readonly label: string;
    }
  | {
      readonly tag: "failed";
      readonly failure: DecisionInboxFailure;
      readonly effect: "not-applied" | "unknown";
    };

/** In-flight and failed submissions keyed by environment and item so tab switches never drop errors. */
export const decisionSubmissionsAtom = Atom.make<Readonly<Record<string, DecisionSubmission>>>(
  {},
).pipe(Atom.keepAlive, Atom.withLabel("mobile:decision-inbox-submissions"));

function setDecisionSubmission(storeKey: string, submission: DecisionSubmission): void {
  appAtomRegistry.set(decisionSubmissionsAtom, {
    ...appAtomRegistry.get(decisionSubmissionsAtom),
    [storeKey]: submission,
  });
}

export function clearDecisionSubmission(storeKey: string): void {
  const current = appAtomRegistry.get(decisionSubmissionsAtom);
  if (!(storeKey in current)) return;
  const { [storeKey]: _cleared, ...rest } = current;
  appAtomRegistry.set(decisionSubmissionsAtom, rest);
}

function cleanupDecisionSideChatAfterAnswer(
  environmentId: EnvironmentId,
  item: Pick<DecisionInboxItem, "project" | "itemId">,
): void {
  const link = getDecisionSideChatLinkForItem(environmentId, item);
  if (link === null) return;
  clearDecisionSideChatLink(environmentId, link.decisionKey);
  const shell = appAtomRegistry.get(
    environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, link.threadId)),
  );
  if (shell !== null && shell.archivedAt === null && !sideChatHasStarted(shell)) {
    void runAtomCommand(
      appAtomRegistry,
      threadEnvironment.delete,
      { environmentId, input: { threadId: link.threadId, onlyIfUnused: true } },
      QUIET,
    );
  }
}

/** The currently open item key, persisted across tab switches and fold/unfold transitions. */
export const decisionOpenItemKeyAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:decision-inbox-open-item"),
);

/** Tracks directional card transition choreography and brief accepted-item pinning. */
export const decisionTransitionAtom = Atom.make<DecisionTransitionState>(
  INITIAL_DECISION_TRANSITION,
).pipe(Atom.keepAlive, Atom.withLabel("mobile:decision-inbox-transition"));

export function prepareDecisionTransition(kind: DecisionTransitionKind): void {
  const current = appAtomRegistry.get(decisionTransitionAtom);
  const next = preparePendingTransition(current, kind);
  if (next !== current) {
    appAtomRegistry.set(decisionTransitionAtom, next);
  }
}

function pinAcceptedDecisionSelection(
  environmentId: EnvironmentId,
  selection: DecisionQueueSelection,
): void {
  appAtomRegistry.set(decisionTransitionAtom, pinAcceptedTransition(environmentId, selection));
}

function clearDecisionTransitionPin(itemKey: string): void {
  const current = appAtomRegistry.get(decisionTransitionAtom);
  const next = clearPinnedSelectionIfMatches(current, itemKey);
  if (next !== current) {
    appAtomRegistry.set(decisionTransitionAtom, next);
  }
}

export function setDecisionOpenItemKey(
  itemKey: string | null,
  options?: {
    readonly kind?: DecisionTransitionKind;
    readonly fromKey?: string | null;
  },
): void {
  const currentOpen = appAtomRegistry.get(decisionOpenItemKeyAtom);
  const fromKey = options?.fromKey !== undefined ? options.fromKey : currentOpen;
  const kind = options?.kind ?? "select";
  Atom.batch(() => {
    appAtomRegistry.set(
      decisionTransitionAtom,
      applyDecisionNavigationTransition({ kind, fromKey, toKey: itemKey }),
    );
    appAtomRegistry.set(decisionOpenItemKeyAtom, itemKey);
  });
}

/** Monotonic request counter for scrolling the Inbox queue list back to top on active-tab re-tap. */
export const decisionInboxScrollToTopRequestAtom = Atom.make<number>(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:decision-inbox-scroll-to-top"),
);

/**
 * Standard iOS HIG active-tab re-tap for Inbox: pops an open decision card back to the root
 * queue, or scrolls the root queue to the top when already at root.
 */
export function requestDecisionInboxPopToRoot(): void {
  const open = appAtomRegistry.get(decisionOpenItemKeyAtom);
  if (open !== null) {
    setDecisionOpenItemKey(null);
  }
  appAtomRegistry.set(
    decisionInboxScrollToTopRequestAtom,
    appAtomRegistry.get(decisionInboxScrollToTopRequestAtom) + 1,
  );
}

/** Whether the Waiting section is expanded in the queue. */
export const decisionWaitingExpandedAtom = Atom.make<boolean>(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:decision-inbox-waiting-expanded"),
);

export function setDecisionWaitingExpanded(expanded: boolean): void {
  appAtomRegistry.set(decisionWaitingExpandedAtom, expanded);
}

export interface DecisionInboxToastAction {
  readonly label: string;
  readonly onPress: () => void;
}

export interface DecisionInboxToast {
  readonly id: number;
  readonly message: string;
  readonly tone: "default" | "success" | "warning" | "danger";
  readonly action?: DecisionInboxToastAction;
  readonly environmentId?: EnvironmentId;
}

export const decisionInboxToastAtom = Atom.make<DecisionInboxToast | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:decision-inbox-toast"),
);

let toastSequence = 0;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

export function showDecisionInboxToast(
  message: string,
  tone: DecisionInboxToast["tone"] = "default",
  options?: {
    readonly action?: DecisionInboxToastAction;
    readonly environmentId?: EnvironmentId;
    readonly durationMs?: number;
  },
): void {
  if (toastTimer !== null) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  toastSequence += 1;
  const id = toastSequence;
  const durationMs = options?.durationMs ?? TOAST_DURATION_MS;
  appAtomRegistry.set(decisionInboxToastAtom, {
    id,
    message,
    tone,
    ...(options?.action ? { action: options.action } : {}),
    ...(options?.environmentId ? { environmentId: options.environmentId } : {}),
  });
  toastTimer = setTimeout(() => {
    toastTimer = null;
    if (appAtomRegistry.get(decisionInboxToastAtom)?.id === id) {
      appAtomRegistry.set(decisionInboxToastAtom, null);
    }
  }, durationMs);
}

export function dismissDecisionInboxToast(): void {
  if (toastTimer !== null) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  appAtomRegistry.set(decisionInboxToastAtom, null);
}

function advanceIfStillOpen(currentItemKey: string, nextItemKey: string | null): void {
  const open = appAtomRegistry.get(decisionOpenItemKeyAtom);
  if (open === null || open === currentItemKey) {
    setDecisionOpenItemKey(nextItemKey, { kind: "advance", fromKey: currentItemKey });
  } else {
    clearDecisionTransitionPin(currentItemKey);
  }
}

function waitMs(durationMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, durationMs);
  });
}

function withDecisionSleepingForInvestigation(
  response: DecisionInboxListResponse,
  item: DecisionInboxItem,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): DecisionInboxListResponse {
  const key = decisionItemKey(item);
  const updated = withDecisionStatus(response, item, "deferred");
  return {
    ...updated,
    items: updated.items.map((candidate) =>
      decisionItemKey(candidate) === key
        ? {
            ...candidate,
            snoozeReason: "investigating" as const,
            sideChatRef: { environmentId, threadId },
          }
        : candidate,
    ),
  };
}

export async function undoDecisionAnswer(input: {
  readonly inline: boolean;
  readonly environmentId: EnvironmentId;
  readonly item: DecisionInboxItem;
  readonly submissionKey: string;
  readonly resolve: MessageResolver;
}): Promise<void> {
  const { environmentId, item, submissionKey, resolve } = input;
  const draftStoreKey = decisionDraftStoreKey(environmentId, item);
  const itemKey = decisionItemKey(item);
  if (!input.inline)
    Atom.batch(() => {
      clearDecisionTransitionPin(itemKey);
      prepareDecisionTransition("restore");
    });
  const result = await runAtomCommand(
    appAtomRegistry,
    decisionInboxCommands.undo,
    {
      environmentId,
      input: { itemId: item.itemId, project: item.project, submissionKey },
    },
    QUIET,
  );
  if (result._tag === "Failure") {
    if (isAtomCommandInterrupted(result)) return;
    const failure = classifyDecisionInboxFailure(squashAtomCommandFailure(result));
    if (failure === "closed") {
      clearDecisionSubmission(draftStoreKey);
      showDecisionInboxToast(resolve(msg("Too late to undo")), "warning", { environmentId });
    } else {
      showDecisionInboxToast(resolve(msg("Couldn't undo answer")), "warning", { environmentId });
    }
    void decisionInbox.refresh(environmentId);
    return;
  }

  void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  const previousOpen = appAtomRegistry.get(decisionOpenItemKeyAtom);
  Atom.batch(() => {
    clearDecisionSubmission(draftStoreKey);
    decisionInbox.update(environmentId, (response) => {
      const restored = withDecisionReopened(response, item);
      syncDecisionSideChatItems(environmentId, restored.items);
      return restored;
    });
    if (input.inline) return;
    if (item.urgency !== "now") {
      setDecisionWaitingExpanded(true);
    }
    setDecisionOpenItemKey(itemKey, { kind: "restore", fromKey: previousOpen });
  });
  showDecisionInboxToast(resolve(msg("Answer undone")), "default", { environmentId });
  if (!isLiveInboxStreamActive(environmentId)) void decisionInbox.refresh(environmentId);
}

/**
 * Runs answer/defer in the store so navigating away or switching tabs never drops an in-flight
 * send or swallows its failure notice.
 */
export async function submitDecisionAction(input: {
  readonly environmentId: EnvironmentId;
  readonly selection: DecisionQueueSelection;
  readonly action: "answer" | "defer";
  readonly threadId?: ThreadId;
  readonly resolve: MessageResolver;
}): Promise<void> {
  const { environmentId, selection, action, resolve, threadId } = input;
  const { item } = selection;
  const submission = resolveDecisionAction(item, action, threadId);
  if (!submission) return;
  const itemKey = decisionItemKey(item);
  const draftStoreKey = decisionDraftStoreKey(environmentId, item);
  const draftTerms = decisionDraftKey(item);
  const existing = appAtomRegistry.get(decisionSubmissionsAtom)[draftStoreKey];
  if (existing?.tag === "submitting" || existing?.tag === "accepted") return;

  const next = decisionAfterInSection(selection);
  const nextItemKey = next ? decisionItemKey(next) : null;

  dismissKeyboard();
  Atom.batch(() => {
    setDecisionSubmission(draftStoreKey, { tag: "submitting", action });
    if (submission.advance) prepareDecisionTransition("advance");
  });

  const draft = resolveDecisionAnswerDraft(
    item,
    appAtomRegistry.get(decisionDraftsAtom)[draftStoreKey],
  );

  if (submission.action === "defer") {
    const result = await runAtomCommand(
      appAtomRegistry,
      decisionInboxCommands.defer,
      { environmentId, input: submission.input },
      QUIET,
    );
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) {
        clearDecisionSubmission(draftStoreKey);
        return;
      }
      const failure = classifyDecisionInboxFailure(squashAtomCommandFailure(result));
      if (failure === "closed") {
        clearDecisionSubmission(draftStoreKey);
        decisionInbox.update(environmentId, (response) =>
          withDecisionStatus(response, item, "answered"),
        );
        showDecisionInboxToast(resolve(msg("Answered elsewhere first")), "warning");
        if (submission.advance) advanceIfStillOpen(itemKey, nextItemKey);
        void decisionInbox.refresh(environmentId);
        return;
      }
      setDecisionSubmission(draftStoreKey, {
        tag: "failed",
        failure,
        effect:
          failure === "unconfirmed" || failure === "unavailable" || failure === "unsupported"
            ? "unknown"
            : "not-applied",
      });
      void decisionInbox.refresh(environmentId);
      return;
    }
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    Atom.batch(() => {
      clearDecisionSubmission(draftStoreKey);
      decisionInbox.update(environmentId, (response) => {
        const next = withDecisionStatus(response, item, "deferred");
        syncDecisionSideChatItems(environmentId, next.items);
        return next;
      });
      if (submission.advance) advanceIfStillOpen(itemKey, nextItemKey);
    });
    showDecisionInboxToast(resolve(msg("Moved to Waiting")), "default");
    if (!isLiveInboxStreamActive(environmentId)) void decisionInbox.refresh(environmentId);
    return;
  }

  const submissionKey = getOrCreateDecisionSubmissionKey(draftStoreKey, draftTerms);
  const prepared = await prepareDecisionAnswerRequest(item, draft, {
    submissionKey,
    ...(threadId === undefined ? {} : { threadId }),
  });
  if (!prepared.ok) {
    setDecisionSubmission(draftStoreKey, {
      tag: "failed",
      failure: prepared.reason === "specifics-unreadable" ? "specifics-unreadable" : "rejected",
      effect: "not-applied",
    });
    return;
  }

  const result = await runAtomCommand(
    appAtomRegistry,
    decisionInboxCommands.answer,
    { environmentId, input: prepared.request },
    QUIET,
  );
  if (result._tag === "Failure") {
    if (isAtomCommandInterrupted(result)) {
      clearDecisionSubmission(draftStoreKey);
      return;
    }
    const failure = classifyDecisionInboxFailure(squashAtomCommandFailure(result));
    if (failure === "closed") {
      clearDecisionSubmission(draftStoreKey);
      clearDecisionDraft(draftStoreKey);
      cleanupDecisionSideChatAfterAnswer(environmentId, item);
      decisionInbox.update(environmentId, (response) =>
        withDecisionStatus(response, item, "answered"),
      );
      showDecisionInboxToast(resolve(msg("Answered elsewhere first")), "warning");
      if (submission.advance) advanceIfStillOpen(itemKey, nextItemKey);
      void decisionInbox.refresh(environmentId);
      return;
    }
    if (failure === "specifics-changed" || failure === "rejected") {
      resetDecisionDraftSelections(draftStoreKey);
    }
    setDecisionSubmission(draftStoreKey, {
      tag: "failed",
      failure,
      effect:
        failure === "unconfirmed" || failure === "unavailable" || failure === "unsupported"
          ? "unknown"
          : "not-applied",
    });
    void decisionInbox.refresh(environmentId);
    return;
  }

  if (threadId === undefined) inboxAnswered(draftStoreKey);
  const settlement = result.value.settlement ?? "admitted";
  const summary = decisionAnswerSummaryLabel(item, draft);
  void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  clearDecisionDraft(draftStoreKey);
  Atom.batch(() => {
    setDecisionSubmission(draftStoreKey, {
      tag: "accepted",
      settlement,
      label: summary ?? "",
    });
    if (submission.advance) pinAcceptedDecisionSelection(environmentId, selection);
  });

  const toastMessage =
    settlement === "recorded"
      ? summary
        ? resolve(msg`Recorded · ${{ option: summary }}`)
        : resolve(msg("Recorded"))
      : summary
        ? resolve(msg`Sent · ${{ option: summary }}`)
        : resolve(msg("Sent"));
  const resolvedSubmissionKey = result.value.submissionKey ?? submissionKey;
  const undoUntilMs = result.value.undoUntil ? Date.parse(result.value.undoUntil) : Number.NaN;
  const nowMs = Date.now();
  const canUndo =
    resolvedSubmissionKey.length > 0 && Number.isFinite(undoUntilMs) && undoUntilMs > nowMs + 500;
  let undone = false;
  if (canUndo) {
    const durationMs = undoUntilMs - nowMs;
    const onPress = offerDecisionUndo(appAtomRegistry, draftStoreKey, durationMs, () => {
      if (threadId === undefined) tap("card.undo");
      undone = true;
      if (appAtomRegistry.get(decisionInboxToastAtom)?.action?.onPress === onPress)
        dismissDecisionInboxToast();
      void undoDecisionAnswer({
        environmentId,
        item,
        submissionKey: resolvedSubmissionKey,
        resolve,
        inline: threadId !== undefined,
      });
    });
    showDecisionInboxToast(toastMessage, "success", {
      environmentId,
      durationMs,
      action: { label: resolve(msg("Undo")), onPress },
    });
  } else {
    showDecisionInboxToast(toastMessage, "success", { environmentId });
  }

  await waitMs(ACCEPTED_HOLD_MS);
  if (undone) {
    if (appAtomRegistry.get(decisionSubmissionsAtom)[draftStoreKey]?.tag === "accepted")
      clearDecisionSubmission(draftStoreKey);
    return;
  }

  Atom.batch(() => {
    decisionInbox.update(environmentId, (response) =>
      withDecisionStatus(response, item, "answered"),
    );
    clearDecisionSubmission(draftStoreKey);
    if (submission.advance) advanceIfStillOpen(itemKey, nextItemKey);
  });
  cleanupDecisionSideChatAfterAnswer(environmentId, item);
  if (!isLiveInboxStreamActive(environmentId)) void decisionInbox.refresh(environmentId);
}

/**
 * Finishes a quick-note send to a ticket's side chat: clears the card's note draft, auto-sleeps
 * the item for investigation (falling back to defer on older servers), advances in the section,
 * and surfaces a clear toast even if sleep/defer fails gracefully.
 */
export async function completeDecisionNoteSend(input: {
  readonly environmentId: EnvironmentId;
  readonly selection: DecisionQueueSelection;
  readonly threadId: ThreadId;
  readonly resolve: MessageResolver;
}): Promise<void> {
  const { environmentId, selection, threadId, resolve } = input;
  const { item } = selection;
  const itemKey = decisionItemKey(item);
  const draftStoreKey = decisionDraftStoreKey(environmentId, item);
  const next = decisionAfterInSection(selection);
  const nextItemKey = next ? decisionItemKey(next) : null;

  clearDecisionDraftNote(draftStoreKey);
  dismissKeyboard();
  prepareDecisionTransition("advance");

  const wasAlreadyDeferred = item.status === "deferred";
  if (
    wasAlreadyDeferred &&
    item.snoozeReason === "investigating" &&
    item.sideChatRef?.environmentId === environmentId &&
    item.sideChatRef.threadId === threadId
  ) {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    showDecisionInboxToast(resolve(msg("Note sent to chat")), "default");
    advanceIfStillOpen(itemKey, nextItemKey);
    return;
  }

  const sleepResult = await runAtomCommand(
    appAtomRegistry,
    decisionInboxCommands.sleep,
    {
      environmentId,
      input: {
        itemId: item.itemId,
        project: item.project,
        sideChatRef: { environmentId, threadId },
      },
    },
    QUIET,
  );

  const shouldFallbackToDefer =
    sleepResult._tag === "Failure" &&
    !isAtomCommandInterrupted(sleepResult) &&
    classifyDecisionInboxFailure(squashAtomCommandFailure(sleepResult)) === "unsupported";

  if (shouldFallbackToDefer && wasAlreadyDeferred) {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    showDecisionInboxToast(resolve(msg("Note sent to chat")), "default");
    advanceIfStillOpen(itemKey, nextItemKey);
    return;
  }

  const usedSleep = !shouldFallbackToDefer && sleepResult._tag === "Success";
  const result = shouldFallbackToDefer
    ? await runAtomCommand(
        appAtomRegistry,
        decisionInboxCommands.defer,
        { environmentId, input: { itemId: item.itemId, project: item.project } },
        QUIET,
      )
    : sleepResult;

  if (result._tag === "Failure") {
    if (isAtomCommandInterrupted(result)) {
      showDecisionInboxToast(resolve(msg("Note sent to chat")), "default");
      return;
    }
    const failure = classifyDecisionInboxFailure(squashAtomCommandFailure(result));
    if (failure === "closed") {
      decisionInbox.update(environmentId, (response) =>
        withDecisionStatus(response, item, "answered"),
      );
      showDecisionInboxToast(
        resolve(msg("Note sent to chat · Answered elsewhere first")),
        "warning",
      );
      advanceIfStillOpen(itemKey, nextItemKey);
      void decisionInbox.refresh(environmentId);
      return;
    }
    showDecisionInboxToast(resolve(msg("Note sent to chat · Couldn't move to Waiting")), "warning");
    void decisionInbox.refresh(environmentId);
    return;
  }

  void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  Atom.batch(() => {
    decisionInbox.update(environmentId, (response) => {
      const updated = usedSleep
        ? withDecisionSleepingForInvestigation(response, item, environmentId, threadId)
        : withDecisionStatus(response, item, "deferred");
      syncDecisionSideChatItems(environmentId, updated.items);
      return updated;
    });
    advanceIfStillOpen(itemKey, nextItemKey);
  });
  showDecisionInboxToast(
    wasAlreadyDeferred
      ? resolve(msg("Note sent to chat"))
      : resolve(msg("Note sent to chat · Moved to Waiting")),
    "default",
  );
  if (!isLiveInboxStreamActive(environmentId)) void decisionInbox.refresh(environmentId);
}

/**
 * Refreshes the inbox after an unknown-effect failure; if the server now marks the item closed,
 * treats it as sent and advances within the same section.
 */
export async function recheckUnknownDecisionSubmission(input: {
  readonly inline?: boolean;
  readonly environmentId: EnvironmentId;
  readonly selection: DecisionQueueSelection;
  readonly resolve: MessageResolver;
}): Promise<void> {
  const { environmentId, selection, resolve } = input;
  const { item } = selection;
  const itemKey = decisionItemKey(item);
  const draftStoreKey = decisionDraftStoreKey(environmentId, item);
  const draftTerms = decisionDraftKey(item);
  const next = decisionAfterInSection(selection);
  const nextItemKey = next ? decisionItemKey(next) : null;

  Atom.batch(() => {
    setDecisionSubmission(draftStoreKey, { tag: "submitting", action: "answer" });
    if (!input.inline) prepareDecisionTransition("advance");
  });
  const result = await runAtomCommand(
    appAtomRegistry,
    decisionInboxCommands.list,
    { environmentId, input: undefined },
    QUIET,
  );
  if (result._tag === "Failure") {
    setDecisionSubmission(draftStoreKey, {
      tag: "failed",
      failure: "unconfirmed",
      effect: "unknown",
    });
    return;
  }
  const latest = result.value;
  decisionInbox.update(environmentId, () => latest);
  const refreshedItem = latest.items.find((candidate) => decisionItemKey(candidate) === itemKey);
  const closed =
    refreshedItem === undefined ||
    refreshedItem.status === "answered" ||
    refreshedItem.status === "resolved";
  if (closed) {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    clearDecisionDraft(draftStoreKey);
    cleanupDecisionSideChatAfterAnswer(environmentId, item);
    Atom.batch(() => {
      clearDecisionSubmission(draftStoreKey);
      if (!input.inline) advanceIfStillOpen(itemKey, nextItemKey);
    });
    showDecisionInboxToast(resolve(msg("Sent")), "success");
  } else if (decisionDraftKey(refreshedItem) !== draftTerms) {
    resetDecisionDraftSelections(draftStoreKey);
    setDecisionSubmission(draftStoreKey, {
      tag: "failed",
      failure: "specifics-changed",
      effect: "not-applied",
    });
  } else {
    // Keep the warning visible and the submissionKey intact so tapping "Try again" retries idempotently.
    setDecisionSubmission(draftStoreKey, {
      tag: "failed",
      failure: "unconfirmed",
      effect: "not-applied",
    });
  }
}
