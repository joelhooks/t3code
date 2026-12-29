import { htmlRenderCitation } from "@t3tools/client-runtime/html-render-citation";
import { readHtmlRenderSelection } from "@t3tools/shared/htmlRender";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { createEnvironmentThreadShellAtoms } from "@t3tools/client-runtime/state/threads";
import {
  applyShellStreamEvent,
  createEnvironmentSnapshotAtom,
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
  type EnvironmentShellStatus,
} from "@t3tools/client-runtime/state/shell";
import {
  v2ShellSnapshot,
  v2ThreadShell,
} from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2ShellSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { onTestFinished, vi } from "vite-plus/test";
import { isTypedEdit, typedByPerson } from "@t3tools/client-runtime/draft-origin";

import { attachMarkupToComposerDraft } from "../features/files/scrawl/finalizeDictationMarkup";
import { buildIncomingShareDraft } from "../features/sharing/incoming-share-model";
import { composerContextSendBlockReason } from "../lib/composerContext";

const composerDraftFileMocks = vi.hoisted(() => {
  let document = JSON.stringify({ schemaVersion: 1, drafts: {} });
  let readError: Error | null = null;
  let writeError: Error | null = null;
  let releaseRead: (() => void) | null = null;
  let readBarrier = Promise.resolve();
  let nextWriteBarrier: Promise<void> | null = null;
  let onWrite: (() => void) | null = null;
  const writes: string[] = [];
  const readImage = vi.fn(async () => "YWJj");

  return {
    readImage,
    blockRead() {
      readBarrier = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
    },
    releaseRead() {
      releaseRead?.();
      releaseRead = null;
    },
    getDocument() {
      return document;
    },
    setDocument(value: unknown) {
      document = JSON.stringify(value);
    },
    setReadError(error: Error | null) {
      readError = error;
    },
    setWriteError(error: Error | null) {
      writeError = error;
    },
    setNextWriteBarrier(barrier: Promise<void> | null) {
      nextWriteBarrier = barrier;
    },
    setOnWrite(callback: (() => void) | null) {
      onWrite = callback;
    },
    getWrites(): ReadonlyArray<string> {
      return writes;
    },
    resetWrites() {
      writes.length = 0;
    },
    Directory: class {
      create() {}

      list() {
        return [];
      }
    },
    File: class {
      exists = true;
      size = 3;
      parentDirectory = null;
      uri = "file:///documents/attachment.png";

      create() {}

      async copy() {}

      moveSync() {}

      async text() {
        await readBarrier;
        if (readError) throw readError;
        return document;
      }

      async base64() {
        return readImage();
      }

      write(value: string) {
        if (writeError) {
          throw writeError;
        }
        if (nextWriteBarrier) {
          const barrier = nextWriteBarrier;
          nextWriteBarrier = null;
          return barrier.then(() => {
            document = value;
            writes.push(value);
            onWrite?.();
          });
        }
        document = value;
        writes.push(value);
        onWrite?.();
      }
    },
  };
});

const composerAttachmentCleanupMocks = vi.hoisted(() => ({
  remove: vi.fn(async (_uri: string) => undefined),
  releaseUploads: vi.fn(async () => undefined),
}));

const pickMedia = vi.hoisted(() => vi.fn());
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: pickMedia }));

const incomingShareStorageMocks = vi.hoisted(() => ({
  load: vi.fn<typeof import("../features/sharing/incoming-share-storage").loadIncomingShareDrafts>(
    async () => [],
  ),
}));

vi.mock("expo-file-system", () => ({
  Directory: composerDraftFileMocks.Directory,
  File: composerDraftFileMocks.File,
  FileMode: {},
  Paths: { document: { uri: "file:///documents" } },
}));

vi.mock("../lib/composerImages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/composerImages")>()),
  removePersistedComposerAttachmentFile: composerAttachmentCleanupMocks.remove,
}));

vi.mock("../lib/uuid", () => ({ uuidv4: () => "uuid" }));
vi.mock("../features/files/scrawl/ScrawlCanvas", () => ({ releaseScrawlCapture: vi.fn() }));
vi.mock("../features/files/scrawl/dictationMarkupStore", () => ({ dictationMarkupStore: {} }));
vi.mock("./assets", () => ({ assetEnvironment: {} }));
vi.mock("./attachments", () => ({ attachmentEnvironment: {} }));
vi.mock("./session", () => ({ environmentSession: {} }));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  createEnvironmentRpcCommand: () => Symbol("rpc-command"),
  executeAtomQuery: () => {
    throw new Error("Unexpected network query in the inline read test");
  },
  runAtomCommand: () => {
    throw new Error("Unexpected network command in the inline read test");
  },
  squashAtomCommandFailure: (result: { readonly error: unknown }) => result.error,
}));

vi.mock("../lib/attachmentUpload", () => ({
  releasePendingAttachmentUploads: composerAttachmentCleanupMocks.releaseUploads,
}));

vi.mock("../features/sharing/incoming-share-storage", () => ({
  loadIncomingShareDrafts: incomingShareStorageMocks.load,
}));

import type { DraftComposerAttachment } from "../lib/composerImages";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { appAtomRegistry } from "./atom-registry";
import { startComposerDraftOperation } from "./composerDraftOperations";
import {
  appendUnsentQuestionAttachments,
  moveQuestionAttachmentsToThread,
} from "./question-attachment-preparation";
import { threadOutboxManager } from "./thread-outbox";
import {
  decodeQueuedThreadMessage,
  encodeQueuedThreadMessage,
  queuedMessageOrigin,
} from "./thread-outbox-model";
import {
  appendComposerDraftAttachments,
  captureComposerDraftInsertion,
  appendComposerDraftText,
  insertComposerCitation,
  insertComposerDraftText,
  markComposerDraftHtmlCardTainted,
  mergeComposerDraftContent,
  moveComposerDraftContent,
  countComposerDraftAttachmentsAfterSelection,
  getComposerDraftAfterSelection,
  archiveCloudComposerDrafts,
  clearComposerDraftContent,
  clearComposerDraftContentState,
  subscribeComposerDraftModelReconciliation,
  clearComposerDraftsEnvironment,
  clearComposerFocusRequest,
  clearComposerReplyTarget,
  composerDraftsAtom,
  composerFocusRequestAtom,
  composerCloudDraftsAtom,
  createNewTaskDraft,
  createComposerDraftContextHistory,
  findLocalComposerClipboardAttachment,
  setComposerDraftContext,
  decodePersistedComposerState,
  ensureComposerDraftsLoaded,
  type ComposerDraft,
  findNewTaskDraftKeys,
  flushComposerDrafts,
  getComposerCloudAccountId,
  getComposerDraftSnapshot,
  getComposerReplyTarget,
  mergeComposerDraftContentState,
  migrateLegacyNewTaskDraft,
  modelOptionMemoryAtom,
  releaseUnusedComposerAttachmentFiles,
  removeComposerDraftsForEnvironment,
  replaceComposerDraftAttachments,
  resetComposerDraftsLoadState,
  restoreCloudComposerDrafts,
  retargetNewTaskDraft,
  setComposerDraftText,
  setComposerReplyTarget,
  cutComposerDraftImageIds,
  insertComposerDraftContext,
  rememberComposerDraftSelection,
  requestComposerFocus,
  setComposerDraftAttachmentUpload,
  waitForComposerDraftsLoaded,
  stickyComposerModelSelectionAtom,
  undoComposerDraftMergeState,
  updateComposerDraftSettings,
} from "./use-composer-drafts";

const DRAFT: ComposerDraft = {
  text: "hello",
  attachments: [],
};

afterEach(() => {
  vi.useRealTimers();
  resetComposerDraftsLoadState();
  composerDraftFileMocks.setDocument({ schemaVersion: 1, drafts: {} });
  composerDraftFileMocks.setReadError(null);
  composerDraftFileMocks.setWriteError(null);
  composerDraftFileMocks.setNextWriteBarrier(null);
  composerDraftFileMocks.setOnWrite(null);
  composerDraftFileMocks.resetWrites();
  composerDraftFileMocks.readImage.mockReset();
  composerDraftFileMocks.readImage.mockResolvedValue("YWJj");
  appAtomRegistry.set(composerDraftsAtom, {});
  appAtomRegistry.set(composerCloudDraftsAtom, { accountId: null, signedOut: {} });
  appAtomRegistry.set(stickyComposerModelSelectionAtom, null);
  appAtomRegistry.set(modelOptionMemoryAtom, {});
  appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
  composerAttachmentCleanupMocks.remove.mockClear();
  composerAttachmentCleanupMocks.releaseUploads.mockReset();
  composerAttachmentCleanupMocks.releaseUploads.mockResolvedValue(undefined);
  incomingShareStorageMocks.load.mockReset();
  incomingShareStorageMocks.load.mockResolvedValue([]);
});

function modelReconciliationHarness(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  initialStatus: EnvironmentShellStatus = "live",
) {
  const tasks: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      tasks.push(task);
      return () => {};
    },
  });
  onTestFinished(() => registry.dispose());
  const flush = () => {
    for (let task = tasks.shift(); task !== undefined; task = tasks.shift()) task();
  };
  const selectedThreadId = ThreadId.make("another-selected-thread");
  const initialSnapshot: OrchestrationV2ShellSnapshot = {
    ...v2ShellSnapshot,
    threads: [
      { ...v2ThreadShell, id: threadId },
      { ...v2ThreadShell, id: selectedThreadId },
    ],
  };
  const shellStateAtom = Atom.make<EnvironmentShellState>({
    ...EMPTY_SHELL_STATE,
    snapshot: Option.some(initialSnapshot),
    status: initialStatus,
  });
  const shellResultAtom = Atom.map(shellStateAtom, AsyncResult.success);
  const snapshotAtom = createEnvironmentSnapshotAtom(() => shellResultAtom)(environmentId);
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map([
      [
        environmentId,
        {
          target: new PrimaryConnectionTarget({
            environmentId,
            label: "Environment",
            httpBaseUrl: "https://example.test",
            wsBaseUrl: "wss://example.test",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ],
    ]),
  });
  const noPendingThreadIdsAtom = Atom.make((): ReadonlySet<ThreadId> => new Set());
  const shells = createEnvironmentThreadShellAtoms({
    catalogValueAtom,
    connectionPhaseAtom: () => Atom.make("connected" as const),
    snapshotAtom: () => snapshotAtom,
    shellStateAtom: () => Atom.make({ status: "live" as const, removedAt: new Map() }),
    threadFamilyAtom: () => Atom.make(AsyncResult.initial()),
    hiddenThreadTagsAtom: () => Atom.make(null),
    threadGroupsEnabledAtom: () => Atom.make(true),
  });
  const selectedShell = shells.threadShellAtom({ environmentId, threadId: selectedThreadId });
  onTestFinished(registry.mount(selectedShell));
  onTestFinished(
    subscribeComposerDraftModelReconciliation({
      registry,
      threadShellAtom: shells.threadShellAtom,
      threadRefsAtom: shells.threadRefsAtom,
      shellStateAtom: () => shellResultAtom,
      pendingThreadIdsAtom: () => noPendingThreadIdsAtom,
    }),
  );
  flush();
  return {
    flush,
    setStatus(status: EnvironmentShellStatus) {
      registry.set(shellStateAtom, { ...registry.get(shellStateAtom), status });
      flush();
    },
    update(changes: Partial<OrchestrationV2ThreadShell>, status?: EnvironmentShellStatus) {
      const state = registry.get(shellStateAtom);
      const snapshot = Option.getOrThrow(state.snapshot);
      registry.set(shellStateAtom, {
        ...state,
        status: status ?? state.status,
        snapshot: Option.some(
          applyShellStreamEvent(snapshot, {
            kind: "thread.updated",
            location: "active",
            sequence: snapshot.snapshotSequence + 1,
            thread: { ...snapshot.threads[0]!, ...changes },
          }),
        ),
      });
      flush();
      expect(registry.get(selectedShell)?.id).toBe(selectedThreadId);
    },
    model: () => registry.get(shells.threadShellAtom({ environmentId, threadId }))!.modelSelection,
  };
}

describe("mobile composer drafts", () => {
  it.each([false])(
    "restores visible file chips from legacy drafts (archived: %s)",
    async (archived) => {
      const file = {
        type: "file" as const,
        id: "legacy-file",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 10,
        fileUri: "file:///notes.txt",
      };
      const image = { ...file, id: "photo", name: "photo.png", mimeType: "image/png" };
      const video = { ...file, id: "video", name: "clip.mp4", mimeType: "video/mp4" };
      const legacy = { text: "Review these", attachments: [file, image, video] };
      const document = {
        schemaVersion: 1,
        drafts: archived ? {} : { thread: legacy },
        ...(archived
          ? { signedOutDrafts: { account: { drafts: { thread: legacy }, queuedMessages: [] } } }
          : {}),
      };
      const decoded = decodePersistedComposerState(document);
      const restored = archived
        ? decoded.cloudDrafts.signedOut.account?.drafts.thread
        : decoded.drafts.thread;
      expect(restored?.text).toBe("Review these [notes.txt](t3-context://v1/file/legacy-file) ");
      expect(restored?.attachments).toEqual(legacy.attachments);
      expect(restored?.context?.records).toEqual([
        expect.objectContaining({ kind: "file", attachmentId: file.id }),
      ]);
      expect(
        decodePersistedComposerState({ schemaVersion: 1, drafts: { thread: restored } }).drafts
          .thread,
      ).toEqual(restored);
      appAtomRegistry.set(composerDraftsAtom, { thread: restored! });
      setComposerDraftText("thread", "Review these");
      expect(getComposerDraftSnapshot("thread").attachments).toEqual([image, video]);
      await releaseUnusedComposerAttachmentFiles([file]);
    },
  );
  it.each([true])(
    "restores deleted file chips and releases undo history (uploaded: %s)",
    async (uploaded) => {
      const key = "environment:undo-file";
      const file = {
        type: "file" as const,
        id: "undo-file",
        name: "notes.txt",
        mimeType: "text/plain",
        sizeBytes: 1,
        fileUri: "file:///documents/t3-composer-attachments/undo-file.txt",
        ...(uploaded
          ? {
              uploadedAttachmentId: "pending-upload",
              uploadEnvironmentId: EnvironmentId.make("environment"),
            }
          : {}),
      };
      appendComposerDraftAttachments(key, [file], { appendReference: true });
      const original = getComposerDraftSnapshot(key);
      const history = createComposerDraftContextHistory();
      const changeText = (text: string) => {
        const restored = history.restore(text, getComposerDraftSnapshot(key));
        setComposerDraftText(key, text);
        setComposerDraftContext(key, restored.context);
        appendComposerDraftAttachments(key, restored.attachments, { restore: true });
      };
      try {
        changeText("");
        expect(getComposerDraftSnapshot(key).attachments).toEqual([]);
        await releaseUnusedComposerAttachmentFiles([file]);
        expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalledWith(file.fileUri);
        changeText(original.text);
        expect(getComposerDraftSnapshot(key).context).toEqual(original.context);
        expect(getComposerDraftSnapshot(key).attachments).toEqual([
          { ...file, uploadedAttachmentId: undefined, uploadEnvironmentId: undefined },
        ]);
        changeText("");
        const environmentId = EnvironmentId.make("environment");
        expect(
          findLocalComposerClipboardAttachment([environmentId], environmentId, "pending-upload")
            ?.id,
        ).toBe(file.id);
      } finally {
        history.dispose();
      }
      await releaseUnusedComposerAttachmentFiles([file]);
      expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(file.fileUri);
    },
  );

  it("releases an inactive thread pick only after its queued model becomes durable", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const threadId = ThreadId.make("thread-1");
    const key = `${environmentId}:${threadId}`;
    const pick = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
    setComposerDraftText(key, "keep this unsent follow-up");
    appendComposerDraftAttachments(
      key,
      [
        {
          type: "file",
          id: "file",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 4,
          fileUri: "file:///notes.txt",
        },
      ],
      { appendReference: true },
    );
    updateComposerDraftSettings(key, {
      modelSelection: pick,
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    const before = getComposerDraftSnapshot(key);
    const remoteKey = `environment-remote:${threadId}`;
    updateComposerDraftSettings(remoteKey, { modelSelection: pick });
    const remoteBefore = getComposerDraftSnapshot(remoteKey);
    const h = modelReconciliationHarness(environmentId, threadId);

    h.update({ status: "queued" });
    expect(getComposerDraftSnapshot(key)).toEqual(before);
    h.update({
      status: "running",
      modelSelection: { ...pick, options: [{ id: "fastMode", value: false }] },
    });
    expect(getComposerDraftSnapshot(key)).toEqual({ ...before, modelSelection: undefined });
    expect(getComposerDraftSnapshot(remoteKey)).toEqual(remoteBefore);

    h.update({
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5-5",
      },
    });
    expect(getComposerDraftSnapshot(key).modelSelection ?? h.model()).toEqual(h.model());
    expect(getComposerDraftSnapshot(key)).toEqual({ ...before, modelSelection: undefined });
  });

  it("retains an unavailable provider pick through differing durable model updates", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const threadId = ThreadId.make("thread-1");
    const key = `${environmentId}:${threadId}`;
    const pick: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex-secondary"),
      model: "gpt-5.5",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: true },
      ],
    };
    updateComposerDraftSettings(key, { modelSelection: pick });
    const before = getComposerDraftSnapshot(key);
    const h = modelReconciliationHarness(environmentId, threadId);
    expect(getComposerDraftSnapshot(key)).toEqual(before);
    for (const modelSelection of [
      { ...pick, instanceId: ProviderInstanceId.make("codex") },
      { ...pick, model: "gpt-5.4" },
      { ...pick, options: [{ id: "reasoningEffort", value: "high" }] },
      {
        ...pick,
        options: [
          { id: "reasoningEffort", value: "low" },
          { id: "fastMode", value: true },
        ],
      },
    ]) {
      h.update({ modelSelection });
      expect(getComposerDraftSnapshot(key)).toEqual(before);
    }
    h.update({ modelSelection: { ...pick, options: pick.options!.toReversed() } });
    expect(appAtomRegistry.get(composerDraftsAtom)[key]).toBeUndefined();
  });

  it("drops chips and records for attachments a replace no longer keeps", () => {
    const key = "new-task:draft-1";
    const kept = {
      type: "file" as const,
      id: "kept-file",
      name: "kept.txt",
      mimeType: "text/plain",
      sizeBytes: 1,
      fileUri: "file:///kept.txt",
    };
    const dropped = {
      type: "file" as const,
      id: "dropped-file",
      name: "dropped.txt",
      mimeType: "text/plain",
      sizeBytes: 1,
      fileUri: "file:///dropped.txt",
    };
    appendComposerDraftAttachments(key, [kept, dropped], { appendReference: true });

    const before = getComposerDraftSnapshot(key);
    expect(before.text).toContain("dropped.txt");
    expect(before.context?.records).toHaveLength(2);

    replaceComposerDraftAttachments(key, [kept]);

    const after = getComposerDraftSnapshot(key);
    expect(after.attachments.map((attachment) => attachment.id)).toEqual([kept.id]);
    expect(after.text).not.toContain("dropped.txt");
    expect(after.context?.records.map((record) => record.contextId)).toEqual([
      before.context?.records[0]?.contextId,
    ]);
  });

  it("keeps attachments in the order they were added when an earlier one is ready last", () => {
    const key = "environment:added-order";
    const file = (id: string) => ({
      type: "file" as const,
      id,
      name: `${id}.txt`,
      mimeType: "text/plain",
      sizeBytes: 1,
      fileUri: `file:///${id}.txt`,
    });
    // A long pasted text is still being written when a picked file is ready.
    const paste = startComposerDraftOperation(key);
    const pick = startComposerDraftOperation(key);
    appendComposerDraftAttachments(key, [file("picked")], { addition: pick.addition });
    pick.finish();
    appendComposerDraftAttachments(key, [file("pasted")], { addition: paste.addition });
    paste.finish();
    appendComposerDraftAttachments(key, [file("restored")], { restore: true });

    expect(getComposerDraftSnapshot(key).attachments.map(({ id }) => id)).toEqual([
      "pasted",
      "picked",
      "restored",
    ]);
  });

  it.each([
    { name: "notes.txt", mimeType: "text/plain" },
    { name: "document-photo.png", mimeType: "image/png" },
  ])(
    "removes $name after its last reference is deleted, while retaining native images",
    async ({ name, mimeType }) => {
      const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
      onTestFinished(() => outboxLoad.mockRestore());
      const cleanup = Promise.withResolvers<void>();
      composerAttachmentCleanupMocks.remove.mockImplementationOnce(async () => {
        cleanup.resolve();
      });
      const key = "environment-1:remove-context-files";
      const file = {
        id: "file-1",
        type: "file" as const,
        name,
        mimeType,
        sizeBytes: 4,
        fileUri: `file:///${name}`,
      };
      const image = {
        ...file,
        id: "image-1",
        type: "image" as const,
        name: "image.png",
        mimeType: "image/png",
        fileUri: "file:///image.png",
        previewUri: "file:///image.png",
      };
      appendComposerDraftAttachments(key, [file, image], { appendReference: true });
      const fileLink = formatComposerContextReference(
        getComposerDraftSnapshot(key).context!.records[0]!,
      );
      setComposerDraftText(key, `${fileLink} ${fileLink}`);
      expect(getComposerDraftSnapshot(key).attachments).toEqual([file, image]);
      setComposerDraftText(key, fileLink);
      expect(getComposerDraftSnapshot(key).attachments).toEqual([file, image]);
      expect(
        countComposerDraftAttachmentsAfterSelection(key, {
          text: fileLink,
          start: 0,
          end: fileLink.length,
        }),
      ).toBe(1);
      setComposerDraftText(key, "plain text");
      expect(getComposerDraftSnapshot(key).attachments).toEqual([image]);
      await cleanup.promise;
    },
  );
  it.each(["environment-1:thread"])(
    "preserves the captured paste selection across async writes in %s",
    async (key) => {
      const file = {
        id: "paste",
        type: "file" as const,
        name: "pasted-text.txt",
        mimeType: "text/plain",
        sizeBytes: 40_000,
        fileUri: "file:///paste.txt",
      };
      setComposerDraftText(key, "before selected after");
      const insertion = captureComposerDraftInsertion(key, { start: 7, end: 15 });
      const write = Promise.withResolvers<typeof file>();
      const pending = write.promise.then((attachment) =>
        appendComposerDraftAttachments(key, [attachment], { appendReference: true, insertion }),
      );
      rememberComposerDraftSelection(key, insertion.text, { start: 0, end: 6 });
      rememberComposerDraftSelection("another-draft", "unrelated", { start: 0, end: 9 });
      write.resolve(file);
      expect(await pending).toBe(0);
      const draft = getComposerDraftSnapshot(key);
      expect(draft.text).toBe("before [pasted-text.txt](t3-context://v1/file/paste) after");
      expect(draft.attachments).toEqual([file]);
    },
  );

  describe("image chips without prompt text", () => {
    const image = {
      id: "photo",
      type: "image" as const,
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 4,
      fileUri: "file:///photo.png",
      previewUri: "file:///photo.png",
    };
    const pickedImage = {
      id: "picked-image",
      type: "file" as const,
      name: "scan.jpg",
      mimeType: "image/jpeg",
      sizeBytes: 4,
      fileUri: "file:///scan.jpg",
    };
    const video = {
      id: "clip",
      type: "file" as const,
      name: "clip.mp4",
      mimeType: "video/mp4",
      sizeBytes: 4,
      fileUri: "file:///clip.mp4",
    };
    const notes = {
      id: "notes",
      type: "file" as const,
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      fileUri: "file:///notes.txt",
    };
    const options = { appendReference: true, skipImageReferencesWithoutText: true } as const;

    it("adds image chips only once the prompt has text, and always chips other files", () => {
      const key = "environment-1:image-only-draft";
      expect(appendComposerDraftAttachments(key, [image, pickedImage, video, notes], options)).toBe(
        0,
      );
      const empty = getComposerDraftSnapshot(key);
      expect(empty.text).toBe(
        "[clip.mp4](t3-context://v1/file/clip) [notes.txt](t3-context://v1/file/notes) ",
      );
      expect(empty.attachments).toEqual([image, pickedImage, video, notes]);

      const textKey = "environment-1:image-with-text-draft";
      setComposerDraftText(textKey, "Look at ");
      const insertion = captureComposerDraftInsertion(textKey, { start: 8, end: 8 });
      expect(appendComposerDraftAttachments(textKey, [image], { ...options, insertion })).toBe(0);
      expect(getComposerDraftSnapshot(textKey).text).toBe(
        "Look at ![photo.png](t3-context://v1/image/photo) ",
      );
    });
  });

  it("moves none of a question's images when the thread draft has no room for every chip", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const records = Array.from({ length: 199 }, (_, index) => ({
      version: 1 as const,
      kind: "terminal" as const,
      contextId: ComposerContextId.make(`terminal-${index}`),
      label: `Output ${index}`,
      terminalId: "main",
      terminalLabel: "Terminal",
      lineStart: 1,
      lineEnd: 1,
      text: "Build failed",
    }));
    const threadKey = "environment-1:full-context-thread";
    const thread = {
      text: records.map(formatComposerContextReference).join(" "),
      attachments: [],
      context: { version: 1 as const, records },
    };
    appAtomRegistry.set(composerDraftsAtom, { [threadKey]: thread });
    const images = ["shade", "tint"].map((id) => ({
      id,
      type: "image" as const,
      name: `${id}.png`,
      mimeType: "image/png",
      sizeBytes: id.length,
      fileUri: `file:///${id}.png`,
      previewUri: `file:///${id}.png`,
    }));
    const questionKey = "environment-1:question-draft";
    appendComposerDraftAttachments(questionKey, images);

    expect(moveQuestionAttachmentsToThread(questionKey, threadKey)).toBe(false);
    expect(getComposerDraftSnapshot(threadKey)).toEqual(thread);
    expect(getComposerDraftSnapshot(questionKey).attachments).toEqual(images);
    await releaseUnusedComposerAttachmentFiles(images);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    // A stopped question has nowhere else to keep them, so they go past the caps.
    expect(appendUnsentQuestionAttachments(threadKey, images, { uncapped: true })).toBe(0);
    expect(getComposerDraftSnapshot(threadKey).attachments).toEqual(images);

    appAtomRegistry.set(composerDraftsAtom, {
      [threadKey]: thread,
      [questionKey]: { text: "", attachments: images },
    });
    setComposerDraftText(threadKey, "");
    expect(moveQuestionAttachmentsToThread(questionKey, threadKey)).toBe(true);
    expect(getComposerDraftSnapshot(threadKey).attachments).toEqual(images);
    expect(getComposerDraftSnapshot(questionKey).attachments).toEqual([]);
  });

  it.each(["attachment"])("releases a selected file when replaced by %s", async (kind) => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const cleanup = Promise.withResolvers<void>();
    composerAttachmentCleanupMocks.remove.mockImplementationOnce(async () => {
      cleanup.resolve();
      return undefined;
    });
    const key = "environment-1:replace-file";
    const files = Array.from({ length: 100 }, (_, index) => ({
      id: `file-${index}`,
      type: "file" as const,
      name: `notes-${index}.txt`,
      mimeType: "text/plain",
      sizeBytes: 4,
      fileUri: `file:///notes-${index}.txt`,
    }));
    appendComposerDraftAttachments(key, files, { appendReference: true });
    const firstLink = "[notes-0.txt](t3-context://v1/file/file-0)";
    const insertion = captureComposerDraftInsertion(key, { start: 0, end: firstLink.length });
    expect(countComposerDraftAttachmentsAfterSelection(key, insertion)).toBe(99);
    expect(getComposerDraftAfterSelection(key, insertion).context?.records).toHaveLength(99);
    const replacement = { ...files[0]!, id: "replacement", fileUri: "file:///replacement.txt" };
    if (kind === "attachment") {
      expect(
        appendComposerDraftAttachments(key, [replacement], { appendReference: true, insertion }),
      ).toBe(0);
    } else if (kind === "imported context") {
      const record = {
        version: 1 as const,
        kind: "file" as const,
        contextId: ComposerContextId.make("replacement"),
        attachmentId: replacement.id,
        label: replacement.name,
        name: replacement.name,
        mimeType: replacement.mimeType,
        sizeBytes: replacement.sizeBytes,
      };
      expect(
        insertComposerDraftContext(
          key,
          {
            text: formatComposerContextReference(record),
            context: { version: 1, records: [record] },
            attachments: [replacement],
          },
          insertion,
        ),
      ).toBe(true);
      expect(getComposerDraftSnapshot(key).attachments).toHaveLength(100);
      expect(getComposerDraftSnapshot(key).context?.records).toContainEqual(record);
      expect(getComposerDraftSnapshot(key).text).toBe(
        `${formatComposerContextReference(record)}${insertion.text.slice(firstLink.length)}`,
      );
    } else {
      insertComposerDraftContext(
        key,
        { text: "replacement", context: { version: 1, records: [] } },
        insertion,
      );
    }
    const draft = getComposerDraftSnapshot(key);
    expect(draft.attachments.map((file) => file.id)).not.toContain("file-0");
    expect(draft.attachments.slice(0, 99)).toEqual(files.slice(1));
    expect(draft.context?.records.some((record) => record.contextId === "file-0")).toBe(false);
    await cleanup.promise;
    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(files[0]!.fileUri);
  });

  it("inserts an attachment inside an opening bold delimiter without breaking it", () => {
    const key = "environment-1:bold-thread";
    const file = {
      id: "bold",
      type: "file" as const,
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      fileUri: "file:///notes.txt",
    };
    setComposerDraftText(key, "**bold**");
    const insertion = captureComposerDraftInsertion(key, { start: 2, end: 2 });
    appendComposerDraftAttachments(key, [file], { appendReference: true, insertion });
    expect(getComposerDraftSnapshot(key).text).toBe(
      "**[notes.txt](t3-context://v1/file/bold) bold**",
    );
  });

  it("inserts context at the saved caret and retains its payload through persistence and restore", () => {
    const draftKey = "context-environment:context-thread";
    const record = {
      version: 1 as const,
      kind: "terminal" as const,
      contextId: ComposerContextId.make("context-terminal"),
      label: "Build output",
      terminalId: "main",
      terminalLabel: "Terminal",
      lineStart: 1,
      lineEnd: 1,
      text: "Build failed",
    };
    const reference = "[Build output](t3-context://v1/terminal/context-terminal)";
    setComposerDraftText(draftKey, "Fix this next");
    rememberComposerDraftSelection(draftKey, "Fix this next", { start: 4, end: 8 });
    insertComposerDraftContext(draftKey, {
      text: reference,
      context: { version: 1, records: [record] },
    });
    const draft = getComposerDraftSnapshot(draftKey);
    expect(draft.text).toBe(`Fix ${reference} next`);
    const decoded = decodePersistedComposerState(
      JSON.parse(JSON.stringify({ schemaVersion: 1, drafts: { [draftKey]: draft } })),
    ).drafts[draftKey];
    expect(decoded?.context?.records).toEqual([record]);
    const restored = mergeComposerDraftContentState(
      { [draftKey]: { text: "Additional work", attachments: [] } },
      draftKey,
      decoded!,
    );
    expect(restored[draftKey]?.text).toContain(reference);
    expect(restored[draftKey]?.context?.records).toEqual([record]);
    expect(clearComposerDraftContentState(restored, draftKey)[draftKey]?.context).toBeUndefined();
    setComposerDraftText(draftKey, "Fix next");
    expect(getComposerDraftSnapshot(draftKey).context).toBeUndefined();
  });

  it("keeps one photo when its cut chip is pasted back into the draft", () => {
    const key = "environment-1:cut-photo";
    const photo = {
      type: "image" as const,
      id: "photo",
      name: "harbor-chart.png",
      mimeType: "image/png",
      sizeBytes: 38_000,
      fileUri: "file:///documents/t3-composer-attachments/photo.png",
      previewUri: "file:///documents/t3-composer-attachments/photo.png",
    };
    setComposerDraftText(key, "Main five ");
    appendComposerDraftAttachments(key, [photo], { appendReference: true });
    const [chip] = getComposerDraftSnapshot(key).context!.records;
    // Cutting the chip leaves the photo in the strip.
    setComposerDraftText(key, "Main five ");
    expect(getComposerDraftSnapshot(key).attachments).toEqual([photo]);

    // The copied chip names the draft's photo, so the paste reuses it instead of importing a copy.
    const environmentId = EnvironmentId.make("environment-1");
    const cut = cutComposerDraftImageIds(getComposerDraftSnapshot(key), environmentId);
    expect([...cut]).toEqual([["photo", "photo"]]);
    const record = { ...chip!, contextId: ComposerContextId.make("pasted") };
    insertComposerDraftContext(key, {
      text: formatComposerContextReference(record),
      context: { version: 1, records: [record] },
    });

    expect(getComposerDraftSnapshot(key).attachments).toEqual([photo]);
    expect(getComposerDraftSnapshot(key).context?.records).toEqual([record]);
    // A pasted chip that names this photo by its uploaded id reuses it too.
    expect(
      cutComposerDraftImageIds(
        {
          ...getComposerDraftSnapshot(key),
          context: undefined,
          attachments: [
            { ...photo, uploadedAttachmentId: "server-photo", uploadEnvironmentId: environmentId },
          ],
        },
        environmentId,
      ).get("server-photo"),
    ).toBe("photo");
    // A photo still referenced by a chip is never reused.
    expect(cutComposerDraftImageIds(getComposerDraftSnapshot(key), environmentId).size).toBe(0);
  });

  it("drops duplicate attachments, releases their files, and keeps them on restore", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const cleanup = Promise.withResolvers<void>();
    composerAttachmentCleanupMocks.remove.mockImplementationOnce(async () => {
      cleanup.resolve();
    });
    const makeVideo = (id: string) => ({
      id,
      type: "file" as const,
      name: "clip.mov",
      mimeType: "video/quicktime",
      sizeBytes: 42,
      fileUri: `file:///documents/t3-composer-attachments/${id}.mov`,
    });
    const draftKey = "new-task:environment-1:project-duplicates";
    appAtomRegistry.set(composerDraftsAtom, {
      [draftKey]: { text: "", attachments: [makeVideo("held")] },
    });

    expect(
      appendComposerDraftAttachments(draftKey, [makeVideo("again"), makeVideo("again-2")]),
    ).toBe(0);
    expect(appAtomRegistry.get(composerDraftsAtom)[draftKey]?.attachments).toEqual([
      makeVideo("held"),
    ]);
    await cleanup.promise;
    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(makeVideo("again").fileUri);

    appendComposerDraftAttachments(draftKey, [makeVideo("restored")], { restore: true });
    expect(appAtomRegistry.get(composerDraftsAtom)[draftKey]?.attachments).toHaveLength(2);

    // Every native paste is named pasted-image.png, so only the bytes tell two pastes apart.
    const makePaste = (id: string, base64: string) => ({
      id,
      type: "image" as const,
      name: "pasted-image.png",
      mimeType: "image/png",
      sizeBytes: 3,
      dataUrl: `data:image/png;base64,${base64}`,
      previewUri: `data:image/png;base64,${base64}`,
    });
    const pasteKey = "new-task:environment-1:project-pastes";
    appendComposerDraftAttachments(pasteKey, [makePaste("red", "AQID")]);
    appendComposerDraftAttachments(pasteKey, [
      makePaste("blue", "BAUG"),
      makePaste("red-2", "AQID"),
    ]);
    expect(
      appAtomRegistry.get(composerDraftsAtom)[pasteKey]?.attachments.map(({ id }) => id),
    ).toEqual(["red", "blue"]);

    // Each paste is stored under a new file name, so only the content digest catches a repeat.
    const makeStoredPaste = (id: string, contentDigest?: string) => ({
      id,
      type: "image" as const,
      name: "pasted-image.png",
      mimeType: "image/png",
      sizeBytes: 3,
      fileUri: `file:///documents/t3-composer-attachments/${id}-pasted-image.png`,
      previewUri: `file:///documents/t3-composer-attachments/${id}-pasted-image.png`,
      ...(contentDigest === undefined ? {} : { contentDigest }),
    });
    const storedKey = "new-task:environment-1:project-stored-pastes";
    appendComposerDraftAttachments(storedKey, [makeStoredPaste("red", "digest-red")]);
    const repeatCleanup = Promise.withResolvers<void>();
    onTestFinished(() => {
      composerAttachmentCleanupMocks.remove.mockImplementation(async () => undefined);
    });
    composerAttachmentCleanupMocks.remove.mockImplementation(async (uri) => {
      if (uri === makeStoredPaste("red-2").fileUri) repeatCleanup.resolve();
      return undefined;
    });
    appendComposerDraftAttachments(storedKey, [
      makeStoredPaste("green", "digest-green"),
      makeStoredPaste("red-2", "digest-red"),
      makeStoredPaste("legacy"),
    ]);
    expect(
      appAtomRegistry.get(composerDraftsAtom)[storedKey]?.attachments.map(({ id }) => id),
    ).toEqual(["red", "green", "legacy"]);
    await repeatCleanup.promise;
  });

  it("keeps shared attachment files until every draft releases them", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const file = {
      id: "file-1",
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      fileUri: "file:///documents/t3-composer-attachments/report.pdf",
    };
    appAtomRegistry.set(composerDraftsAtom, {
      source: { text: "First draft", attachments: [file] },
      copied: { text: "Second draft", attachments: [file] },
    });

    await releaseUnusedComposerAttachmentFiles([file]);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    appAtomRegistry.set(composerDraftsAtom, {
      copied: { text: "Second draft", attachments: [file] },
    });
    await releaseUnusedComposerAttachmentFiles([file]);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    appAtomRegistry.set(composerDraftsAtom, {});
    await releaseUnusedComposerAttachmentFiles([file]);
    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(file.fileUri);
  });

  it("retains a referenced file-backed image and releases it once unreferenced", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const image = {
      id: "image-1",
      type: "image" as const,
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 3,
      fileUri: "file:///documents/t3-composer-attachments/photo.png",
      previewUri: "file:///documents/t3-composer-attachments/photo.png",
    };
    appAtomRegistry.set(composerDraftsAtom, {
      "environment-1:thread-1": { text: "look at this", attachments: [image] },
    });

    await releaseUnusedComposerAttachmentFiles([image]);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    appAtomRegistry.set(composerDraftsAtom, {});
    appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {
      "environment-1:thread-1": [
        {
          environmentId: EnvironmentId.make("environment-1"),
          threadId: ThreadId.make("thread-1"),
          messageId: MessageId.make("queued-image"),
          commandId: CommandId.make("command-image"),
          text: "look at this",
          attachments: [image],
          createdAt: "2026-08-31T12:00:00.000Z",
        },
      ],
    });
    await releaseUnusedComposerAttachmentFiles([image]);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
    await releaseUnusedComposerAttachmentFiles([image]);
    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledExactlyOnceWith(image.fileUri);
  });

  it("retains offline image bytes and newer edits when an early upload finishes", async () => {
    const key = "environment-1:thread-1";
    const image = {
      id: "photo",
      type: "image" as const,
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 3,
      dataUrl: "data:image/png;base64,YWJj",
      previewUri: "file:///photo.png",
    };
    const second = { ...image, id: "second", name: "second.png" };
    const uploaded = {
      ...image,
      uploadedAttachmentId: "pending-photo",
      uploadEnvironmentId: EnvironmentId.make("environment-1"),
    };
    composerDraftFileMocks.setDocument({ schemaVersion: 1, drafts: {} });
    appendComposerDraftAttachments(key, [image]);
    setComposerDraftText(key, "Edited while uploading");
    appendComposerDraftAttachments(key, [second]);
    expect(setComposerDraftAttachmentUpload(key, uploaded)).toBe(true);
    await flushComposerDrafts();

    appAtomRegistry.set(composerDraftsAtom, {});
    resetComposerDraftsLoadState();
    await waitForComposerDraftsLoaded();
    expect(getComposerDraftSnapshot(key)).toMatchObject({
      text: "Edited while uploading",
      attachments: [uploaded, second],
    });
    expect(setComposerDraftAttachmentUpload(key, { ...uploaded, id: "removed-photo" })).toBe(false);
    expect(getComposerDraftSnapshot(key).attachments).toHaveLength(2);
  });

  it.each(["file", "image"] as const)(
    "keeps signed-out %s attachments through cleanup and restart, and restores only the owning account",
    async (type) => {
      const load = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
      onTestFinished(() => load.mockRestore());
      await waitForComposerDraftsLoaded();
      const environmentId = EnvironmentId.make("cloud-environment");
      const key = `${environmentId}:thread-1`;
      const name = type === "image" ? "notes.png" : "notes.pdf";
      const metadata = {
        id: "local-notes",
        name,
        mimeType: type === "image" ? "image/png" : "application/pdf",
        sizeBytes: 42,
        fileUri: `file:///documents/t3-composer-attachments/${name}`,
        uploadEnvironmentId: environmentId,
        uploadedAttachmentId: "pending-notes",
      };
      const file =
        type === "image"
          ? { ...metadata, type, previewUri: metadata.fileUri }
          : { ...metadata, type };
      const queued = {
        environmentId,
        threadId: ThreadId.make("thread-2"),
        messageId: MessageId.make("queued-1"),
        commandId: CommandId.make("command-1"),
        text: "Send later",
        attachments: [file],
        createdAt: "2026-08-31T12:00:00.000Z",
      };
      appAtomRegistry.set(composerDraftsAtom, {
        [key]: { text: "Unsent notes", attachments: [file] },
        "direct-environment:thread-1": DRAFT,
        "pending-task:queued-1": { text: "Edited queued task", attachments: [file] },
      });
      appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, { queued: [queued] });
      await archiveCloudComposerDrafts("account-a", new Set([environmentId]), [
        environmentId,
        EnvironmentId.make("direct-environment"),
      ]);
      expect(appAtomRegistry.get(composerDraftsAtom)).toEqual({
        "direct-environment:thread-1": DRAFT,
      });

      appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
      await clearComposerDraftsEnvironment(environmentId);
      await releaseUnusedComposerAttachmentFiles([file]);
      expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();
      expect(composerAttachmentCleanupMocks.releaseUploads).not.toHaveBeenCalled();

      appAtomRegistry.set(composerDraftsAtom, {});
      appAtomRegistry.set(composerCloudDraftsAtom, { accountId: null, signedOut: {} });
      resetComposerDraftsLoadState();
      await waitForComposerDraftsLoaded();
      await restoreCloudComposerDrafts("account-b");
      expect(getComposerDraftSnapshot(key).attachments).toEqual([]);
      expect(appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom)).toEqual({});
      const enqueue = vi.spyOn(threadOutboxManager, "enqueue").mockResolvedValue();
      onTestFinished(() => enqueue.mockRestore());
      await restoreCloudComposerDrafts("account-a");
      expect(getComposerDraftSnapshot(key)).toEqual(
        type === "image"
          ? { text: "Unsent notes", attachments: [file] }
          : {
              text: "Unsent notes [notes.pdf](t3-context://v1/file/local-notes) ",
              attachments: [file],
              context: {
                version: 1,
                records: [
                  {
                    version: 1,
                    contextId: file.id,
                    kind: "file",
                    label: file.name,
                    attachmentId: file.id,
                    name: file.name,
                    mimeType: file.mimeType,
                    sizeBytes: file.sizeBytes,
                  },
                ],
              },
            },
      );
      expect(getComposerDraftSnapshot("pending-task:queued-1").text).toBe(
        type === "image"
          ? "Edited queued task"
          : "Edited queued task [notes.pdf](t3-context://v1/file/local-notes) ",
      );
      expect(enqueue).toHaveBeenCalledExactlyOnceWith(queued);
      expect(appAtomRegistry.get(composerCloudDraftsAtom).signedOut).toEqual({});
      const persisted = decodePersistedComposerState(
        JSON.parse(composerDraftFileMocks.getDocument()),
      );
      expect(persisted.drafts[key]?.attachments).toEqual([file]);
      expect(persisted.cloudDrafts.accountId).toBe("account-a");
    },
  );

  it("removes an unreferenced local file and its pending upload", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const environmentId = EnvironmentId.make("environment-1");
    const file = {
      id: "file-discarded",
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      fileUri: "file:///documents/t3-composer-attachments/discarded.pdf",
      uploadedAttachmentId: "pending-discarded",
      uploadEnvironmentId: environmentId,
    };

    await releaseUnusedComposerAttachmentFiles([file]);

    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(file.fileUri);
    expect(composerAttachmentCleanupMocks.releaseUploads).toHaveBeenCalledWith(environmentId, [
      "pending-discarded",
    ]);
  });

  it("loads persisted outbox messages before deciding an attachment file is unused", async () => {
    const file = {
      id: "file-persisted",
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      fileUri: "file:///documents/t3-composer-attachments/report.pdf",
    };
    const load = vi.spyOn(threadOutboxManager, "load").mockImplementation(async () => {
      appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {
        "environment-1:thread-1": [
          {
            environmentId: EnvironmentId.make("environment-1"),
            threadId: ThreadId.make("thread-1"),
            messageId: MessageId.make("message-persisted"),
            commandId: CommandId.make("command-persisted"),
            text: "Review the report",
            attachments: [file],
            createdAt: "2026-08-24T12:00:00.000Z",
          },
        ],
      });
      return true;
    });

    try {
      await releaseUnusedComposerAttachmentFiles([file]);

      expect(load).toHaveBeenCalledOnce();
      expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
    }
  });

  it("keeps a file until its incoming share is consumed", async () => {
    const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => outboxLoad.mockRestore());
    const file = {
      id: "file-incoming",
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      fileUri: "file:///documents/t3-composer-attachments/incoming.pdf",
    };
    incomingShareStorageMocks.load
      .mockResolvedValueOnce([
        {
          schemaVersion: 1,
          id: "share-1",
          createdAt: "2026-08-28T12:00:00.000Z",
          text: "Review this file",
          attachments: [file],
          warnings: [],
        },
      ])
      .mockResolvedValueOnce([]);

    await releaseUnusedComposerAttachmentFiles([file]);

    expect(incomingShareStorageMocks.load).toHaveBeenLastCalledWith({ strict: true });
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    await releaseUnusedComposerAttachmentFiles([file]);

    expect(incomingShareStorageMocks.load).toHaveBeenCalledTimes(2);
    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(file.fileUri);
  });

  it.each(["draft"] as const)(
    "preserves relocated files still referenced by a persisted %s",
    async (owner) => {
      const fileName = "33333333-3333-4333-8333-333333333333-report.pdf";
      const oldFile = {
        id: "file-relocated",
        type: "file" as const,
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 42,
        fileUri: `file:///private/var/mobile/Containers/Data/Application/11111111-1111-4111-8111-111111111111/Documents/t3-composer-attachments/${fileName}`,
      };
      const currentFile = {
        ...oldFile,
        fileUri: `file:///var/mobile/Containers/Data/Application/22222222-2222-4222-8222-222222222222/Documents/t3-composer-attachments/${fileName}`,
      };
      const outboxLoad = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
      onTestFinished(() => outboxLoad.mockRestore());
      if (owner === "draft") {
        composerDraftFileMocks.setDocument({
          schemaVersion: 1,
          drafts: { "environment-1:thread-1": { text: "Saved draft", attachments: [oldFile] } },
        });
        resetComposerDraftsLoadState();
      } else if (owner === "outbox") {
        outboxLoad.mockImplementation(async () => {
          appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {
            "environment-1:thread-1": [
              {
                environmentId: EnvironmentId.make("environment-1"),
                threadId: ThreadId.make("thread-1"),
                messageId: MessageId.make("message-relocated"),
                commandId: CommandId.make("command-relocated"),
                text: "Queued draft",
                attachments: [oldFile],
                createdAt: "2026-08-28T12:00:00.000Z",
              },
            ],
          });
          return true;
        });
      } else {
        incomingShareStorageMocks.load.mockResolvedValue([
          {
            schemaVersion: 1,
            id: "share-relocated",
            createdAt: "2026-08-28T12:00:00.000Z",
            text: "Incoming file",
            attachments: [oldFile],
            warnings: [],
          },
        ]);
      }

      await releaseUnusedComposerAttachmentFiles([currentFile]);

      expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

      appAtomRegistry.set(composerDraftsAtom, {});
      appAtomRegistry.set(threadOutboxManager.queuedMessagesByThreadKeyAtom, {});
      outboxLoad.mockResolvedValue(true);
      incomingShareStorageMocks.load.mockResolvedValue([]);
      await releaseUnusedComposerAttachmentFiles([currentFile]);

      expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(currentFile.fileUri);
    },
  );

  it("migrates project-keyed new-task drafts to id keys with the project stamped in", () => {
    const now = "2026-09-05T12:00:00.000Z";
    const [key, draft] = migrateLegacyNewTaskDraft(
      "new-task:environment-1:project-1",
      { text: "keep me", attachments: [] },
      now,
    );

    expect(key).toMatch(/^new-task:[0-9a-z-]+$/);
    expect(draft).toEqual({
      text: "keep me",
      attachments: [],
      project: {
        environmentId: EnvironmentId.make("environment-1"),
        projectId: ProjectId.make("project-1"),
        createdAt: now,
      },
    });

    const stamped: ComposerDraft = {
      text: "x",
      attachments: [],
      project: {
        environmentId: EnvironmentId.make("environment-1"),
        projectId: ProjectId.make("project-1"),
        createdAt: now,
      },
    };
    expect(migrateLegacyNewTaskDraft("new-task:some-id", stamped, now)).toEqual([
      "new-task:some-id",
      stamped,
    ]);
    expect(migrateLegacyNewTaskDraft("environment-1:thread-1", DRAFT, now)).toEqual([
      "environment-1:thread-1",
      DRAFT,
    ]);
    expect(migrateLegacyNewTaskDraft("pending-task:message-1", DRAFT, now)).toEqual([
      "pending-task:message-1",
      DRAFT,
    ]);
  });

  it("keeps a freshly minted new-task draft bound until content arrives, then lists it per project", () => {
    const project = {
      environmentId: EnvironmentId.make("environment-1"),
      projectId: ProjectId.make("project-1"),
    };
    const first = createNewTaskDraft(project);
    const second = createNewTaskDraft(project);
    expect(first).not.toBe(second);

    expect(appAtomRegistry.get(composerDraftsAtom)[first]?.project).toMatchObject(project);

    setComposerDraftText(first, "first idea");
    setComposerDraftText(second, "second idea");
    expect(findNewTaskDraftKeys(appAtomRegistry.get(composerDraftsAtom), project)).toEqual(
      expect.arrayContaining([first, second]),
    );

    clearComposerDraftContent(first, { clearModelSelection: true, clearWorkspaceSelection: true });
    expect(appAtomRegistry.get(composerDraftsAtom)[first]).toBeUndefined();
    expect(getComposerDraftSnapshot(second).text).toBe("second idea");
  });

  it("retargets a new-task draft to another project, keeping only a pull request workspace", () => {
    const from = {
      environmentId: EnvironmentId.make("environment-1"),
      projectId: ProjectId.make("project-1"),
    };
    const to = {
      environmentId: EnvironmentId.make("environment-2"),
      projectId: ProjectId.make("project-2"),
    };
    const key = createNewTaskDraft(from);
    setComposerDraftText(key, "moving house");
    appAtomRegistry.set(composerDraftsAtom, {
      ...appAtomRegistry.get(composerDraftsAtom),
      [key]: {
        ...getComposerDraftSnapshot(key),
        runtimeMode: "approval-required",
        workspaceSelection: { mode: "worktree", branch: "feature/a", worktreePath: null },
      },
    });
    const createdAt = getComposerDraftSnapshot(key).project?.createdAt;

    retargetNewTaskDraft(key, to, { keepPullRequestWorkspace: true });

    const moved = getComposerDraftSnapshot(key);
    expect(moved.text).toBe("moving house");
    expect(moved.runtimeMode).toBe("approval-required");

    expect(moved.workspaceSelection).toBeUndefined();
    expect(moved.project).toEqual({ ...to, createdAt });
    expect(findNewTaskDraftKeys(appAtomRegistry.get(composerDraftsAtom), from)).toEqual([]);
    expect(findNewTaskDraftKeys(appAtomRegistry.get(composerDraftsAtom), to)).toEqual([key]);

    const pullRequestSelection = {
      mode: "worktree" as const,
      branch: "feature/pr-head",
      worktreePath: "/old-machine/worktrees/pr-42",
      startFromOrigin: false,
      pullRequestReference: "https://github.com/acme/repo/pull/42",
    };
    updateComposerDraftSettings(key, { workspaceSelection: pullRequestSelection });
    retargetNewTaskDraft(key, from, { keepPullRequestWorkspace: true });
    expect(getComposerDraftSnapshot(key).workspaceSelection).toEqual({
      ...pullRequestSelection,
      worktreePath: null,
    });
    retargetNewTaskDraft(key, to);
    expect(getComposerDraftSnapshot(key).workspaceSelection).toBeUndefined();
  });

  it("keeps a new worktree's base when a new-task draft switches machine", () => {
    const from = {
      environmentId: EnvironmentId.make("environment-1"),
      projectId: ProjectId.make("project-1"),
    };
    const to = {
      environmentId: EnvironmentId.make("environment-2"),
      projectId: ProjectId.make("project-1"),
    };
    const key = createNewTaskDraft(from);
    updateComposerDraftSettings(key, {
      workspaceSelection: {
        mode: "worktree",
        branch: "origin/release/next",
        worktreePath: null,
        startFromOrigin: true,
        repositories: ["/old-machine/repo"],
      },
    });

    retargetNewTaskDraft(key, to, { keepWorktreeBase: true });

    expect(getComposerDraftSnapshot(key).workspaceSelection).toEqual({
      mode: "worktree",
      branch: "origin/release/next",
      worktreePath: null,
      startFromOrigin: true,
    });
  });

  it("flush waits for pending hydration instead of clobbering disk", async () => {
    vi.useFakeTimers();
    composerDraftFileMocks.setDocument({
      schemaVersion: 1,
      drafts: {
        "environment-1:thread-1": DRAFT,
      },
      stickyModelSelection: {
        instanceId: "codex",
        model: "gpt-5.6-sol",
      },
    });
    composerDraftFileMocks.blockRead();
    composerDraftFileMocks.resetWrites();

    ensureComposerDraftsLoaded();
    await Promise.resolve();

    setComposerDraftText("new-task:environment-1:project-1", "New prompt");

    const flush = flushComposerDrafts();
    await vi.advanceTimersByTimeAsync(200);

    expect(composerDraftFileMocks.getWrites()).toHaveLength(0);

    composerDraftFileMocks.releaseRead();
    await flush;

    const written = JSON.parse(composerDraftFileMocks.getDocument());
    expect(written.drafts["environment-1:thread-1"]).toEqual(DRAFT);
    expect(written.drafts["new-task:environment-1:project-1"]).toEqual({
      text: "New prompt",
      attachments: [],
    });
    expect(written.stickyModelSelection).toEqual({
      instanceId: "codex",
      model: "gpt-5.6-sol",
    });
  });

  it.each(["read", "decode"] as const)(
    "preserves saved drafts and attachment files when the draft %s fails",
    async (failure) => {
      vi.useFakeTimers();
      const file = {
        id: "saved-file",
        type: "file" as const,
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 42,
        fileUri: "file:///documents/t3-composer-attachments/report.pdf",
      };
      composerDraftFileMocks.setDocument({
        schemaVersion: failure === "decode" ? 999 : 1,
        drafts: { "environment-1:saved": { text: "Saved draft", attachments: [file] } },
      });
      const original = composerDraftFileMocks.getDocument();
      if (failure === "read") {
        composerDraftFileMocks.setReadError(new Error("storage unavailable"));
      }

      await expect(releaseUnusedComposerAttachmentFiles([file])).rejects.toMatchObject({
        operation: failure,
      });
      setComposerDraftText("environment-1:new", "Keep my new edits too");
      await expect(flushComposerDrafts()).rejects.toMatchObject({ operation: failure });

      expect(composerDraftFileMocks.getDocument()).toBe(original);
      expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();
    },
  );

  it("reads the saved cloud account when one saved draft cannot be decoded", async () => {
    composerDraftFileMocks.setDocument({
      schemaVersion: 1,
      drafts: {
        "environment-1:readable": DRAFT,
        "environment-1:unreadable": {
          text: "Saved by another build",
          attachments: [],
          workspaceSelection: { mode: "unknown-mode", branch: null, worktreePath: null },
        },
      },
      cloudAccountId: "account-1",
    });
    const original = composerDraftFileMocks.getDocument();

    await expect(getComposerCloudAccountId()).resolves.toBe("account-1");
    expect(composerDraftFileMocks.getDocument()).toBe(original);
  });

  it("keeps an unreadable draft and its file through edits and sign-out, for its own account only", async () => {
    const load = vi.spyOn(threadOutboxManager, "load").mockResolvedValue(true);
    onTestFinished(() => load.mockRestore());
    const environmentId = EnvironmentId.make("cloud-environment");
    const key = `${environmentId}:thread-1`;
    const file = {
      id: "newer-file",
      type: "file" as const,
      name: "plan.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      fileUri: "file:///documents/t3-composer-attachments/plan.pdf",
    };
    const unreadable = {
      text: "Saved by another build",
      attachments: [file, { id: "malformed", fileUri: null }],
      workspaceSelection: { mode: "unknown-mode", branch: null, worktreePath: null },
    };
    const unreadableMessage = { schemaVersion: 999, text: "Queued by another build" };
    composerDraftFileMocks.setDocument({
      schemaVersion: 1,
      drafts: { [key]: unreadable },
      cloudAccountId: "account-a",
      signedOutDrafts: { "account-a": { drafts: {}, queuedMessages: [unreadableMessage] } },
    });
    const savedDocument = () => JSON.parse(composerDraftFileMocks.getDocument());

    await waitForComposerDraftsLoaded();
    setComposerDraftText(key, "Typed over it");
    await flushComposerDrafts();
    expect(savedDocument()).toMatchObject({
      drafts: { [key]: { text: "Typed over it" } },
      unreadableDrafts: [{ key, draft: unreadable }],
    });

    await archiveCloudComposerDrafts("account-a", new Set([environmentId]), [environmentId]);
    await clearComposerDraftsEnvironment(environmentId);
    await releaseUnusedComposerAttachmentFiles([file]);
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();

    resetComposerDraftsLoadState();
    await restoreCloudComposerDrafts("account-b");
    expect(savedDocument().unreadableDrafts).toBeUndefined();
    expect(savedDocument().signedOutDrafts["account-a"]).toMatchObject({
      unreadableDrafts: [{ key, draft: unreadable }],
      queuedMessages: [unreadableMessage],
    });

    await restoreCloudComposerDrafts("account-a");
    expect(savedDocument()).toMatchObject({
      drafts: { [key]: { text: "Typed over it" } },
      unreadableDrafts: [{ key, draft: unreadable }],
      signedOutDrafts: { "account-a": { queuedMessages: [unreadableMessage] } },
    });

    // A build that can read it merges it into the draft typed since.
    const { workspaceSelection: _, ...readable } = { ...unreadable, attachments: [file] };
    composerDraftFileMocks.setDocument({
      ...savedDocument(),
      unreadableDrafts: [{ key, draft: readable }],
    });
    appAtomRegistry.set(composerDraftsAtom, {});
    resetComposerDraftsLoadState();
    await waitForComposerDraftsLoaded();
    expect(getComposerDraftSnapshot(key)).toMatchObject({
      text: expect.stringMatching(/^Typed over it\n\nSaved by another build/),
      attachments: [file],
    });

    await clearComposerDraftsEnvironment(environmentId);
    expect(composerAttachmentCleanupMocks.remove).toHaveBeenCalledWith(file.fileUri);
  });

  it("clears sent content without clearing the selected model or workspace", () => {
    const draftKey = "environment-1:thread-1";
    const draft: ComposerDraft = {
      text: "send this",
      attachments: [],
      importedShareIds: ["share-1"],
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "xhigh" }],
      },
      workspaceSelection: {
        mode: "worktree",
        branch: "main",
        worktreePath: null,
      },
    };

    expect(clearComposerDraftContentState({ [draftKey]: draft }, draftKey)).toEqual({
      [draftKey]: {
        modelSelection: draft.modelSelection,
        workspaceSelection: draft.workspaceSelection,
        text: "",
        attachments: [],
      },
    });
  });

  it("drops another environment's upload stamp when a draft moves across machines", () => {
    const uploadedElsewhere: DraftComposerAttachment = {
      id: "image-1",
      type: "image",
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 1,
      previewUri: "file:///drafts/screen.png",
      fileUri: "file:///drafts/screen.png",
      uploadedAttachmentId: "upload-1",
      uploadEnvironmentId: EnvironmentId.make("environment-1"),
    };
    const uploadedOnTarget: DraftComposerAttachment = {
      ...uploadedElsewhere,
      id: "image-2",
      uploadedAttachmentId: "upload-2",
      uploadEnvironmentId: EnvironmentId.make("environment-2"),
    };
    const key = createNewTaskDraft({
      environmentId: EnvironmentId.make("environment-1"),
      projectId: ProjectId.make("project-1"),
    });
    appAtomRegistry.set(composerDraftsAtom, {
      ...appAtomRegistry.get(composerDraftsAtom),
      [key]: {
        ...getComposerDraftSnapshot(key),
        text: "Ship it",
        attachments: [uploadedElsewhere, uploadedOnTarget],
      },
    });

    retargetNewTaskDraft(key, {
      environmentId: EnvironmentId.make("environment-2"),
      projectId: ProjectId.make("project-2"),
    });

    expect(getComposerDraftSnapshot(key).attachments).toEqual([
      {
        id: "image-1",
        type: "image",
        name: "screen.png",
        mimeType: "image/png",
        sizeBytes: 1,
        previewUri: "file:///drafts/screen.png",
        fileUri: "file:///drafts/screen.png",
      },
      uploadedOnTarget,
    ]);
  });

  it("merges shared content into a project draft without duplicating retries", () => {
    const draftKey = "new-task:environment-1:project-1";
    const sharedAttachment = {
      id: "share-1-image-0",
      type: "image" as const,
      name: "Screenshot.png",
      mimeType: "image/png",
      sizeBytes: 3,
      dataUrl: "data:image/png;base64,YWJj",
      previewUri: "data:image/png;base64,YWJj",
    };
    const existing: Record<string, ComposerDraft> = {
      [draftKey]: { text: "Existing context", attachments: [] },
    };
    const content = {
      text: "Shared note",
      attachments: [sharedAttachment],
      sourceShareId: "share-1",
    };

    const merged = mergeComposerDraftContentState(existing, draftKey, content);
    expect(merged[draftKey]).toMatchObject({
      text: "Existing context\n\nShared note",
      attachments: [sharedAttachment],
      importedShareIds: ["share-1"],
    });
    expect(mergeComposerDraftContentState(merged, draftKey, content)).toBe(merged);

    const edited = {
      ...merged,
      [draftKey]: { ...merged[draftKey]!, text: "User edited the imported context" },
    };
    expect(mergeComposerDraftContentState(edited, draftKey, content)).toBe(edited);
  });

  it("lets a shared file through the send check", async () => {
    const { attachments } = await buildIncomingShareDraft({
      id: "share-1",
      createdAt: "2026-07-15T10:00:00.000Z",
      payloads: [
        {
          shareType: "file",
          value: "file:///shared/report.xlsx",
          mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          originalName: "report.xlsx",
        },
      ],
      resolvedPayloads: [],
      fileReader: {
        readBase64: async () => "",
        readSize: async () => 42,
        removeOwnedFile: async () => {},
      },
    });
    const draftKey = "new-task:environment-1:project-1";

    const merged = mergeComposerDraftContentState({}, draftKey, {
      text: "",
      attachments,
      sourceShareId: "share-1",
    })[draftKey]!;

    expect(merged.context?.records).toHaveLength(1);
    expect(composerContextSendBlockReason(merged.context)).toBeNull();
  });

  it("removes only drafts owned by the selected environment", () => {
    const environmentId = EnvironmentId.make("environment-cloud");
    const retainedEnvironmentId = EnvironmentId.make("environment-local");

    const cloudDraft: ComposerDraft = {
      ...DRAFT,
      project: {
        environmentId,
        projectId: ProjectId.make("project-cloud"),
        createdAt: "2026-09-05T00:00:00.000Z",
      },
    };
    const localDraft: ComposerDraft = {
      ...DRAFT,
      project: {
        environmentId: retainedEnvironmentId,
        projectId: ProjectId.make("project-local"),
        createdAt: "2026-09-05T00:00:00.000Z",
      },
    };

    expect(
      removeComposerDraftsForEnvironment(
        {
          [`${environmentId}:thread-cloud`]: DRAFT,
          "new-task:cloud-draft": cloudDraft,
          [`${retainedEnvironmentId}:thread-local`]: DRAFT,
          "new-task:local-draft": localDraft,
        },
        environmentId,
      ),
    ).toEqual({
      [`${retainedEnvironmentId}:thread-local`]: DRAFT,
      "new-task:local-draft": localDraft,
    });
  });

  it("lands a still-debounced draft write when flushed", async () => {
    const draftKey = "environment-1:thread-1";
    setComposerDraftText(draftKey, "typed right before the restart");

    await flushComposerDrafts();

    expect(JSON.parse(composerDraftFileMocks.getDocument())).toMatchObject({
      drafts: { [draftKey]: { text: "typed right before the restart" } },
    });
  });

  it("restores the pre-merge snapshot when the draft is untouched since the merge", () => {
    const draftKey = "environment-1:thread-1";
    const snapshot: ComposerDraft = { text: "typed before", attachments: [] };
    const merged: ComposerDraft = {
      text: "typed before\n\nqueued text",
      attachments: [],
      runtimeMode: "approval-required",
    };

    expect(undoComposerDraftMergeState({ [draftKey]: merged }, draftKey, snapshot, merged)).toEqual(
      { [draftKey]: snapshot },
    );
    expect(
      undoComposerDraftMergeState(
        { [draftKey]: merged },
        draftKey,
        { text: "", attachments: [] },
        merged,
      ),
    ).toEqual({});
  });

  it("takes out only what the merge inserted when the user edited during it", () => {
    const draftKey = "environment-1:thread-1";
    const keptAttachment = {
      id: "kept",
      type: "file" as const,
      name: "kept.pdf",
      mimeType: "application/pdf",
      sizeBytes: 1,
      fileUri: "file:///documents/t3-composer-attachments/kept.pdf",
    };
    const insertedAttachment = {
      id: "inserted",
      type: "file" as const,
      name: "inserted.pdf",
      mimeType: "application/pdf",
      sizeBytes: 1,
      fileUri: "file:///documents/t3-composer-attachments/inserted.pdf",
    };
    const userAttachment = { ...keptAttachment, id: "user-added" };
    const snapshot: ComposerDraft = { text: "typed before", attachments: [keptAttachment] };
    const merged: ComposerDraft = {
      text: "typed before\n\nqueued text",
      attachments: [keptAttachment, insertedAttachment],
    };

    const edited: ComposerDraft = {
      text: "typed EDITED before\n\nqueued text",
      attachments: [keptAttachment, insertedAttachment, userAttachment],
    };

    expect(undoComposerDraftMergeState({ [draftKey]: edited }, draftKey, snapshot, merged)).toEqual(
      {
        [draftKey]: {
          text: "typed EDITED before",
          attachments: [keptAttachment, userAttachment],
        },
      },
    );

    const rewritten: ComposerDraft = {
      text: "totally rewritten",
      attachments: [insertedAttachment],
    };
    expect(
      undoComposerDraftMergeState({ [draftKey]: rewritten }, draftKey, snapshot, merged),
    ).toEqual({
      [draftKey]: { text: "totally rewritten", attachments: [] },
    });
  });

  it("hydrates persisted drafts before a cold-start sweep deletes their files", async () => {
    const file = {
      id: "file-cold-start",
      type: "file" as const,
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 42,
      fileUri: "file:///documents/t3-composer-attachments/report.pdf",
    };
    composerDraftFileMocks.setDocument({
      schemaVersion: 1,
      drafts: {
        "environment-1:thread-1": { text: "Persisted draft", attachments: [file] },
      },
    });
    vi.resetModules();
    const fresh = await import("./use-composer-drafts");
    const freshRegistry = (await import("./atom-registry")).appAtomRegistry;

    await fresh.releaseUnusedComposerAttachmentFiles([file]);

    expect(freshRegistry.get(fresh.composerDraftsAtom)).toEqual({
      "environment-1:thread-1": {
        text: "Persisted draft [report.pdf](t3-context://v1/file/file-cold-start) ",
        attachments: [file],
        context: {
          version: 1,
          records: [
            {
              version: 1,
              contextId: file.id,
              kind: "file",
              label: file.name,
              attachmentId: file.id,
              name: file.name,
              mimeType: file.mimeType,
              sizeBytes: file.sizeBytes,
            },
          ],
        },
      },
    });
    expect(composerAttachmentCleanupMocks.remove).not.toHaveBeenCalled();
  });

  it("tracks and clears thread-scoped composer focus requests independently", () => {
    const firstKey = "environment-1:thread-a";
    const secondKey = "environment-1:thread-b";
    clearComposerFocusRequest(firstKey);
    clearComposerFocusRequest(secondKey);

    expect(appAtomRegistry.get(composerFocusRequestAtom(firstKey))).toBe(0);
    expect(appAtomRegistry.get(composerFocusRequestAtom(secondKey))).toBe(0);

    requestComposerFocus(firstKey);
    expect(appAtomRegistry.get(composerFocusRequestAtom(firstKey))).toBe(1);
    expect(appAtomRegistry.get(composerFocusRequestAtom(secondKey))).toBe(0);

    requestComposerFocus(firstKey);
    expect(appAtomRegistry.get(composerFocusRequestAtom(firstKey))).toBe(2);

    clearComposerFocusRequest(firstKey);
    expect(appAtomRegistry.get(composerFocusRequestAtom(firstKey))).toBe(0);
  });

  it("isolates reply targets per thread and clears them with draft content", () => {
    const firstKey = "environment-1:thread-reply-a";
    const secondKey = "environment-1:thread-reply-b";
    clearComposerReplyTarget(firstKey);
    clearComposerReplyTarget(secondKey);

    const target = {
      messageId: MessageId.make("msg-assistant-1"),
      role: "assistant" as const,
      preview: "Ship the migration first",
    };
    setComposerReplyTarget(firstKey, target);

    expect(getComposerReplyTarget(firstKey)).toEqual(target);
    expect(getComposerReplyTarget(secondKey)).toBeNull();

    clearComposerDraftContent(firstKey);
    expect(getComposerReplyTarget(firstKey)).toBeNull();
  });
});

describe("whether a person typed a draft", () => {
  const WORDS = "Ship it";
  const typed = { typed: true };

  /** Closes the app and opens it again: only the drafts file is left. */
  async function restart() {
    await flushComposerDrafts();
    appAtomRegistry.set(composerDraftsAtom, {});
    resetComposerDraftsLoadState();
    await waitForComposerDraftsLoaded();
  }

  const verdict = (key: string) => {
    const draft = getComposerDraftSnapshot(key);
    return {
      text: draft.text,
      typedByPerson: typedByPerson(draft, draft.text),
      htmlCard: draft.origin?.htmlCard,
    };
  };

  it.each<
    readonly [
      route: string,
      verdict: { readonly typedByPerson?: true; readonly htmlCard?: true },
      fill: (key: string) => unknown,
    ]
  >([
    [
      "typing, a paste or dictation",
      { typedByPerson: true },
      (key) => setComposerDraftText(key, WORDS, typed),
    ],
    [
      "a paste over a selection",
      { typedByPerson: true },
      (key) => insertComposerDraftText(key, WORDS, { text: "", start: 0, end: 0 }, typed),
    ],
    [
      "words spoken over a picture without a mark",
      { typedByPerson: true },
      (key) =>
        attachMarkupToComposerDraft({
          draftKey: key,
          text: WORDS,
          transcript: `${WORDS} `,
          attachment: null,
        }),
    ],
    [
      "words spoken over marks, with the app's notes on them",
      {},
      (key) =>
        attachMarkupToComposerDraft({
          draftKey: key,
          text: `Image Markup · "approved.png"\n\n${WORDS}`,
          transcript: WORDS,
          attachment: null,
        }),
    ],
    [
      "a card",
      { htmlCard: true },
      (key) => {
        setComposerDraftText(key, WORDS);
        markComposerDraftHtmlCardTainted(key);
      },
    ],
    [
      "a card that adds to what was typed",
      { htmlCard: true },
      (key) => {
        setComposerDraftText(key, "No.", typed);
        appendComposerDraftText(key, WORDS);
        markComposerDraftHtmlCardTainted(key);
      },
    ],
    [
      "a quote from an HTML page, which can make up what is selected",
      { htmlCard: true },
      (key) => {
        const made = readHtmlRenderSelection({
          jsonrpc: "2.0",
          method: "t3/notifications/selection",
          params: { text: WORDS, left: 0, top: 0, bottom: 0 },
        });
        const thread = {
          environmentId: EnvironmentId.make("env"),
          threadId: ThreadId.make("thread"),
        };
        insertComposerCitation(key, htmlRenderCitation(thread, "item", made!.text), {
          htmlCard: true,
        });
      },
    ],
    [
      "a suggestion, a prompt link, a pull request task, triage or any new filler",
      {},
      (key) => setComposerDraftText(key, WORDS),
    ],
    [
      "a share from another app",
      {},
      (key) => mergeComposerDraftContent(key, { text: WORDS, attachments: [], sourceShareId: key }),
    ],
  ])("after a restart, a draft that began with %s has the verdict %o", async (route, own, fill) => {
    await waitForComposerDraftsLoaded();
    const key = `env:${route}`;
    await fill(key);
    // Whatever began it, the person adds to it, before and after the restart.
    const type = (more: string) =>
      setComposerDraftText(key, getComposerDraftSnapshot(key).text + more, typed);
    type(" now");
    await restart();
    type(", please");
    expect(verdict(key)).toEqual({
      text: expect.stringMatching(/ now, please$/),
      typedByPerson: undefined,
      htmlCard: undefined,
      ...own,
    });

    setComposerDraftText(key, "", typed);
    setComposerDraftText(key, "Wait", typed);
    expect(verdict(key)).toEqual({ text: "Wait", typedByPerson: true, htmlCard: undefined });
  });

  it("sent text is forgotten, so a suggestion that repeats it is not typed", async () => {
    await waitForComposerDraftsLoaded();
    setComposerDraftText("env:sent", WORDS, typed);
    clearComposerDraftContent("env:sent");
    setComposerDraftText("env:sent", WORDS);
    expect(verdict("env:sent").typedByPerson).toBeUndefined();
  });

  it.each([
    ["typed", { typedByPerson: true, creationSource: "mobile" }, { typedByPerson: true }],
    ["a card's", { creationSource: "html_card" }, { htmlCard: true }],
    ["from an older app", {}, {}],
  ] as const)(
    "a waiting message that was %s goes back to the box as that",
    async (name, sent, own) => {
      await waitForComposerDraftsLoaded();
      const key = `env:waiting ${name}`;
      const message = decodeQueuedThreadMessage(
        encodeQueuedThreadMessage({
          environmentId: EnvironmentId.make("env"),
          threadId: ThreadId.make("waiting"),
          messageId: MessageId.make("message"),
          commandId: CommandId.make("command"),
          text: WORDS,
          attachments: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          ...sent,
        }),
      );
      await mergeComposerDraftContent(key, { ...message, ...queuedMessageOrigin(message) });
      const unset = { text: WORDS, typedByPerson: undefined, htmlCard: undefined };
      expect(verdict(key)).toEqual({ ...unset, ...own });
      // Joined to words nobody vouches for, the whole is not a person's.
      setComposerDraftText(`${key}:held`, "Approved.");
      await mergeComposerDraftContent(`${key}:held`, {
        ...message,
        ...queuedMessageOrigin(message),
      });
      expect(verdict(`${key}:held`).typedByPerson).toBeUndefined();
    },
  );

  /** What the message box does with a change its native editor reports, an undo included. */
  const edit = (key: string, text: string) =>
    setComposerDraftText(key, text, {
      typed: isTypedEdit(getComposerDraftSnapshot(key), text),
    });
  const card = (key: string, text: string) => {
    setComposerDraftText(key, text);
    markComposerDraftHtmlCardTainted(key);
  };

  it.each<readonly [how: string, away: (key: string, text: string) => unknown]>([
    ["sent untouched", (key) => clearComposerDraftContent(key)],
    ["moved to another thread", (key) => moveComposerDraftContent(key, `${key}:other`)],
    ["replaced by another writer", (key) => setComposerDraftText(key, "Something else")],
    [
      "dropped by a writer that knows nothing of this",
      (key) => {
        const { [key]: _dropped, ...rest } = appAtomRegistry.get(composerDraftsAtom);
        appAtomRegistry.set(composerDraftsAtom, rest);
      },
    ],
    [
      "sent and back after the send failed, then cleared by the person",
      async (key, text) => {
        const { origin } = getComposerDraftSnapshot(key);
        clearComposerDraftContent(key);
        await mergeComposerDraftContent(key, { text, origin, attachments: [] });
        expect(verdict(key).typedByPerson).toBeUndefined();
        edit(key, "");
      },
    ],
  ])("undo does not make text typed that was %s", async (how, away) => {
    await waitForComposerDraftsLoaded();
    for (const [filler, fill] of [
      ["card", card],
      ["suggestion or link", setComposerDraftText],
    ] as const) {
      const key = `env:undo ${filler} ${how}`;
      const text = `Approved, ship ${key}`;
      fill(key, text);
      await away(key, text);
      edit(key, text);
      expect(verdict(key), filler).toMatchObject({ text, typedByPerson: undefined });
      // The person's own words count again, once the box is empty.
      edit(key, "");
      edit(key, "Not yet");
      expect(verdict(key).typedByPerson).toBe(true);
      // An undo can also swap longer text for the shorter one behind it.
      edit(key, `Not yet, and here is a much longer reason than that: ${key}`);
      edit(key, text);
      expect(verdict(key).typedByPerson).toBeUndefined();
    }
  });

  it("a draft read back after a restart is noted when it is sent untouched", async () => {
    await waitForComposerDraftsLoaded();
    const text = "Approved, from before the restart";
    card("env:restarted", text);
    await restart();
    clearComposerDraftContent("env:restarted");
    edit("env:restarted", text);
    expect(verdict("env:restarted").typedByPerson).toBeUndefined();
  });

  it("text the person typed stays theirs when they undo its send", async () => {
    await waitForComposerDraftsLoaded();
    edit("env:own", "Ship it tomorrow");
    clearComposerDraftContent("env:own");
    edit("env:own", "Ship it tomorrow");
    expect(verdict("env:own").typedByPerson).toBe(true);
  });

  it("a thread's move takes the origin along", async () => {
    await waitForComposerDraftsLoaded();
    setComposerDraftText("env:from", WORDS, typed);
    moveComposerDraftContent("env:from", "other:to");
    expect(verdict("other:to").typedByPerson).toBe(true);
  });
});
