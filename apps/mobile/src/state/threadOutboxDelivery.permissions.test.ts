import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import {
  CommandId,
  TurnItemId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { threadOutboxRetryDelayMs, type QueuedThreadMessage } from "./thread-outbox-model";

const state = vi.hoisted(() => ({
  draftText: "Keep this draft separate",
  cleanups: [] as Array<() => void>,
  delivery: null as {
    readonly drain: () => void;
    readonly dispose: () => void;
  } | null,
  check: vi.fn(),
  start: vi.fn(),
  metadata: vi.fn(),
  runtime: vi.fn(),
  interaction: vi.fn(),
  prepare: vi.fn(),
  checkout: vi.fn(),
  writeStoredMessage: vi.fn(async () => {}),
  removeStoredMessage: vi.fn(async () => {}),
  loadCards: vi.fn<() => Promise<string | null>>(async () => null),
  saveCards: vi.fn<(cards: string) => Promise<void>>(async () => {}),
  pendingTaskAlert: vi.fn(),
  pendingTaskConfirm: vi.fn<(request: { onConfirm: () => void }) => void>(),
  // Delivery runs commands as Effects; tests steer them with the settled results the mocks return.
  command: (Effect: typeof import("effect/Effect"), settle: (input: unknown) => unknown) => ({
    label: "command",
    run: (_registry: unknown, input: unknown) =>
      Effect.promise(
        async () =>
          (await settle(input)) as
            | import("effect/reactivity").AsyncResult.Success<unknown>
            | import("effect/reactivity").AsyncResult.Failure<unknown, Error>,
      ).pipe(
        Effect.flatMap((result) =>
          result._tag === "Failure" ? Effect.failCause(result.cause) : Effect.succeed(result.value),
        ),
      ),
  }),
  modelUnavailable: vi.fn(() => false),
  familyMount: vi.fn(() => () => {}),
  threadShells: null as unknown as Atom.Writable<ReadonlyArray<unknown>>,
  threadDetail: null as unknown as Atom.Writable<unknown>,
  manager: null as unknown as ReturnType<
    typeof import("./thread-outbox-manager").createThreadOutboxManager
  >,
  thread: {
    environmentId: "secondary",
    id: "thread",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    session: null,
  },
  config: {
    shellThreadFamilies: false,
    providers: [{ instanceId: "codex", driver: "codex", models: [] }],
    environment: { capabilities: { htmlCardActions: true } },
  },
}));
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("../connection/runtime", async () => {
  const Layer = await import("effect/Layer");
  const { Atom } = await import("effect/reactivity");
  const { MobileDatabase } = await import("../persistence/mobile-database");
  return {
    connectionAtomRuntime: Atom.runtime(
      Layer.mock(MobileDatabase)({
        savedInboxes: new Map(),
        loadCache: () => Effect.promise(state.loadCards).pipe(Effect.map(Option.fromNullishOr)),
        saveCache: (_environmentId, _kind, _key, _version, payload) =>
          Effect.promise(() => state.saveCards(String(payload))),
      }),
    ),
  };
});
vi.mock("../components/ui/Dialog", () => ({
  alert: state.pendingTaskAlert,
  confirm: state.pendingTaskConfirm,
}));
vi.mock("../features/voice-input/VoiceInputProvider", () => ({ voiceInputAtom: {} }));
vi.mock("./shell", () => ({ environmentShell: {} }));
vi.mock("./session", async () => {
  const { Atom } = await import("effect/reactivity");
  const { appAtomRegistry } = await import("./atom-registry");
  // A session's state is reduced to whether it grants the operate scope.
  const sessionStateAtom = Atom.family((_id: string) => Atom.make(false).pipe(Atom.keepAlive));
  const sessionHasScope = (granted: boolean, scope: string) =>
    granted && scope === AuthOrchestrationOperateScope;
  return {
    environmentSession: { sessionStateAtom },
    sessionHasScope,
    readEnvironmentScope: (environmentId: string, scope: string) =>
      sessionHasScope(appAtomRegistry.get(sessionStateAtom(environmentId)), scope),
  };
});
vi.mock("./projects", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentProjects: { projectsAtom: Atom.make([]) } };
});
vi.mock("./workspace", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    workspaceConnections: {
      environmentsAtom: Atom.make([{ environmentId: "secondary", connectionState: "connected" }]),
    },
  };
});
vi.mock("./server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    serverEnvironment: { configValueAtom: Atom.family((_id: string) => Atom.make(state.config)) },
    environmentServerConfigsAtom: Atom.make(new Map([["secondary", state.config]])),
  };
});
vi.mock("./threads", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  const Effect = await import("effect/Effect");
  state.threadShells = Atom.make<ReadonlyArray<unknown>>([state.thread]).pipe(Atom.keepAlive);
  state.threadDetail = Atom.make<unknown>({ data: Option.none() }).pipe(Atom.keepAlive);
  return {
    threadEnvironment: {
      startTurn: state.command(Effect, state.start),
      updateMetadata: state.command(Effect, state.metadata),
      setRuntimeMode: state.command(Effect, state.runtime),
      setInteractionMode: state.command(Effect, state.interaction),
    },
    environmentThreadShells: { threadShellsAtom: state.threadShells },
    threadFamilies: {
      mount: state.familyMount,
      familyAtom: () => Atom.make(AsyncResult.success({})),
      refresh: vi.fn(),
    },
    environmentThreadDetails: { stateAtom: () => state.threadDetail },
  };
});
vi.mock("./git", async () => ({
  gitEnvironment: {
    preparePullRequestThread: state.command(await import("effect/Effect"), state.checkout),
  },
}));
vi.mock("./orchestration", async () => ({
  orchestrationEnvironment: {
    outboxStatus: state.command(await import("effect/Effect"), state.check),
  },
}));
vi.mock("../lib/modelOptions", () => ({ isModelSelectionUnavailable: state.modelUnavailable }));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "uuid" }));
vi.mock("../lib/attachmentUpload", () => ({ prepareTurnAttachments: state.prepare }));
vi.mock("./composer-attachment-uploads", () => ({ uploadComposerAttachmentShared: vi.fn() }));
vi.mock("./thread-outbox", async () => {
  const { createThreadOutboxManager } = await import("./thread-outbox-manager");
  const { appAtomRegistry } = await import("./atom-registry");
  state.manager = createThreadOutboxManager({
    registry: appAtomRegistry,
    storage: {
      load: async () => ({ messages: [], errors: [] }),
      write: state.writeStoredMessage,
      remove: state.removeStoredMessage,
    },
  });
  return {
    threadOutboxManager: state.manager,
    threadOutboxRevision: (id: MessageId) => state.manager.revisionOf(id),
    confirmThreadOutboxMessageQueued: (message: QueuedThreadMessage) =>
      state.manager.confirmQueued(message),
    updateThreadOutboxMessage: (message: QueuedThreadMessage, revision?: number) =>
      state.manager.update(message, revision),
  };
});
vi.mock("./use-thread-outbox", async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await importOriginal<typeof import("./use-thread-outbox")>()),
    threadOutboxShellStatusesAtom: Atom.make(new Map([["secondary", "live"]])),
  };
});
vi.mock("./use-composer-drafts", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    composerDraftsAtom: Atom.make({}),
    removeDeliveredCloudQueuedMessage: async () => {},
    appendComposerDraftAttachments: vi.fn(),
    clearComposerDraft: vi.fn(),
    clearComposerDraftContent: vi.fn(),
    dropUnreadableComposerDrafts: vi.fn(() => []),
    flushComposerDrafts: vi.fn(async () => {}),
    getComposerDraftSnapshot: vi.fn(() => ({ text: state.draftText, attachments: [] })),
    mergeComposerDraftContent: vi.fn(async (_key: string, input: { text: string }) => {
      state.draftText += `\n${input.text}`;
    }),
    replaceComposerDraftAttachments: vi.fn(),
    scheduleUnusedComposerAttachmentCleanup: vi.fn(),
    setFreshSessionPending: vi.fn(),
    undoComposerDraftMerge: vi.fn(),
    updateComposerDraftSettings: vi.fn(),
    waitForComposerDraftsLoaded: vi.fn(),
  };
});

import {
  parseSettledHtmlCards,
  serializeSettledHtmlCards,
} from "@t3tools/client-runtime/cartridges";
import {
  getAnsweredHtmlCard,
  recordDeliveredHtmlCard,
} from "../features/threads/settledHtmlCardsStore";
import { usePendingTaskListActions } from "../features/home/usePendingTaskListActions";
import { appAtomRegistry } from "./atom-registry";
import { buildPendingNewTasks } from "./pending-new-tasks-model";
import { pendingThreadCreationOutcomesAtom } from "./pending-thread-creation";
import { environmentSession } from "./session";
import {
  dispatchingQueuedMessageIdsAtom,
  editingQueuedMessageIdsAtom,
  retryingQueuedMessageIdsAtom,
} from "./use-thread-outbox";

const sendingMessageIds = () => Object.keys(appAtomRegistry.get(dispatchingQueuedMessageIdsAtom));
import { waitForThreadOutboxDelivery } from "./acknowledged-thread-messages";
import { editPendingThreadMessage, removeHeldThreadMessage } from "./edit-pending-thread-message";
import { createThreadOutboxDelivery, sendHeldMessageNow } from "./threadOutboxDelivery";
import { workspaceConnections } from "./workspace";

const now = Date.parse("2026-09-05T00:00:00.000Z");
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const message = (overrides: Partial<QueuedThreadMessage> = {}): QueuedThreadMessage => ({
  environmentId: EnvironmentId.make("secondary"),
  threadId: ThreadId.make("thread"),
  commandId: CommandId.make("command"),
  messageId: MessageId.make("message"),
  text: "Keep this queued",
  attachments: [],
  createdAt: ago(0),
  ...overrides,
});
const remaining = () =>
  Object.values(appAtomRegistry.get(state.manager.queuedMessagesByThreadKeyAtom)).flat();
const environments = workspaceConnections.environmentsAtom as unknown as Atom.Writable<
  ReadonlyArray<{ environmentId: string; connectionState: string }>
>;

function tapDelete(queued: QueuedThreadMessage): void {
  const [task] = buildPendingNewTasks({
    queuedMessages: [queued],
    drafts: {},
    sendGate: {
      connectedEnvironmentIds: new Set(),
      operableEnvironmentIds: new Set(),
      shellStatuses: new Map(),
      retryingMessageIds: appAtomRegistry.get(retryingQueuedMessageIdsAtom),
      heldMessageIds: {},
    },
  });
  if (!task) throw new Error("Missing pending task");
  function PendingTaskActions() {
    usePendingTaskListActions(() => {}).confirmDeletePendingTask(task!);
    return null;
  }
  renderToStaticMarkup(createElement(PendingTaskActions));
}

function openDeleteConfirmation(queued: QueuedThreadMessage): () => void {
  tapDelete(queued);
  const confirmDeletion = state.pendingTaskConfirm.mock.lastCall?.[0].onConfirm;
  if (!confirmDeletion) throw new Error("Missing confirmation action");
  return confirmDeletion;
}

function setOperateGrant(environmentId: string, granted: boolean): void {
  // The mocked session atom holds the grant itself (see the ./session mock).
  const sessionAtom = environmentSession.sessionStateAtom(EnvironmentId.make(environmentId));
  appAtomRegistry.set(sessionAtom as unknown as Atom.Writable<boolean>, granted);
}

const queuedTasks = () =>
  new Promise<void>((resolve) => {
    appAtomRegistry.schedulerAsync.makeDispatcher().scheduleTask(resolve, 0);
  });

function runDrain() {
  const settled = Promise.withResolvers<void>();
  const release = appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, (ids) => {
    if (Object.keys(ids).length === 0) settled.resolve();
  });
  startDelivery();
  return settled.promise.finally(release);
}

/** Starts the service once per test; later calls run another drain pass. */
function startDelivery(): void {
  if (state.delivery !== null) {
    state.delivery.drain();
    return;
  }
  const delivery = createThreadOutboxDelivery();
  state.delivery = delivery;
  state.cleanups.push(() => {
    delivery.dispose();
    state.delivery = null;
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now });
  state.cleanups.push(() => vi.useRealTimers());
  setOperateGrant("primary", true);
  setOperateGrant("secondary", false);
  state.draftText = "Keep this draft separate";
  state.config.shellThreadFamilies = false;
  state.modelUnavailable.mockReset().mockReturnValue(false);
  state.familyMount.mockReset().mockReturnValue(() => {});
  appAtomRegistry.set(state.threadShells, [state.thread]);
  appAtomRegistry.set(state.manager.queuedMessagesByThreadKeyAtom, {});
  state.pendingTaskAlert.mockClear();
  state.pendingTaskConfirm.mockClear();
  state.removeStoredMessage.mockClear();
  appAtomRegistry.set(retryingQueuedMessageIdsAtom, {});
  appAtomRegistry.set(dispatchingQueuedMessageIdsAtom, {});
  appAtomRegistry.set(editingQueuedMessageIdsAtom, {});
  appAtomRegistry.set(pendingThreadCreationOutcomesAtom, {});
  for (const command of [
    state.start,
    state.metadata,
    state.runtime,
    state.interaction,
    state.checkout,
  ]) {
    command.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  }
  state.check
    .mockReset()
    .mockResolvedValue(AsyncResult.success({ accepted: false, personMessageIds: [] }));
  state.start.mockResolvedValue(AsyncResult.success({}));
  state.prepare.mockReset().mockImplementation(({ attachments }) =>
    Effect.succeed({
      status: "ready",
      attachments: [],
      draftAttachments: attachments,
      pendingAttachmentIds: [],
    }),
  );
});

it.each([true, undefined])(
  "delivers whether a person typed the text (%s)",
  async (typedByPerson) => {
    setOperateGrant("secondary", true);
    const createdAt = ago(1);
    await state.manager.enqueue(message({ typedByPerson, createdAt }));
    await runDrain();
    await state.manager.enqueue(
      message({
        typedByPerson,
        createdAt,
        ...(typedByPerson ? {} : { creationSource: "html_card" as const, spokenUnseen: true }),
        messageId: MessageId.make("typed-new-thread"),
        threadId: ThreadId.make("typed-new-thread"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        creation: {
          projectId: ProjectId.make("project"),
          projectCwd: "/repo",
          workspaceMode: "local",
          branch: null,
          worktreePath: null,
        },
      }),
    );
    await runDrain();
    expect(
      state.start.mock.calls.map(([{ input }]) => [
        input.bootstrap !== undefined,
        input.message.typedByPerson,
        input.creationSource,
        input.message.tappedAt,
        input.message.spokenUnseen,
      ]),
    ).toEqual([
      [false, typedByPerson, "mobile", createdAt, undefined],
      [
        true,
        typedByPerson,
        typedByPerson ? "mobile" : "html_card",
        typedByPerson ? createdAt : undefined,
        undefined,
      ],
    ]);
  },
);

it("picks the turn a card's reply joins when it delivers, not at the tap", async () => {
  const running = (id: string, providerThreadId: string, message: object) => ({
    data: Option.some({
      thread: { ...state.thread, activeProviderThreadId: "conversation" },
      runs: [
        {
          id,
          status: "running",
          providerThreadId,
          userMessageId: id,
          modelSelection: state.thread.modelSelection,
        },
      ],
      providerThreads: [],
      providerSessions: [],
      messages: [{ id, ...message }],
      turnItems: [],
    }),
  });
  const deliver = async (atTap: object, atDelivery: object, messageId: string) => {
    appAtomRegistry.set(state.threadDetail, atTap);
    const tap = message({
      messageId: MessageId.make(messageId),
      dispatchMode: "queue",
      joinsRunningTurn: true,
      htmlCardAction: {
        attachmentId: "page",
        turnItemId: TurnItemId.make("item"),
        expectedLabel: "Save",
        cardRef: "abcdef12",
        actionIndex: 1,
        label: "Save",
      },
      creationSource: "html_card",
    });
    await state.manager.enqueue(tap);
    const delivered = waitForThreadOutboxDelivery(tap);
    appAtomRegistry.set(state.threadDetail, atDelivery);
    await runDrain();
    expect(await delivered).toBe(true);
    const [{ input }] = state.start.mock.calls.at(-1)!;
    state.start.mockClear();
    return [input.creationSource, input.dispatchMode, input.joinRunId];
  };
  const asked = running("asked", "conversation", {});
  setOperateGrant("secondary", true);

  expect(await deliver(asked, running("later", "conversation", {}), "tap-1")).toEqual([
    "html_card",
    "queue",
    "later",
  ]);
  const job = running("nightly", "job", { scheduledTaskId: "nightly" });
  expect(await deliver(asked, job, "tap-2")).toEqual(["html_card", "queue", null]);
  const removed = message({ messageId: MessageId.make("tap-removed") });
  await state.manager.enqueue(removed);
  const outcome = waitForThreadOutboxDelivery(removed);
  await state.manager.remove(removed);
  expect(await outcome).toBe(false);
  expect(await deliver(asked, { data: Option.none() }, "tap-3")).toEqual([
    "html_card",
    "queue",
    null,
  ]);
});

it("shows a card as answered while its reply waits, and opens it again unless the server took it", async () => {
  const thread = {
    environmentId: EnvironmentId.make("secondary"),
    threadId: ThreadId.make("thread"),
  };
  const answered = (attachmentId: string) =>
    getAnsweredHtmlCard(thread, { attachmentId })?.actionId;
  const reply = (attachmentId: string) =>
    message({
      messageId: MessageId.make(`reply-${attachmentId}`),
      text: "Approve\n[ref: ferry:approve]",
      dispatchMode: "queue",
      joinsRunningTurn: true,
      creationSource: "html_card",
      htmlCard: { attachmentId, cardId: "ferry", actionId: "approve", actionKind: "approve" },
    });
  appAtomRegistry.set(state.threadDetail, { data: Option.none() });

  setOperateGrant("secondary", false);
  const takenBack = reply("taken-back");
  await state.manager.enqueue(takenBack);
  expect(answered("taken-back")).toBe("approve");
  await state.manager.remove(takenBack);
  expect(answered("taken-back")).toBeUndefined();

  setOperateGrant("secondary", true);
  state.start.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Refused"))));
  await state.manager.enqueue({ ...reply("refused"), restoreToDraft: false });
  await runDrain();
  expect(remaining()).toEqual([]);
  expect(answered("refused")).toBeUndefined();

  const seen: Array<string | undefined> = [];
  using _unsubscribe = {
    [Symbol.dispose]: appAtomRegistry.subscribe(state.manager.queuedMessagesByThreadKeyAtom, () =>
      seen.push(answered("delivered")),
    ),
  };
  const saving = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<void>();
  state.saveCards.mockImplementationOnce(() => (saving.resolve(), saved.promise));
  await state.manager.enqueue(reply("delivered"));
  const told = waitForThreadOutboxDelivery(reply("delivered"));
  const drained = runDrain();
  await Promise.race([saving.promise, drained]);
  // A removal that did not wait would be through by the time queued tasks have run.
  await queuedTasks();
  // An app that closes here sends it again on the next start, which marks the card then.
  expect(remaining()).toHaveLength(1);
  // The tapped button does not wait for the disk.
  expect(await Promise.race([told, queuedTasks()])).toBe(true);
  saved.resolve();
  await drained;
  expect(remaining()).toEqual([]);
  expect(new Set(seen)).toEqual(new Set(["approve"]));
  expect(answered("delivered")).toBe("approve");
  expect(state.start.mock.calls.at(-1)![0].input.message.text).toBe(
    "Approve\n[ref: ferry:approve]",
  );
});

it("keeps the cards already on disk when a reply is delivered before they are loaded", async () => {
  const cold = message({
    environmentId: EnvironmentId.make("cold"),
    creationSource: "html_card",
    htmlCard: { attachmentId: "recovered", actionId: "approve" },
  });
  const earlier = {
    environmentId: cold.environmentId,
    threadId: cold.threadId,
    attachmentId: "earlier",
    sentAt: "2026-09-04T00:00:00.000Z",
  };
  const disk = Promise.withResolvers<string | null>();
  state.loadCards.mockImplementationOnce(() => disk.promise);
  state.saveCards.mockReset().mockResolvedValue(undefined);

  const recorded = recordDeliveredHtmlCard(cold);
  expect(getAnsweredHtmlCard(cold, { attachmentId: "recovered" })).not.toBeNull();
  await queuedTasks();
  expect(state.saveCards).not.toHaveBeenCalled();
  disk.resolve(serializeSettledHtmlCards([earlier]));
  await recorded;

  const [[saved]] = state.saveCards.mock.calls as [[string]];
  expect(parseSettledHtmlCards(saved).map((card) => card.attachmentId)).toEqual([
    "recovered",
    "earlier",
  ]);
});

describe("reviewing delayed sends", () => {
  beforeEach(() => {
    setOperateGrant("secondary", true);
  });

  it.each([5, 5.001, 120, 360])("checks a quiet chat after %s minutes", async (minutes) => {
    const queued = message({ createdAt: ago(minutes) });
    await state.manager.enqueue(queued);
    await runDrain();
    expect(state.check).toHaveBeenCalledTimes(minutes > 5 && minutes < 360 ? 1 : 0);
    expect(state.start).toHaveBeenCalledTimes(minutes < 360 ? 1 : 0);
    if (minutes === 360) expect(remaining()[0]?.holdReason).toBe("expired");
    else expect(remaining()).toEqual([]);
  });

  it("checks again when preparing a quick send takes it past five minutes", async () => {
    state.prepare.mockImplementationOnce(() => {
      vi.setSystemTime(now + 60_000);
      return Effect.succeed({
        status: "ready",
        attachments: [],
        draftAttachments: [],
        pendingAttachmentIds: [],
      });
    });
    state.check.mockResolvedValueOnce(
      AsyncResult.success({ accepted: false, personMessageIds: ["other"] }),
    );
    await state.manager.enqueue(message({ createdAt: ago(5) }));
    const held = Promise.withResolvers<void>();
    const release = appAtomRegistry.subscribe(state.manager.queuedMessagesByThreadKeyAtom, () => {
      if (remaining()[0]?.holdReason) held.resolve();
    });
    startDelivery();
    await held.promise.finally(release);
    expect(state.start).not.toHaveBeenCalled();
    expect(state.check).toHaveBeenCalledOnce();
  });

  it("parks the head for an intervening person, then checks its follower against the saved IDs", async () => {
    const head = message({ createdAt: ago(80) });
    const next = message({ messageId: MessageId.make("second"), createdAt: ago(60) });
    await state.manager.enqueue(head);
    await state.manager.enqueue(next);
    state.check
      .mockResolvedValueOnce(AsyncResult.success({ accepted: false, personMessageIds: ["other"] }))
      .mockResolvedValueOnce(
        AsyncResult.success({ accepted: false, personMessageIds: [head.messageId] }),
      );
    await runDrain();
    expect(state.prepare).not.toHaveBeenCalled();
    expect(remaining()[0]?.holdReason).toBe("conversation");
    expect(remaining()[1]?.holdReason).toBeUndefined();
    expect(state.check).toHaveBeenCalledOnce();
    const finished = Promise.withResolvers<void>();
    const release = appAtomRegistry.subscribe(state.manager.queuedMessagesByThreadKeyAtom, () => {
      if (!remaining().length) finished.resolve();
    });
    expect(sendHeldMessageNow(remaining()[0]!)).toBe(true);
    await finished.promise.finally(release);
    expect(state.start.mock.calls.map(([call]) => call.input.message.tappedAt)).toEqual([
      head.createdAt,
      next.createdAt,
    ]);
    expect(state.start.mock.calls.map(([call]) => call.input.message.messageId)).toEqual([
      "message",
      "second",
    ]);
    expect(state.check).toHaveBeenCalledTimes(2);
  });

  it("retries a failed hold write without losing the decision or blocking another chat", async () => {
    const delayed = message({ createdAt: ago(90) });
    await state.manager.enqueue(delayed);
    state.check.mockResolvedValueOnce(
      AsyncResult.success({ accepted: false, personMessageIds: ["other"] }),
    );
    state.writeStoredMessage.mockRejectedValueOnce(new Error("disk unavailable"));
    await runDrain();
    expect(remaining()).toEqual([delayed]);
    vi.setSystemTime(now + threadOutboxRetryDelayMs(1));
    await runDrain();
    expect(remaining()[0]?.holdReason).toBe("conversation");
    appAtomRegistry.set(state.threadShells, [state.thread, { ...state.thread, id: "elsewhere" }]);
    await state.manager.enqueue(
      message({ messageId: MessageId.make("other-message"), threadId: ThreadId.make("elsewhere") }),
    );
    await runDrain();
    expect(state.start.mock.calls.map(([call]) => call.input.threadId)).toEqual(["elsewhere"]);
    expect(state.check).toHaveBeenCalledOnce();
    expect(remaining()[0]?.holdReason).toBe("conversation");
  });

  it("leaves a failed check waiting, then sends on retry against an older server", async () => {
    const queued = message({ createdAt: ago(90) });
    state.check
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("disconnected"))))
      .mockResolvedValueOnce(AsyncResult.success(null));
    await state.manager.enqueue(queued);
    await runDrain();
    expect(remaining()).toEqual([queued]);
    expect(state.start).not.toHaveBeenCalled();
    vi.setSystemTime(now + threadOutboxRetryDelayMs(1));
    await runDrain();
    expect(state.check).toHaveBeenCalledTimes(2);
    expect(state.start).toHaveBeenCalledOnce();
  });

  it("reconciles a lost reply before holding a recovered card", async () => {
    const queued = message({
      createdAt: ago(400),
      dispatchAttempted: true,
      creationSource: "html_card",
      htmlCard: { attachmentId: "lost-reply" },
    });
    state.check.mockResolvedValueOnce(
      AsyncResult.success({ accepted: true, personMessageIds: [] }),
    );
    await state.manager.enqueue(queued);
    const delivered = waitForThreadOutboxDelivery(queued);
    await runDrain();
    expect(await delivered).toBe(true);
    expect(state.start).not.toHaveBeenCalled();
    expect(remaining()).toEqual([]);
    expect(getAnsweredHtmlCard(queued, { attachmentId: "lost-reply" })?.pending).toBe(false);
  });

  it.each(["edit", "remove"])(
    "keeps held answers pending until %s reopens the card",
    async (action) => {
      const attachmentId = `held-${action}`;
      const queued = message({
        messageId: MessageId.make(attachmentId),
        createdAt: ago(360),
        creationSource: "html_card",
        htmlCard: { attachmentId },
      });
      await state.manager.enqueue(queued);
      const delivered = waitForThreadOutboxDelivery(queued);
      await runDrain();
      const held = remaining()[0]!;
      expect(held.holdReason).toBe("expired");
      expect(getAnsweredHtmlCard(held, { attachmentId })?.pending).toBe(true);
      expect(state.start).not.toHaveBeenCalled();
      expect(
        await (action === "edit" ? editPendingThreadMessage(held) : removeHeldThreadMessage(held)),
      ).toBe(true);
      expect(await delivered).toBe(false);
      expect(getAnsweredHtmlCard(held, { attachmentId })).toBeNull();
    },
  );
});

describe("queued PR checkout", () => {
  const queuedPullRequest = () =>
    message({
      threadId: ThreadId.make("new-pr-thread"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      creation: {
        projectId: ProjectId.make("project"),
        projectCwd: "/repo",
        workspaceMode: "worktree",
        branch: "fork/feature",
        worktreePath: null,
        pullRequestReference: "https://github.com/acme/repo/pull/123",
      },
    });
  const preparedCheckout = {
    branch: "pr-123",
    worktreePath: "/repo/.t3/worktrees/pr-123",
    isOnPullRequestHead: true,
  };

  it("holds a six-hour-old first message before preparing its workspace", async () => {
    setOperateGrant("secondary", true);
    await state.manager.enqueue({ ...queuedPullRequest(), createdAt: ago(360) });
    await runDrain();
    expect(state.check).not.toHaveBeenCalled();
    expect(state.checkout).not.toHaveBeenCalled();
    expect(remaining()[0]?.holdReason).toBe("expired");
    expect(await editPendingThreadMessage(remaining()[0]!)).toBe(true);
    expect(state.draftText).toContain(queuedPullRequest().text);
  });

  it("keeps the first Send time through Send now and checkout without vouching for unseen words", async () => {
    setOperateGrant("secondary", true);
    const createdAt = ago(360);
    await state.manager.enqueue({
      ...queuedPullRequest(),
      createdAt,
      spokenUnseen: true,
      typedByPerson: true,
    });
    await runDrain();
    const held = remaining()[0]!;
    expect(held.holdReason).toBe("expired");
    const delivered = waitForThreadOutboxDelivery(held);
    state.checkout.mockImplementationOnce(async () => {
      vi.setSystemTime(now + 60_000);
      return AsyncResult.success(preparedCheckout);
    });
    expect(sendHeldMessageNow(held)).toBe(true);
    expect(await delivered).toBe(true);
    const sent = state.start.mock.calls[0]?.[0].input.message;
    expect(sent).toMatchObject({ tappedAt: createdAt, spokenUnseen: true });
    expect(sent).not.toHaveProperty("typedByPerson");
  });

  it("waits for the provider's PR checkout and launches in that worktree", async () => {
    setOperateGrant("secondary", true);
    await state.manager.enqueue(queuedPullRequest());
    const started = Promise.withResolvers<void>();
    const checkout =
      Promise.withResolvers<AsyncResult.AsyncResult<typeof preparedCheckout, Error>>();
    state.checkout.mockImplementationOnce(() => {
      started.resolve();
      return checkout.promise;
    });
    const drained = runDrain();
    await started.promise;
    expect(state.start).not.toHaveBeenCalled();
    expect(state.checkout).toHaveBeenCalledWith({
      environmentId: "secondary",
      input: { cwd: "/repo", reference: "https://github.com/acme/repo/pull/123", mode: "worktree" },
    });
    checkout.resolve(AsyncResult.success(preparedCheckout));
    await drained;
    expect(state.start).toHaveBeenCalledOnce();
    const bootstrap = state.start.mock.calls[0]?.[0].input.bootstrap;
    expect(bootstrap.createThread).toMatchObject({
      branch: "pr-123",
      worktreePath: preparedCheckout.worktreePath,
    });
    expect(bootstrap.prepareWorktree).toBeUndefined();
    expect(remaining()).toEqual([]);
  });

  it("keeps the PR source queued on a transport failure without starting the agent", async () => {
    setOperateGrant("secondary", true);
    const queued = queuedPullRequest();
    await state.manager.enqueue(queued);
    state.checkout.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Socket is not connected"))),
    );
    await runDrain();
    expect(state.start).not.toHaveBeenCalled();
    expect(remaining()).toEqual([queued]);
  });

  it("keeps sending a pending PR task when Delete is tapped during checkout", async () => {
    const queued = queuedPullRequest();
    const connected = [{ environmentId: "secondary", connectionState: "connected" }];
    appAtomRegistry.set(environments, [
      { environmentId: "secondary", connectionState: "disconnected" },
    ]);
    state.cleanups.push(() => appAtomRegistry.set(environments, connected));
    setOperateGrant("secondary", true);
    await state.manager.enqueue(queued);
    const checkoutStarted = Promise.withResolvers<void>();
    const checkout =
      Promise.withResolvers<AsyncResult.AsyncResult<typeof preparedCheckout, Error>>();
    state.checkout.mockImplementationOnce(() => {
      checkoutStarted.resolve();
      return checkout.promise;
    });
    const drained = runDrain();
    appAtomRegistry.set(environments, connected);
    await checkoutStarted.promise;
    tapDelete(queued);
    expect(state.pendingTaskConfirm).not.toHaveBeenCalled();
    expect(state.pendingTaskAlert).toHaveBeenCalledWith(
      "Could not delete pending task",
      "The task is being sent.",
    );
    expect(remaining()).toHaveLength(1);
    checkout.resolve(AsyncResult.success(preparedCheckout));
    await drained;
    expect(state.start).toHaveBeenCalledOnce();
    expect(remaining()).toEqual([]);
  });
});
afterEach(() => {
  state.cleanups.splice(0).forEach((cleanup) => cleanup());
});

describe("queued task operation access", () => {
  it("parks a connected read-only target, then delivers its unchanged queue after a grant", async () => {
    const queued = message();
    await state.manager.enqueue(queued);
    startDelivery();
    expect(state.start).not.toHaveBeenCalled();
    expect(state.prepare).not.toHaveBeenCalled();
    expect(remaining()).toEqual([queued]);
    setOperateGrant("secondary", true);
    await runDrain();
    expect(state.start).toHaveBeenCalledOnce();
    expect(remaining()).toEqual([]);
  });

  it("starts one delivery when mounting a thread family changes the rows mid-pass", async () => {
    setOperateGrant("secondary", true);
    state.config.shellThreadFamilies = true;
    const subAgentThread = { ...state.thread, id: "sub-agent" };
    // A cached family merges its rows into the shell list as soon as it is mounted.
    state.familyMount.mockImplementationOnce(() => {
      appAtomRegistry.set(state.threadShells, [state.thread, subAgentThread]);
      return () => {};
    });
    const queued = message({ threadId: ThreadId.make("sub-agent") });
    startDelivery();
    appAtomRegistry.set(editingQueuedMessageIdsAtom, { [queued.messageId]: true });
    await state.manager.enqueue(queued);
    const delivered = Promise.withResolvers<void>();
    const release = appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, (ids) => {
      if (Object.keys(ids).length === 0) delivered.resolve();
    });
    // Ending the edit wakes the thread through a registry notification, the path on which the
    // mount's synchronous row change wakes it again while it is deciding.
    appAtomRegistry.set(editingQueuedMessageIdsAtom, {});
    await delivered.promise.finally(release);
    expect(state.familyMount).toHaveBeenCalledOnce();
    // One fiber took the message: a second would have prepared it again.
    expect(state.prepare).toHaveBeenCalledOnce();
    expect(state.start).toHaveBeenCalledOnce();
    expect(remaining()).toEqual([]);
  });
});

describe("queued task launches", () => {
  const queuedTask = (creation: Partial<NonNullable<QueuedThreadMessage["creation"]>> = {}) =>
    message({
      threadId: ThreadId.make("new-thread"),
      text: "My dictated idea",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      creation: {
        projectId: ProjectId.make("project"),
        projectCwd: "/repo",
        workspaceMode: "local",
        branch: null,
        worktreePath: null,
        ...creation,
      },
    });

  it("deletes an unsent task when the host reconnects while confirmation is open", async () => {
    const queued = queuedTask();
    const environment = {
      environmentId: queued.environmentId,
      connectionState: "connected",
    } as const;
    appAtomRegistry.set(environments, [{ ...environment, connectionState: "reconnecting" }]);
    state.cleanups.push(() => appAtomRegistry.set(environments, [environment]));
    setOperateGrant("secondary", true);
    await state.manager.enqueue(queued);
    const confirm = openDeleteConfirmation(queued);

    // A second queued message lets us wait for the real delivery drain even if the task is held.
    await state.manager.enqueue(
      message({
        messageId: MessageId.make("control"),
        commandId: CommandId.make("control"),
      }),
    );
    startDelivery();
    const drained = runDrain();
    appAtomRegistry.set(environments, [environment]);
    await drained;

    const deleted = Promise.withResolvers<void>();
    const unsubscribe = appAtomRegistry.subscribe(
      state.manager.queuedMessagesByThreadKeyAtom,
      () => {
        if (!remaining().includes(queued)) deleted.resolve();
      },
      { immediate: true },
    );
    confirm();
    await deleted.promise.finally(unsubscribe);

    expect(
      appAtomRegistry.get(pendingThreadCreationOutcomesAtom)["secondary:new-thread"]?.kind,
    ).toBeUndefined();
  });

  /** The server creates the thread, but the launch reply is lost; the thread then shows up. */
  async function loseLaunchReply(queued: QueuedThreadMessage, edit?: string): Promise<void> {
    setOperateGrant("secondary", true);
    vi.useFakeTimers({ now, toFake: ["setTimeout", "clearTimeout", "Date"] });
    state.cleanups.push(() => vi.useRealTimers());
    await state.manager.enqueue(queued);
    state.start.mockImplementationOnce(async () => {
      if (edit !== undefined) await state.manager.update({ ...queued, text: edit });
      return AsyncResult.failure(Cause.fail(new Error("Socket is not connected")));
    });
    await runDrain();
    expect(remaining()).toHaveLength(1);
    appAtomRegistry.set(state.threadShells, [state.thread, { ...state.thread, id: "new-thread" }]);
  }

  async function fireRetry(): Promise<void> {
    const settled = Promise.withResolvers<void>();
    const release = appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, (ids) => {
      if (Object.keys(ids).length === 0) settled.resolve();
    });
    vi.advanceTimersByTime(threadOutboxRetryDelayMs(1));
    await settled.promise.finally(release);
  }

  it("refuses Delete without asking while the second send is in flight", async () => {
    const queued = queuedTask();
    await loseLaunchReply(queued);
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<AsyncResult.AsyncResult<never, Error>>();
    state.start.mockImplementationOnce(() => {
      started.resolve();
      return reply.promise;
    });
    const retried = fireRetry();
    await started.promise;
    expect(appAtomRegistry.get(retryingQueuedMessageIdsAtom)[queued.messageId]).toBe(true);
    expect(sendingMessageIds()).toEqual([queued.messageId]);
    tapDelete(queued);
    expect(state.pendingTaskConfirm).not.toHaveBeenCalled();
    expect(state.pendingTaskAlert).toHaveBeenCalledWith(
      "Could not delete pending task",
      "The task is being sent.",
    );
    expect(appAtomRegistry.get(editingQueuedMessageIdsAtom)).toEqual({});
    reply.resolve(AsyncResult.failure(Cause.fail(new Error("Socket is not connected"))));
    await retried;
    expect(remaining().map((entry) => entry.messageId)).toEqual([queued.messageId]);
  });

  it.each([
    { label: "deletes a queued task between attempts", resumed: "never" },
    { label: "keeps a task if sending resumes during confirmation", resumed: "dialog" },
    { label: "restores a task if sending resumes during removal", resumed: "storage" },
  ])("$label", async ({ resumed }) => {
    const queued = queuedTask();
    await loseLaunchReply(queued);
    expect(appAtomRegistry.get(retryingQueuedMessageIdsAtom)[queued.messageId]).toBe(true);
    expect(sendingMessageIds()).toEqual([]);
    const confirm = openDeleteConfirmation(queued);
    const released = Promise.withResolvers<void>();
    const unsubscribe = appAtomRegistry.subscribe(editingQueuedMessageIdsAtom, (ids) => {
      if (!ids[queued.messageId]) released.resolve();
    });
    const resume = () =>
      appAtomRegistry.set(dispatchingQueuedMessageIdsAtom, { [queued.messageId]: true });
    if (resumed === "dialog") resume();
    if (resumed === "storage") {
      state.writeStoredMessage.mockClear();
      state.removeStoredMessage.mockImplementationOnce(async () => resume());
    }
    confirm();
    await released.promise.finally(unsubscribe);
    expect(appAtomRegistry.get(editingQueuedMessageIdsAtom)).toEqual({});
    if (resumed !== "never") {
      expect(remaining().map((entry) => entry.messageId)).toEqual([queued.messageId]);
      if (resumed === "dialog") expect(state.removeStoredMessage).not.toHaveBeenCalled();
      else expect(state.writeStoredMessage).toHaveBeenCalledWith(remaining()[0]);
      expect(state.pendingTaskAlert).toHaveBeenCalledWith(
        "Could not delete pending task",
        "The task is being sent.",
      );
    } else {
      expect(remaining()).toEqual([]);
      expect(state.removeStoredMessage).toHaveBeenCalledOnce();
      expect(state.pendingTaskAlert).not.toHaveBeenCalled();
    }
  });

  it("resends an unedited launch from its Unsent row instead of handing its text back", async () => {
    const queued = queuedTask();
    await loseLaunchReply(queued);
    const retrying = () => appAtomRegistry.get(retryingQueuedMessageIdsAtom);
    let retryingDuringResend = {};
    state.start.mockImplementationOnce(async () => {
      retryingDuringResend = retrying();
      return AsyncResult.success({});
    });
    await fireRetry();

    expect(retryingDuringResend).toEqual({ [queued.messageId]: true });
    expect(retrying()).toEqual({});

    expect(state.draftText).toBe("Keep this draft separate");
    // The resend reuses the launch's command and message ids, so the server replays it.
    const [first, resent] = state.start.mock.calls.map(([call]) => call.input);
    expect(state.start).toHaveBeenCalledTimes(2);
    expect(resent.commandId).toBe(first.commandId);
    expect(resent.message.messageId).toBe(first.message.messageId);
    expect(remaining()).toEqual([]);
  });

  it("hands back a task edited while its launch was in flight", async () => {
    await loseLaunchReply(queuedTask(), "Edited idea");
    await fireRetry();

    expect(state.draftText).toBe("Keep this draft separate\nEdited idea");
    expect(state.start).toHaveBeenCalledOnce();
    expect(remaining()).toEqual([]);
  });
});

describe("compaction before a queued send", () => {
  const compactTurn = {
    commandId: "command:compact",
    message: {
      messageId: "message:compact",
      role: "user",
      text: "/compact",
      attachments: [],
      idleCompaction: "onReturn",
    },
    dispatchMode: "queue",
  };

  it("queues /compact ahead of the message and resends the same /compact on a retry", async () => {
    setOperateGrant("secondary", true);
    const queued = message({ compactBeforeSend: true, dispatchMode: "queue" });
    await state.manager.enqueue(queued);
    state.start
      .mockResolvedValueOnce(AsyncResult.success({}))
      .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Socket is not connected"))));
    await runDrain();
    expect(remaining()).toEqual([{ ...queued, dispatchAttempted: true }]);

    // A restarted app delivers the persisted message again.
    state.delivery?.dispose();
    state.delivery = null;
    await runDrain();
    expect(state.start.mock.calls.map(([call]) => call.input)).toEqual([
      expect.objectContaining(compactTurn),
      expect.objectContaining({ commandId: "command", dispatchMode: "queue" }),
      expect.objectContaining(compactTurn),
      expect.objectContaining({ commandId: "command", dispatchMode: "queue" }),
    ]);
    expect(remaining()).toEqual([]);
  });
});

describe("queued delivery timing", () => {
  const action = {
    attachmentId: "page",
    turnItemId: TurnItemId.make("item"),
    expectedLabel: "Save the file",
    cardRef: "abcdef12",
    actionIndex: 1,
    label: "Save the file",
  };
  it("removes a pending HTML action without allowing an edit", async () => {
    const queued = message({
      htmlCardAction: action,
      text: action.label,
      creationSource: "html_card",
    });
    await state.manager.enqueue(queued);
    expect(await editPendingThreadMessage(queued)).toBe(false);
    expect(await removeHeldThreadMessage(queued)).toBe(true);
    expect(remaining()).toEqual([]);
    expect(state.start).not.toHaveBeenCalled();
  });

  it("retries a native HTML action with the same command and no composer text", async () => {
    setOperateGrant("secondary", true);
    const queued = message({
      htmlCardAction: action,
      text: action.label,
      creationSource: "html_card",
      dispatchMode: "queue",
      restoreToDraft: false,
    });
    await state.manager.enqueue(queued);
    state.start.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Socket is not connected"))),
    );
    await runDrain();
    expect(remaining()[0]?.htmlCardAction).toEqual(action);
    state.delivery?.dispose();
    state.delivery = null;
    await runDrain();
    expect(state.start).toHaveBeenCalledTimes(2);
    for (const [call] of state.start.mock.calls)
      expect(call.input).toMatchObject({
        commandId: queued.commandId,
        creationSource: "html_card",
        message: { htmlCardAction: action, text: "" },
      });
    expect(remaining()).toEqual([]);
  });

  /** Runs `change`, then resolves once the delivery it starts has settled. */
  async function deliveryAfter(change: () => void): Promise<void> {
    const started = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<void>();
    const release = appAtomRegistry.subscribe(dispatchingQueuedMessageIdsAtom, (ids) => {
      if (Object.keys(ids).length > 0) started.resolve();
      else settled.resolve();
    });
    change();
    await started.promise;
    await settled.promise.finally(release);
  }

  it("starts a thread's next message only after its interrupted send has finished", async () => {
    setOperateGrant("secondary", true);
    const firstStarted = Promise.withResolvers<void>();
    const finishFirst = Promise.withResolvers<AsyncResult.AsyncResult<object, never>>();
    state.start.mockImplementationOnce(async () => {
      firstStarted.resolve();
      return finishFirst.promise;
    });
    const first = message();
    await state.manager.enqueue(first);
    startDelivery();
    await firstStarted.promise;
    // The queue empties under the running send, then the thread gets its next message.
    await state.manager.remove(first);
    const allDelivered = Promise.withResolvers<void>();
    const release = appAtomRegistry.subscribe(state.manager.queuedMessagesByThreadKeyAtom, () => {
      if (remaining().length === 0) allDelivered.resolve();
    });
    await state.manager.enqueue(
      message({ messageId: MessageId.make("next"), commandId: CommandId.make("next-command") }),
    );
    // The next message waits; only the interrupted send is still marked as sending.
    expect(sendingMessageIds()).toEqual(["message"]);
    expect(state.start).toHaveBeenCalledOnce();
    finishFirst.resolve(AsyncResult.success({}));
    await allDelivered.promise.finally(release);
    expect(state.start).toHaveBeenCalledTimes(2);
  });

  it("sends another thread's message while one thread's send is still running", async () => {
    setOperateGrant("secondary", true);
    const other = { ...state.thread, id: "other" };
    appAtomRegistry.set(state.threadShells, [state.thread, other]);
    const slowStarted = Promise.withResolvers<void>();
    const finishSlow = Promise.withResolvers<AsyncResult.AsyncResult<object, never>>();
    state.start.mockImplementation(async ({ input }: { input: { threadId: string } }) => {
      if (input.threadId !== "thread") return AsyncResult.success({});
      slowStarted.resolve();
      return finishSlow.promise;
    });
    /** Resolves once only these message ids are still queued. */
    const queuedBecomes = (ids: ReadonlyArray<string>) => {
      const reached = Promise.withResolvers<void>();
      const release = appAtomRegistry.subscribe(state.manager.queuedMessagesByThreadKeyAtom, () => {
        if (
          remaining()
            .map((queued) => queued.messageId)
            .join() === ids.join()
        ) {
          reached.resolve();
        }
      });
      return reached.promise.finally(release);
    };
    await state.manager.enqueue(message());
    startDelivery();
    await slowStarted.promise;
    const otherDelivered = queuedBecomes(["message"]);
    await state.manager.enqueue(
      message({
        threadId: ThreadId.make("other"),
        messageId: MessageId.make("other-message"),
        commandId: CommandId.make("other-command"),
      }),
    );
    await otherDelivered;
    const allDelivered = queuedBecomes([]);
    finishSlow.resolve(AsyncResult.success({}));
    await allDelivered;
    expect(state.start).toHaveBeenCalledTimes(2);
  });

  it("sends at once when its environment reconnects instead of waiting out the backoff", async () => {
    setOperateGrant("secondary", true);
    vi.useFakeTimers({ now, toFake: ["setTimeout", "clearTimeout", "Date"] });
    state.cleanups.push(() => vi.useRealTimers());
    const connected = [{ environmentId: "secondary", connectionState: "connected" }];
    state.cleanups.push(() => appAtomRegistry.set(environments, connected));
    await state.manager.enqueue(message());
    state.start.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Socket is not connected"))),
    );
    await runDrain();
    expect(state.start).toHaveBeenCalledOnce();

    appAtomRegistry.set(environments, [
      { environmentId: "secondary", connectionState: "disconnected" },
    ]);
    await deliveryAfter(() => appAtomRegistry.set(environments, connected));
    expect(state.start).toHaveBeenCalledTimes(2);
    expect(remaining()).toEqual([]);
  });
});
