// oxlint-disable-next-line effecttsgo/node-builtin-import -- parent directory watches need native filename filtering so atomic renames and null filenames are caught without stat churn
import * as NodeFS from "node:fs";

import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DecisionInboxSettlement,
  DecisionInboxUnavailableError,
  type DecisionInboxAnswerRequest,
  type DecisionInboxAnswerResponse,
  type DecisionInboxCounts,
  type DecisionInboxDeferRequest,
  type DecisionInboxDeferResponse,
  type DecisionInboxGuardClass,
  type DecisionInboxItem,
  type DecisionInboxListResponse,
  type DecisionInboxSubscriptionUpdate,
  type DecisionInboxSettlement as DecisionInboxSettlementValue,
  type DecisionInboxSleepRequest,
  type DecisionInboxSleepResponse,
  type DecisionInboxUndoRequest,
  type DecisionInboxUndoResponse,
} from "@t3tools/contracts/decisionInbox";
import { EnvironmentHttpForbiddenError } from "@t3tools/contracts/environmentConnectHttp";
import {
  EnvironmentHttpApi,
  type EnvironmentSessionPrincipalShape,
} from "@t3tools/contracts/environmentHttp";
import { isProviderNativeSubagentThread } from "@t3tools/contracts/orchestrationV2";
import { decisionFromToolItem } from "@t3tools/shared/toolOutput";
import {
  decisionInboxBucket,
  formatDecisionAnswerText,
  hashDecisionChoices,
  hashDecisionContent,
  hashDecisionSpecifics,
} from "@t3tools/shared/decisionInbox";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

export { DecisionInboxUnavailableError } from "@t3tools/contracts/decisionInbox";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  failEnvironmentNotFound,
  requireEnvironmentScope,
} from "./auth/http.ts";
import {
  applyDecisionInboxLog,
  chatAnswerRefusals,
  DecisionInboxAnswerInvalidError,
  DecisionInboxDeferInvalidError,
  DecisionInboxGuardError,
  DecisionInboxItemClosedError,
  DecisionInboxItemNotFoundError,
  DecisionInboxLogEntry,
  DecisionInboxNotConfiguredError,
  DecisionInboxSideChatError,
  DecisionInboxStaleError,
  DecisionInboxUndoTooLateError,
  DecisionInboxUndoUnsupportedError,
  decisionItemKey,
  findAnsweredDecisionEntry,
  findPendingDecisionEntry,
  normalizeDecisionInbox,
  readIsoTime,
  type DecisionInboxPendingLogEntry,
  type DecisionInboxSnapshot,
} from "./decisionInboxSource.ts";
import {
  createRemoteDecisionInboxClient,
  mapRemoteReversible,
  recoverRemoteAnswer,
  resolveRemoteDecisionInboxConfig,
  type RemoteDecisionInboxClient,
  type RemoteCardRecord,
  type SaidInChat,
  type RemoteDecisionInboxOptions,
  type RemoteDecisionSideChatMutationResult,
} from "./decisionInboxRemote.ts";
import {
  boundTo,
  currentSideChatTerms,
  isNonUndoableDecision,
  isSideChatCloseRequest,
  isSideChatQuestion,
  matchesSideChatChoice,
  nonUndoableAnswerGuidance,
  SIDE_CHAT_ANSWER_LIMIT,
  sideChatChoiceLabel,
  namesSideChatEdit,
  matchesSideChatEdit,
  matchesSideChatTakeBackEdit,
  mixedSideChatEdit,
  newestOpenEdit,
  sideChatEditReceipt,
  sameEditFacts,
  type SideChatEdit,
  type SideChatEditPatch,
  readSideChatMessages,
  type SideChatAnswer,
  type SideChatScope,
} from "./decisionSideChat.ts";
import * as ThreadManagementService from "./orchestration-v2/ThreadManagementService.ts";
import { isPersonSession } from "./orchestration-v2/messageSender.ts";
import * as ProcessRunner from "./processRunner.ts";

export {
  DecisionInboxAnswerInvalidError,
  DecisionInboxDeferInvalidError,
  DecisionInboxGuardError,
  DecisionInboxItemClosedError,
  DecisionInboxItemNotFoundError,
  DecisionInboxNotConfiguredError,
  DecisionInboxSideChatError,
  DecisionInboxStaleError,
  DecisionInboxUndoTooLateError,
  DecisionInboxUndoUnsupportedError,
} from "./decisionInboxSource.ts";

const COMMAND_ENV = "T3CODE_DECISION_INBOX_COMMAND";
const FILE_ENV = "T3CODE_DECISION_INBOX_FILE";
const ANSWERS_FILE_ENV = "T3CODE_DECISION_INBOX_ANSWERS_FILE";
const ANSWER_COMMAND_ENV = "T3CODE_DECISION_INBOX_ANSWER_COMMAND";
const HOME_THREAD_ID_ENV = "T3CODE_HOME_THREAD_ID";
const COMMAND_TIMEOUT = "15 seconds";
const ITEMS_MAX_BYTES = 4 * 1024 * 1024;
const ANSWERS_MAX_BYTES = 32 * 1024 * 1024;
const WATCH_DEBOUNCE_MS = 150;

const EMPTY_DECISION_INBOX = withSnapshotDigest({
  items: [],
  counts: { now: 0, today: 0, later: 0, total: 0 },
  observedAt: null,
  source: null,
});

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeLogEntry = Schema.decodeUnknownOption(Schema.fromJsonString(DecisionInboxLogEntry));
const encodeLogEntry = Schema.encodeEffect(Schema.fromJsonString(DecisionInboxLogEntry));
const decodeCommandReceipt = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ok: Schema.Boolean,
      recordedAt: Schema.optionalKey(Schema.String),
      receiptId: Schema.optionalKey(Schema.String),
      settlement: Schema.optionalKey(DecisionInboxSettlement),
      stale: Schema.optionalKey(Schema.Boolean),
      error: Schema.optionalKey(Schema.String),
    }),
  ),
);

type DecisionInboxMutationError =
  | DecisionInboxUnavailableError
  | DecisionInboxNotConfiguredError
  | DecisionInboxItemNotFoundError
  | DecisionInboxItemClosedError;

class DecisionLookupError extends Schema.TaggedError<DecisionLookupError>()("DecisionLookupError", {
  reason: Schema.Literals(["unconfigured", "unknown", "ambiguous", "closed"]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "unconfigured":
        return "No Decision Inbox is configured in this environment.";
      case "unknown":
        return "No decision with that ID was found in the Inbox.";
      case "ambiguous":
        return 'That decision ID is ambiguous, so use the exact ["project","itemId"] key.';
      case "closed":
        return "That decision is no longer waiting for an answer.";
    }
  }
}

class DecisionChatError extends Schema.TaggedError<DecisionChatError>()("DecisionChatError", {
  reason: Schema.Literals([
    "guarded",
    "thread",
    "answer_disabled",
    "ineligible_answer",
    "not_undoable",
    "permanent",
    "unclear_answer",
  ]),
  choiceLabel: Schema.optional(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    if (this.reason === "not_undoable") return chatAnswerRefusals.not_undoable(this.choiceLabel);
    if (this.reason !== "thread" && this.reason !== "guarded")
      return chatAnswerRefusals[this.reason];
    return this.reason === "guarded"
      ? "Guarded decisions must be answered in the Inbox."
      : "Answer from a writable chat that shows this decision.";
  }
}

export class DecisionInbox extends Context.Service<
  DecisionInbox,
  {
    readonly isConfigured: () => boolean;
    readonly resolveWaiting: (
      id: string,
      scope?: SideChatScope,
    ) => Effect.Effect<
      Pick<DecisionInboxItem, "project" | "itemId"> & {
        readonly status?: "answered" | "closed";
        readonly inChat?: boolean;
      },
      DecisionLookupError | DecisionInboxUnavailableError
    >;
    readonly list: () => Effect.Effect<DecisionInboxListResponse, DecisionInboxUnavailableError>;
    readonly subscribe: {
      (): Stream.Stream<DecisionInboxListResponse, DecisionInboxUnavailableError>;
      (
        input: { readonly knownDigest: string } | void,
      ): Stream.Stream<DecisionInboxSubscriptionUpdate, DecisionInboxUnavailableError>;
    };
    readonly answer: (
      request: DecisionInboxAnswerRequest,
      principal?: EnvironmentSessionPrincipalShape,
    ) => Effect.Effect<
      DecisionInboxAnswerResponse,
      | DecisionInboxMutationError
      | DecisionInboxAnswerInvalidError
      | DecisionChatError
      | DecisionInboxGuardError
      | DecisionInboxStaleError
    >;
    readonly defer: (
      request: DecisionInboxDeferRequest,
    ) => Effect.Effect<
      DecisionInboxDeferResponse,
      DecisionInboxMutationError | DecisionInboxDeferInvalidError
    >;
    readonly undo: (
      request: DecisionInboxUndoRequest,
    ) => Effect.Effect<
      DecisionInboxUndoResponse,
      | DecisionInboxMutationError
      | DecisionInboxUndoTooLateError
      | DecisionInboxUndoUnsupportedError
      | DecisionInboxAnswerInvalidError
    >;
    readonly sleep: (
      request: DecisionInboxSleepRequest,
    ) => Effect.Effect<
      DecisionInboxSleepResponse,
      DecisionInboxMutationError | DecisionInboxDeferInvalidError
    >;
    readonly isRemoteSideChatConfigured: () => boolean;
    readonly sideChatGetDecision: (
      input: SideChatScope & { readonly decisionId?: string },
    ) => Effect.Effect<
      {
        readonly decision: DecisionInboxItem;
        readonly contentDigest: string;
        readonly messageId?: string;
        readonly words?: string;
        readonly answerGuidance?: string;
      },
      DecisionInboxSideChatError
    >;
    readonly sideChatAnswer: (
      input: SideChatAnswer,
    ) => Effect.Effect<{ readonly message: string }, DecisionInboxSideChatError>;
    readonly sideChatEdit: (
      input: SideChatEdit & { readonly patch: SideChatEditPatch },
    ) => Effect.Effect<{ readonly message: string }, DecisionInboxSideChatError>;
    readonly sideChatTakeBackEdit: (
      input: SideChatEdit,
    ) => Effect.Effect<{ readonly message: string }, DecisionInboxSideChatError>;
    readonly sideChatClose: (
      input: SideChatScope & { readonly messageId: string; readonly contentDigest: string },
    ) => Effect.Effect<{ readonly message: string }, DecisionInboxSideChatError>;
    readonly sideChatUndo: (
      input: SideChatScope & { readonly messageId: string },
    ) => Effect.Effect<{ readonly message: string }, DecisionInboxSideChatError>;
    readonly sideChatAnnotateDecision: (input: {
      readonly threadId: string;
      readonly body: string;
      readonly wake?: boolean;
      readonly idempotencyKey?: string;
      readonly decisionId?: string;
    }) => Effect.Effect<RemoteDecisionSideChatMutationResult, DecisionInboxSideChatError>;
    readonly sideChatWakeDecision: (
      input: SideChatScope & {
        readonly summary?: string;
        readonly idempotencyKey?: string;
        readonly decisionId?: string;
      },
    ) => Effect.Effect<RemoteDecisionSideChatMutationResult, DecisionInboxSideChatError>;
  }
>()("t3/decisionInbox") {}

type Operation = DecisionInboxUnavailableError["operation"];

interface AnswerMutation {
  readonly item: DecisionInboxItem;
  readonly seed?: string;
  readonly prepareGuardedReceipt: (receiptId: string) => Effect.Effect<string | undefined>;
  readonly payload: DecisionInboxAnswerRequest;
}

type CommandInput =
  | { readonly action: "list" }
  | { readonly action: "answer"; readonly payload: DecisionInboxAnswerRequest }
  | { readonly action: "defer"; readonly payload: DecisionInboxDeferRequest }
  | {
      readonly action: "answer";
      readonly recordedAt: string;
      readonly receiptId: string;
      readonly seed?: string;
      readonly homeThreadId?: string;
      readonly choicesHash?: string;
      readonly contentDigest?: string;
      readonly submissionKey?: string;
      readonly t3MessageId?: string;
      readonly item: {
        readonly itemId: string;
        readonly project: string;
        readonly title: string;
        readonly desk?: string;
      };
      readonly payload: DecisionInboxAnswerRequest;
    };

interface Receipt {
  readonly recordedAt: string;
  readonly receiptId?: string;
  readonly settlement?: DecisionInboxSettlementValue;
}

interface LoadedDecisionInboxSnapshot extends DecisionInboxSnapshot {
  readonly entries?: ReadonlyArray<DecisionInboxLogEntry>;
}

interface Backend {
  readonly name: string;
  readonly load: (
    operation: Operation,
  ) => Effect.Effect<LoadedDecisionInboxSnapshot, DecisionInboxUnavailableError>;
  readonly recordAnswer: (
    mutation: AnswerMutation,
  ) => Effect.Effect<Receipt, DecisionInboxUnavailableError | DecisionInboxStaleError>;
  readonly recordDefer: (
    payload: DecisionInboxDeferRequest,
  ) => Effect.Effect<Receipt, DecisionInboxUnavailableError>;
}

function countItems(items: ReadonlyArray<DecisionInboxItem>): DecisionInboxCounts {
  const counts = { now: 0, today: 0, later: 0, total: 0 };
  for (const item of items) {
    const bucket = decisionInboxBucket(item);
    if (bucket === null) continue;
    counts[bucket] += 1;
    counts.total += 1;
  }
  return counts;
}

function answerProblem(
  item: DecisionInboxItem,
  request: DecisionInboxAnswerRequest,
): DecisionInboxAnswerInvalidError["problem"] | null {
  for (const [key, value] of Object.entries(request.values)) {
    const choice = item.choices.find((candidate) => candidate.key === key);
    if (!choice?.options.some((option) => option.id === value)) return "choice";
  }
  const selectedRows = Object.entries(request.rows ?? {});
  for (const [key, values] of selectedRows) {
    if (item.rows?.key !== key) return "row";
    const known = new Set(item.rows.items.map((row) => row.v));
    if (!values.every((value) => known.has(value))) return "row";
  }
  const needsSelection = item.choices.length > 0 || item.rows !== undefined;
  const hasSelection = Object.keys(request.values).length > 0 || selectedRows.length > 0;
  if (needsSelection && !hasSelection && !request.note?.trim()) return "empty";
  if (
    item.choices.length > 0 &&
    !item.choices.every((choice) =>
      choice.options.some((option) => option.id === request.values[choice.key]),
    )
  ) {
    return "incomplete";
  }
  return null;
}

function canonicalAnswerSignature(payload: DecisionInboxAnswerRequest): string {
  const values = Object.entries(payload.values).toSorted(([a], [b]) => a.localeCompare(b));
  const rows = Object.entries(payload.rows ?? {})
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([key, selected]) => [key, selected]);
  return JSON.stringify({
    values,
    rows,
    note: payload.note?.trim() ?? "",
    specificsHash: payload.specificsHash ?? null,
    threadId: payload.threadId,
    choicesHash: payload.choicesHash,
    contentDigest: payload.contentDigest,
    cardRevision: payload.cardRevision,
  });
}

function matchesPendingAnswer(
  pending: DecisionInboxPendingLogEntry,
  incoming: DecisionInboxAnswerRequest,
): boolean {
  const pendingKey = pending.submissionKey ?? pending.payload.submissionKey;
  const incomingKey = incoming.submissionKey;
  if (pendingKey !== undefined && incomingKey !== undefined && pendingKey !== incomingKey) {
    return false;
  }
  return canonicalAnswerSignature(pending.payload) === canonicalAnswerSignature(incoming);
}

const currentIsoTime = Effect.map(DateTime.now, DateTime.formatIso);

const toSnapshot = Effect.fn("DecisionInbox.toSnapshot")(function* (input: {
  readonly text: string;
  readonly observedAt: string;
  readonly operation: Operation;
}) {
  const { operation } = input;
  const parsed = yield* decodeJson(input.text).pipe(
    Effect.mapError(
      (cause) => new DecisionInboxUnavailableError({ operation, reason: "invalid_output", cause }),
    ),
  );
  const snapshot = normalizeDecisionInbox(parsed, input.observedAt);
  if (snapshot === null) {
    return yield* new DecisionInboxUnavailableError({ operation, reason: "invalid_output" });
  }
  if (snapshot.rejectedCount > 0) {
    yield* Effect.logWarning("decision inbox entries left out because they are malformed", {
      count: snapshot.rejectedCount,
    });
  }
  return snapshot;
});

function formatGuardedReceiptText(input: {
  readonly item: DecisionInboxItem;
  readonly guardClass: DecisionInboxGuardClass;
  readonly answerText: string;
  readonly specificsHash: string;
  readonly receiptId: string;
}): string {
  const title = input.item.title.replace(/\s+/gu, " ").trim();
  return [
    `Guarded decision confirmed: ${title}`,
    input.answerText,
    `Item: ${input.item.itemId} (${input.item.project})`,
    `Guard: ${input.guardClass}`,
    `Specifics hash: ${input.specificsHash}`,
    `Receipt: ${input.receiptId}`,
  ].join("\n");
}

type InboxThreads = Pick<
  ThreadManagementService.ThreadManagementService["Service"],
  "getThreadShell" | "recordThreadMessage" | "getThreadRecords" | "sendToThread"
>;

function withSnapshotDigest(response: DecisionInboxListResponse) {
  const digest = canonicalJsonDigest({
    items: response.items,
    counts: response.counts,
    source: response.source,
    seed: response.seed ?? null,
  });
  return { ...response, digest };
}

type PublishedDecisionInboxSnapshot = ReturnType<typeof withSnapshotDigest>;

export const make = Effect.fn("DecisionInbox.make")(function* (options?: {
  readonly readEnv?: (name: string) => string | undefined;
  readonly threadManagement?: InboxThreads;
  readonly watchDebounceMs?: number;
  readonly remote?: RemoteDecisionInboxOptions;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const sha256 = (value: string) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(value));
  const serviceThreadManagement = yield* Effect.serviceOption(
    ThreadManagementService.ThreadManagementService,
  );
  const threadManagement =
    options?.threadManagement ?? Option.getOrUndefined(serviceThreadManagement);
  // Two answers to one item must not both pass the "still waiting" check.
  const mutationLock = yield* Semaphore.make(1);
  const publishLock = yield* Semaphore.make(1);
  const updates = yield* PubSub.sliding<PublishedDecisionInboxSnapshot>(16);
  const lastPublished = yield* Ref.make<string | null>(null);
  let activeSubscribers = 0;
  const readEnv = options?.readEnv ?? ((name: string) => process.env[name]);
  const watchDebounceMs = options?.watchDebounceMs ?? WATCH_DEBOUNCE_MS;

  let cachedRemote: { readonly key: string; readonly client: RemoteDecisionInboxClient } | null =
    null;
  let remoteStreamFiber: Fiber.Fiber<void, never> | null = null;
  const serviceScope = yield* Effect.scope;
  let streamingClient: RemoteDecisionInboxClient | undefined;

  const stopRemoteLiveStream = () => {
    const active = remoteStreamFiber;
    remoteStreamFiber = null;
    streamingClient = undefined;
    return active === null ? Effect.void : Fiber.interrupt(active);
  };

  const resolveRemoteClient = ():
    | { readonly _tag: "unconfigured" }
    | { readonly _tag: "invalid" }
    | { readonly _tag: "configured"; readonly client: RemoteDecisionInboxClient } => {
    const resolved = resolveRemoteDecisionInboxConfig(readEnv);
    if (resolved._tag === "unconfigured") return { _tag: "unconfigured" };
    if (resolved._tag === "invalid") return { _tag: "invalid" };
    const { config } = resolved;
    const accessKey =
      config.accessHeaders === undefined
        ? ""
        : `${config.accessHeaders["cf-access-client-id"] ?? ""}\0${config.accessHeaders["cf-access-client-secret"] ?? ""}`;
    const key = `${config.baseUrl}\0${config.token}\0${config.sideChatSecret ?? ""}\0${accessKey}`;
    if (cachedRemote === null || cachedRemote.key !== key) {
      cachedRemote = {
        key,
        client: createRemoteDecisionInboxClient(config, options?.remote),
      };
    }
    return { _tag: "configured", client: cachedRemote.client };
  };

  const toListResponse = (snapshot: DecisionInboxSnapshot, fallbackSource: string) =>
    withSnapshotDigest({
      items: snapshot.items,
      counts: countItems(snapshot.items),
      observedAt: snapshot.observedAt,
      source: snapshot.source ?? fallbackSource,
      ...(snapshot.seed === undefined ? {} : { seed: snapshot.seed }),
    });

  const runCommand = Effect.fn("DecisionInbox.runCommand")(function* (
    command: string,
    operation: Operation,
    input: CommandInput,
  ) {
    const stdin = yield* encodeJson(input).pipe(
      Effect.mapError(
        (cause) =>
          new DecisionInboxUnavailableError({ operation, reason: "command_failed", cause }),
      ),
    );
    const output = yield* processRunner
      .run({
        command,
        args: [],
        stdin: `${stdin}\n`,
        timeout: COMMAND_TIMEOUT,
        maxOutputBytes: ITEMS_MAX_BYTES,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new DecisionInboxUnavailableError({
              operation,
              reason: cause._tag === "ProcessTimeoutError" ? "command_timed_out" : "command_failed",
              cause,
            }),
        ),
      );
    if (output.code !== 0) {
      return yield* new DecisionInboxUnavailableError({
        operation,
        reason: "command_failed",
        ...(output.code === null ? {} : { exitCode: output.code }),
      });
    }
    return output.stdout;
  });

  const generateReceiptId = Effect.fn("DecisionInbox.generateReceiptId")(function* (
    operation: "answer" | "defer",
  ) {
    return yield* random
      .uuidV4()
      .pipe(
        Effect.mapError(
          (cause) =>
            new DecisionInboxUnavailableError({ operation, reason: "write_failed", cause }),
        ),
      );
  });

  const commandBackend = (command: string): Backend => ({
    name: "command",
    load: Effect.fn("DecisionInbox.loadFromCommand")(function* (operation) {
      const text = yield* runCommand(command, operation, { action: "list" });
      return yield* toSnapshot({ text, observedAt: yield* currentIsoTime, operation });
    }),
    recordAnswer: Effect.fn("DecisionInbox.recordAnswerWithCommand")(function* (mutation) {
      const receiptId = yield* generateReceiptId("answer");
      yield* mutation.prepareGuardedReceipt(receiptId);
      const stdout = yield* runCommand(command, "answer", {
        action: "answer",
        payload: mutation.payload,
      });
      const receipt = yield* decodeCommandReceipt(stdout).pipe(
        Effect.mapError(
          (cause) =>
            new DecisionInboxUnavailableError({
              operation: "answer",
              reason: "invalid_output",
              cause,
            }),
        ),
      );
      if (receipt.stale) {
        return yield* new DecisionInboxStaleError({ itemId: mutation.item.itemId });
      }
      if (!receipt.ok) {
        return yield* new DecisionInboxUnavailableError({
          operation: "answer",
          reason: "command_refused",
        });
      }
      return {
        recordedAt: receipt.recordedAt ?? (yield* currentIsoTime),
        ...(receipt.receiptId === undefined ? {} : { receiptId: receipt.receiptId }),
        ...(receipt.settlement === undefined ? {} : { settlement: receipt.settlement }),
      };
    }),
    recordDefer: Effect.fn("DecisionInbox.recordDeferWithCommand")(function* (payload) {
      const stdout = yield* runCommand(command, "defer", { action: "defer", payload });
      const receipt = yield* decodeCommandReceipt(stdout).pipe(
        Effect.mapError(
          (cause) =>
            new DecisionInboxUnavailableError({
              operation: "defer",
              reason: "invalid_output",
              cause,
            }),
        ),
      );
      if (!receipt.ok) {
        return yield* new DecisionInboxUnavailableError({
          operation: "defer",
          reason: "command_refused",
        });
      }
      return {
        recordedAt: receipt.recordedAt ?? (yield* currentIsoTime),
        ...(receipt.receiptId === undefined ? {} : { receiptId: receipt.receiptId }),
        ...(receipt.settlement === undefined ? {} : { settlement: receipt.settlement }),
      };
    }),
  });

  const readBoundedFile = Effect.fn("DecisionInbox.readBoundedFile")(function* (
    path: string,
    maxBytes: number,
    operation: Operation,
  ) {
    const info = yield* fileSystem.stat(path);
    if (Number(info.size) > maxBytes) {
      return yield* new DecisionInboxUnavailableError({ operation, reason: "too_large" });
    }
    return { text: yield* fileSystem.readFileString(path), modifiedAt: info.mtime };
  });

  const readLog = Effect.fn("DecisionInbox.readLog")(function* (
    path: string,
    operation: Operation,
  ) {
    return yield* readBoundedFile(path, ANSWERS_MAX_BYTES, operation).pipe(
      Effect.map((file) => file.text),
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed("")
            : Effect.fail(
                new DecisionInboxUnavailableError({ operation, reason: "read_failed", cause }),
              ),
      }),
    );
  });

  const appendLogEntry = Effect.fn("DecisionInbox.appendLogEntry")(function* (
    answersPath: string,
    operation: Operation,
    entry: DecisionInboxLogEntry,
  ) {
    const existing = yield* readLog(answersPath, operation);
    yield* Effect.gen(function* () {
      const line = yield* encodeLogEntry(entry);
      // A line cut short by a crash must not swallow this one.
      const separator = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
      yield* fileSystem.writeFileString(answersPath, `${separator}${line}\n`, {
        flag: "a",
        mode: 0o600,
      });
    }).pipe(
      Effect.mapError(
        (cause) => new DecisionInboxUnavailableError({ operation, reason: "write_failed", cause }),
      ),
    );
  });

  const readLogEntries = Effect.fn("DecisionInbox.readLogEntries")(function* (
    answersPath: string,
    operation: Operation,
  ) {
    const lines = (yield* readLog(answersPath, operation))
      .split("\n")
      .filter((line) => line.trim().length > 0);
    const entries = lines.flatMap((line) => Option.toArray(decodeLogEntry(line)));
    if (entries.length !== lines.length) {
      yield* Effect.logWarning("decision inbox answers file has unreadable lines", {
        count: lines.length - entries.length,
      });
    }
    return entries;
  });

  const fileBackend = (path: string, answersPath: string, answerCommand?: string): Backend => ({
    name: "file",
    load: Effect.fn("DecisionInbox.loadFromFile")(function* (operation) {
      const file = yield* readBoundedFile(path, ITEMS_MAX_BYTES, operation).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            Effect.fail(
              new DecisionInboxUnavailableError({ operation, reason: "read_failed", cause }),
            ),
        }),
      );
      const now = yield* DateTime.now;
      const modifiedAt = Option.map(file.modifiedAt, DateTime.fromDateUnsafe);
      const snapshot = yield* toSnapshot({
        text: file.text,
        observedAt: DateTime.formatIso(Option.getOrElse(modifiedAt, () => now)),
        operation,
      });
      const entries = yield* readLogEntries(answersPath, operation);
      const nowMs = DateTime.toEpochMillis(now);
      return {
        ...snapshot,
        items: applyDecisionInboxLog(snapshot.items, entries, nowMs),
        entries,
      };
    }),
    recordAnswer: Effect.fn("DecisionInbox.recordAnswerToFile")(function* (mutation) {
      const recordedAt = yield* currentIsoTime;
      const { submissionKey } = mutation.payload;
      if (answerCommand === undefined) {
        const receiptId = yield* generateReceiptId("answer");
        const t3MessageId = yield* mutation.prepareGuardedReceipt(receiptId);
        yield* appendLogEntry(answersPath, "answer", {
          action: "answer",
          recordedAt,
          receiptId,
          ...(submissionKey === undefined ? {} : { submissionKey }),
          ...(t3MessageId === undefined ? {} : { t3MessageId }),
          settlement: "admitted",
          payload: mutation.payload,
        });
        return { recordedAt, receiptId, settlement: "admitted" };
      }

      const entries = yield* readLogEntries(answersPath, "answer");
      const pending = findPendingDecisionEntry(entries, decisionItemKey(mutation.item));
      let receiptId: string;
      let t3MessageId: string | undefined;
      if (pending !== undefined) {
        if (!matchesPendingAnswer(pending, mutation.payload)) {
          return yield* new DecisionInboxUnavailableError({
            operation: "answer",
            reason: "answer_unconfirmed",
          });
        }
        receiptId = pending.receiptId;
        t3MessageId = pending.t3MessageId;
      } else {
        receiptId = yield* generateReceiptId("answer");
        t3MessageId = yield* mutation.prepareGuardedReceipt(receiptId);
        yield* appendLogEntry(answersPath, "answer", {
          action: "pending",
          recordedAt,
          receiptId,
          ...(submissionKey === undefined ? {} : { submissionKey }),
          ...(t3MessageId === undefined ? {} : { t3MessageId }),
          payload: mutation.payload,
        });
      }

      const releasePending = () =>
        appendLogEntry(answersPath, "answer", {
          action: "released",
          recordedAt,
          receiptId,
          ...(submissionKey === undefined ? {} : { submissionKey }),
          payload: {
            project: mutation.item.project,
            itemId: mutation.item.itemId,
          },
        });

      const homeThreadId = readEnv(HOME_THREAD_ID_ENV)?.trim();
      const stdout = yield* runCommand(answerCommand, "answer", {
        action: "answer",
        recordedAt,
        receiptId,
        ...(mutation.seed === undefined ? {} : { seed: mutation.seed }),
        ...(homeThreadId && homeThreadId !== mutation.payload.threadId ? { homeThreadId } : {}),
        ...(mutation.payload.choicesHash === undefined
          ? {}
          : { choicesHash: mutation.payload.choicesHash }),
        ...(mutation.payload.contentDigest === undefined
          ? {}
          : { contentDigest: mutation.payload.contentDigest }),
        ...(submissionKey === undefined ? {} : { submissionKey }),
        ...(t3MessageId === undefined ? {} : { t3MessageId }),
        item: {
          itemId: mutation.item.itemId,
          project: mutation.item.project,
          title: mutation.item.title,
          ...(mutation.item.desk === undefined ? {} : { desk: mutation.item.desk }),
        },
        payload: mutation.payload,
      });
      const receipt = yield* decodeCommandReceipt(stdout).pipe(
        Effect.mapError(
          (cause) =>
            new DecisionInboxUnavailableError({
              operation: "answer",
              reason: "invalid_output",
              cause,
            }),
        ),
      );
      if (receipt.stale) {
        yield* releasePending();
        return yield* new DecisionInboxStaleError({ itemId: mutation.item.itemId });
      }
      if (!receipt.ok) {
        yield* releasePending();
        return yield* new DecisionInboxUnavailableError({
          operation: "answer",
          reason: "command_refused",
        });
      }
      const finalRecordedAt = receipt.recordedAt ?? recordedAt;
      const finalReceiptId = receipt.receiptId ?? receiptId;
      const finalSettlement = receipt.settlement ?? "recorded";
      yield* appendLogEntry(answersPath, "answer", {
        action: "answer",
        recordedAt: finalRecordedAt,
        receiptId: finalReceiptId,
        ...(submissionKey === undefined ? {} : { submissionKey }),
        ...(t3MessageId === undefined ? {} : { t3MessageId }),
        settlement: finalSettlement,
        payload: mutation.payload,
      });
      return {
        recordedAt: finalRecordedAt,
        receiptId: finalReceiptId,
        settlement: finalSettlement,
      };
    }),
    recordDefer: Effect.fn("DecisionInbox.recordDeferToFile")(function* (payload) {
      const recordedAt = yield* currentIsoTime;
      const receiptId = yield* generateReceiptId("defer");
      yield* appendLogEntry(answersPath, "defer", {
        action: "defer",
        recordedAt,
        receiptId,
        payload,
      });
      return { recordedAt, receiptId, settlement: "admitted" };
    }),
  });

  const configuredFilePaths = (): {
    readonly itemsPath: string;
    readonly answersPath: string;
  } | null => {
    if (resolveRemoteDecisionInboxConfig(readEnv)._tag !== "unconfigured") return null;
    const command = readEnv(COMMAND_ENV)?.trim();
    if (command) return null;
    const itemsPath = readEnv(FILE_ENV)?.trim();
    if (!itemsPath) return null;
    const answersPath =
      readEnv(ANSWERS_FILE_ENV)?.trim() || `${itemsPath.replace(/\.json$/iu, "")}.answers.jsonl`;
    return { itemsPath, answersPath };
  };

  const configuredBackend = (): Backend | null => {
    const command = readEnv(COMMAND_ENV)?.trim();
    if (command) return commandBackend(command);
    const filePaths = configuredFilePaths();
    if (filePaths === null) return null;
    const answerCommand = readEnv(ANSWER_COMMAND_ENV)?.trim() || undefined;
    return fileBackend(filePaths.itemsPath, filePaths.answersPath, answerCommand);
  };

  const loadWaitingItem = Effect.fn("DecisionInbox.loadWaitingItem")(function* (
    operation: "answer" | "defer",
    request: { readonly project: string; readonly itemId: string },
  ) {
    const backend = configuredBackend();
    if (backend === null) return yield* new DecisionInboxNotConfiguredError();
    const snapshot = yield* backend.load(operation);
    const key = decisionItemKey(request);
    const item = snapshot.items.find((candidate) => decisionItemKey(candidate) === key);
    if (item === undefined) {
      const { project, itemId } = request;
      return yield* new DecisionInboxItemNotFoundError({ project, itemId });
    }
    if (item.status === "answered" || item.status === "resolved") {
      return yield* new DecisionInboxItemClosedError({ itemId: item.itemId, status: item.status });
    }
    return { backend, item, seed: snapshot.seed };
  });

  const list = Effect.fn("DecisionInbox.list")(function* () {
    const remote = resolveRemoteClient();
    if (remote._tag === "invalid") {
      return yield* new DecisionInboxUnavailableError({
        operation: "list",
        reason: "command_refused",
      });
    }
    if (remote._tag === "configured") {
      const snapshot = yield* remote.client.load("list");
      return toListResponse(snapshot, "remote");
    }
    const backend = configuredBackend();
    if (backend === null) return EMPTY_DECISION_INBOX;
    const snapshot = yield* backend.load("list");
    return toListResponse(snapshot, backend.name);
  });

  const isConfigured = () => {
    const remote = resolveRemoteDecisionInboxConfig(readEnv);
    return (
      remote._tag === "configured" ||
      (remote._tag === "unconfigured" && configuredBackend() !== null)
    );
  };

  // A read started before a lost reply cannot settle that submission.
  const unconfirmed = new Map<string, { threadId: ThreadId; sequence: number }>();
  let sequence = 0;
  const settleRead = (item: DecisionInboxItem, started: number) => {
    const key = decisionItemKey(item);
    const pending = unconfirmed.get(key);
    if (pending && pending.sequence <= started) unconfirmed.delete(key);
  };

  const resolveWaiting = Effect.fn("DecisionInbox.resolveWaiting")(function* (
    id: string,
    scope?: SideChatScope,
  ) {
    const { source, items } = yield* list();
    if (source === null) return yield* new DecisionLookupError({ reason: "unconfigured" });
    const matches = items.filter((item) => item.itemId === id || decisionItemKey(item) === id);
    const [item] = matches;
    if (scope && (!item || decisionInboxBucket(item) === null) && isRemoteSideChatConfigured()) {
      const started = sequence;
      const bound = yield* boundCard(scope).pipe(Effect.option);
      if (Option.isSome(bound)) {
        const { item: card, record } = bound.value;
        if (id === card.itemId || id === decisionItemKey(card)) {
          if (
            record.state === "closed" &&
            record.closing?.withdrawn === true &&
            record.answer == null
          ) {
            settleRead(card, started);
            return { project: card.project, itemId: card.itemId, status: "closed" as const };
          }
          if (card.status === "answered" && (yield* ownsAnswer(record, scope))) {
            settleRead(card, started);
            return { project: card.project, itemId: card.itemId, status: "answered" as const };
          }
        }
      }
    }
    if (!item) return yield* new DecisionLookupError({ reason: "unknown" });
    if (matches.length > 1) return yield* new DecisionLookupError({ reason: "ambiguous" });
    if (decisionInboxBucket(item) === null)
      return yield* new DecisionLookupError({ reason: "closed" });
    const inChat =
      scope &&
      item.sideChatRef?.threadId === scope.threadId &&
      item.sideChatRef.environmentId === scope.environmentId &&
      item.kind === "decision" &&
      !item.guard &&
      item.reversible?.value === true &&
      item.choices.length > 0;
    return { project: item.project, itemId: item.itemId, ...(inChat ? { inChat } : {}) };
  });

  const publishResponse = Effect.fn("DecisionInbox.publishResponse")(function* (
    response: PublishedDecisionInboxSnapshot,
  ) {
    if ((yield* Ref.get(lastPublished)) === response.digest) return false;
    yield* Ref.set(lastPublished, response.digest);
    yield* PubSub.publish(updates, response);
    return true;
  });

  const refreshAndPublish = Effect.fn("DecisionInbox.refreshAndPublish")(function* () {
    if (activeSubscribers === 0) {
      yield* Ref.set(lastPublished, null);
      return false;
    }
    const response = yield* list();
    return yield* publishResponse(response);
  }, publishLock.withPermits(1));

  const publishCachedRemote = Effect.fn("DecisionInbox.publishCachedRemote")(function* (
    client: RemoteDecisionInboxClient,
  ) {
    if (cachedRemote?.client !== client) return;
    const snapshot = client.getCachedSnapshot();
    if (snapshot !== null) yield* publishResponse(toListResponse(snapshot, "remote"));
  });

  const runRemoteStream = Effect.fn("DecisionInbox.runRemoteStream")(function* (
    client: RemoteDecisionInboxClient,
  ) {
    const dirty = yield* Queue.sliding<void>(1);
    yield* client
      .runLiveStream(() => {
        Queue.offerUnsafe(dirty, undefined);
      })
      .pipe(Effect.forkScoped);
    // Fixed window: continuous arrivals cannot postpone a flush or hold up a local action.
    return yield* Effect.forever(
      Effect.gen(function* () {
        yield* Queue.take(dirty);
        yield* Effect.sleep("250 millis");
        yield* publishLock.withPermits(1)(
          Effect.gen(function* () {
            yield* Queue.clear(dirty);
            yield* publishCachedRemote(client);
          }),
        );
      }),
    );
  }, Effect.scoped);

  const ensureRemoteLiveStreamStarted = Effect.fnUntraced(function* () {
    const remote = resolveRemoteClient();
    const client = remote._tag === "configured" ? remote.client : undefined;
    if (client === streamingClient) return;
    yield* stopRemoteLiveStream();
    if (client === undefined) return;
    streamingClient = client;
    remoteStreamFiber = yield* runRemoteStream(client).pipe(Effect.forkIn(serviceScope));
  });

  yield* Effect.addFinalizer(stopRemoteLiveStream);

  const watchTarget = configuredFilePaths();
  if (watchTarget !== null) {
    const watchQueue = yield* Queue.sliding<void>(1);
    const watchedByDir = new Map<string, Set<string>>();
    for (const target of [watchTarget.itemsPath, watchTarget.answersPath]) {
      const resolved = path.resolve(target);
      const directory = path.dirname(resolved);
      const basename = path.basename(resolved);
      let basenames = watchedByDir.get(directory);
      if (basenames === undefined) {
        basenames = new Set<string>();
        watchedByDir.set(directory, basenames);
      }
      basenames.add(basename);
    }

    let watchedDirectories = 0;
    for (const [directory, basenames] of watchedByDir) {
      const watcher = yield* Effect.acquireRelease(
        Effect.suspend(() => {
          try {
            const handle = NodeFS.watch(directory, (_event, filename) => {
              if (filename !== null && !basenames.has(String(filename))) return;
              Queue.offerUnsafe(watchQueue, undefined);
            });
            handle.on("error", () => {});
            return Effect.succeed<NodeFS.FSWatcher | null>(handle);
          } catch (cause) {
            return Effect.logWarning("decision inbox watcher unavailable for directory", {
              directory,
              cause,
            }).pipe(Effect.as<NodeFS.FSWatcher | null>(null));
          }
        }),
        (handle) => (handle === null ? Effect.void : Effect.sync(() => handle.close())),
      );
      if (watcher !== null) watchedDirectories += 1;
    }

    if (watchedDirectories > 0) {
      yield* Effect.addFinalizer(() => Queue.shutdown(watchQueue));
      yield* Stream.fromQueue(watchQueue).pipe(
        Stream.debounce(Duration.millis(watchDebounceMs)),
        Stream.runForEach(() =>
          refreshAndPublish().pipe(
            Effect.catch((error) =>
              Effect.logDebug("decision inbox watcher refresh skipped", {
                reason: error.reason,
              }),
            ),
          ),
        ),
        Effect.forkScoped,
      );
    }
  }

  function subscribe(): Stream.Stream<DecisionInboxListResponse, DecisionInboxUnavailableError>;
  function subscribe(
    input: { readonly knownDigest: string } | void,
  ): Stream.Stream<DecisionInboxSubscriptionUpdate, DecisionInboxUnavailableError>;
  function subscribe(
    input?: { readonly knownDigest: string } | void,
  ): Stream.Stream<DecisionInboxSubscriptionUpdate, DecisionInboxUnavailableError> {
    return Stream.unwrap(
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.gen(function* () {
            activeSubscribers += 1;
            yield* ensureRemoteLiveStreamStarted();
          }),
          () =>
            Effect.gen(function* () {
              activeSubscribers = Math.max(0, activeSubscribers - 1);
              if (activeSubscribers === 0) {
                yield* stopRemoteLiveStream();
              }
            }),
        );
        // Subscribe before reading so an update between the two cannot be missed.
        const subscription = yield* PubSub.subscribe(updates);
        const initial = yield* list();
        // A joining reader can see B between a publish of A and a batched return to A.
        yield* publishLock.withPermits(1)(
          Ref.update(lastPublished, (current) => (current === initial.digest ? current : null)),
        );
        let lastEmittedDigest = initial.digest;
        const live = Stream.fromSubscription(subscription).pipe(
          Stream.filter((entry) => {
            if (entry.digest === lastEmittedDigest) return false;
            lastEmittedDigest = entry.digest;
            return true;
          }),
        );
        const first: DecisionInboxSubscriptionUpdate =
          input?.knownDigest === initial.digest
            ? { type: "unchanged", digest: initial.digest, observedAt: initial.observedAt }
            : initial;
        return Stream.concat(Stream.succeed(first), live);
      }),
    );
  }

  const recordGuardedReceipt = Effect.fn("DecisionInbox.recordGuardedReceipt")(function* (input: {
    readonly item: DecisionInboxItem;
    readonly guardClass: DecisionInboxGuardClass;
    readonly answerText: string;
    readonly specificsHash: string;
    readonly receiptId: string;
  }) {
    const rawHomeThreadId = readEnv(HOME_THREAD_ID_ENV)?.trim();
    if (!rawHomeThreadId) return undefined;
    if (threadManagement === undefined) {
      yield* Effect.logWarning(
        "guarded decision receipt skipped because thread management is unavailable",
        { itemId: input.item.itemId, homeThreadId: rawHomeThreadId },
      );
      return undefined;
    }
    const homeThreadId = ThreadId.make(rawHomeThreadId);
    const shell = yield* threadManagement.getThreadShell(homeThreadId).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("failed to look up home thread for guarded decision receipt", {
          itemId: input.item.itemId,
          homeThreadId,
          cause,
        }).pipe(Effect.as(null)),
      ),
    );
    if (shell === null || shell.deletedAt !== null || shell.archivedAt !== null) {
      yield* Effect.logWarning(
        "guarded decision receipt skipped because home thread is not active",
        { itemId: input.item.itemId, homeThreadId },
      );
      return undefined;
    }
    const messageId = MessageId.make(`decision-inbox-receipt:${input.receiptId}`);
    return yield* threadManagement
      .recordThreadMessage({
        projectId: shell.projectId,
        commandId: CommandId.make(`decision-inbox:${input.receiptId}`),
        threadId: homeThreadId,
        messageId,
        text: formatGuardedReceiptText({
          item: input.item,
          guardClass: input.guardClass,
          answerText: input.answerText,
          specificsHash: input.specificsHash,
          receiptId: input.receiptId,
        }),
        delivery: {
          wake: "never",
          sender: { label: "Decision Inbox" },
        },
      })
      .pipe(
        Effect.as(messageId),
        Effect.catch((cause) =>
          Effect.logWarning("failed to write guarded decision receipt to home thread", {
            itemId: input.item.itemId,
            homeThreadId,
            cause,
          }).pipe(Effect.as(undefined)),
        ),
      );
  });

  const validateTerms = Effect.fn("DecisionInbox.validateTerms")(function* (
    item: DecisionInboxItem,
    request: DecisionInboxAnswerRequest,
    remoteDigest?: string,
  ) {
    const { threadId, itemId } = request;
    const choicesHash = hashDecisionChoices(item.choices);
    const contentDigest = hashDecisionContent(item);
    if (threadId === undefined) {
      if (
        (request.choicesHash !== undefined && request.choicesHash !== choicesHash) ||
        (request.contentDigest !== undefined &&
          request.contentDigest !== contentDigest &&
          request.contentDigest !== remoteDigest) ||
        (request.cardRevision !== undefined &&
          item.cardRevision !== undefined &&
          request.cardRevision !== item.cardRevision)
      )
        return yield* new DecisionInboxStaleError({ itemId });
      return { choicesHash, contentDigest, chat: undefined };
    }
    if (item.guard) return yield* new DecisionChatError({ reason: "guarded" });
    if (
      request.contentDigest !== contentDigest ||
      request.choicesHash !== choicesHash ||
      request.cardRevision !== item.cardRevision ||
      request.specificsHash !== undefined
    )
      return yield* new DecisionInboxStaleError({ itemId });
    if (!threadManagement) return yield* new DecisionChatError({ reason: "thread" });
    const { thread, turnItems } = yield* threadManagement
      .getThreadRecords(threadId, ["turnItems"], {
        inlineWorkOutputOnly: true,
        turnItemTypes: ["dynamic_tool"],
        turnItemStatuses: ["completed"],
      })
      .pipe(Effect.mapError((cause) => new DecisionChatError({ reason: "thread", cause })));
    if (
      thread.id !== threadId ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      isProviderNativeSubagentThread(thread) ||
      thread.handoff?.state === "departing" ||
      thread.handoff?.state === "departed" ||
      !turnItems.some((tool) => {
        if (
          tool.type !== "dynamic_tool" ||
          tool.status !== "completed" ||
          tool.threadId !== threadId
        )
          return false;
        const shown = decisionFromToolItem(tool);
        return shown?.project === item.project && shown.itemId === item.itemId;
      })
    )
      return yield* new DecisionChatError({ reason: "thread" });
    return {
      choicesHash,
      contentDigest,
      chat: { threadId, projectId: thread.projectId, threads: threadManagement },
    };
  });

  // A restart during Undo can lose this in-memory chat echo. The decision service still delivers to the desk.
  const echoes = yield* FiberMap.make<string, void, never>();
  const submissionId = (key: string, submissionKey: string) => sha256(`${key}:${submissionKey}`);

  const loadAnswer = Effect.fn("DecisionInbox.loadAnswer")(function* (
    request: DecisionInboxAnswerRequest,
  ) {
    const remote = resolveRemoteClient();
    if (remote._tag === "invalid") {
      return yield* new DecisionInboxUnavailableError({
        operation: "answer",
        reason: "command_refused",
      });
    }
    const { project, itemId } = request;
    if (remote._tag === "configured") {
      const { record, item } = yield* remote.client.getDecision("answer", itemId, project);
      if (item.project !== project || item.itemId !== itemId) {
        return yield* new DecisionInboxItemNotFoundError({ project, itemId });
      }
      return { kind: "remote" as const, item, record, client: remote.client };
    }
    const backend = configuredBackend();
    if (backend === null) return yield* new DecisionInboxNotConfiguredError();
    const snapshot = yield* backend.load("answer");
    const key = decisionItemKey(request);
    const item = snapshot.items.find((candidate) => decisionItemKey(candidate) === key);
    if (
      ((item === undefined && request.threadId === undefined) || item?.status === "answered") &&
      request.submissionKey !== undefined &&
      snapshot.entries
    ) {
      const entry = findAnsweredDecisionEntry(snapshot.entries, key);
      if (
        entry &&
        (entry.submissionKey ?? entry.payload.submissionKey) === request.submissionKey &&
        canonicalAnswerSignature(entry.payload) === canonicalAnswerSignature(request)
      ) {
        if (item && request.threadId !== undefined) {
          yield* validateTerms(item, request);
        }
        return { kind: "replay" as const, entry };
      }
    }
    if (!item) return yield* new DecisionInboxItemNotFoundError({ project, itemId });
    return { kind: "local" as const, item, backend, seed: snapshot.seed };
  });

  // Bridge a command or remote backend's read-after-write lag without retaining answer text.
  const accepted = yield* Cache.make<
    string,
    | {
        version: string;
        signature: string;
        submissionKey: string;
        response: DecisionInboxAnswerResponse;
      }
    | undefined
  >({ capacity: 1024, lookup: () => Effect.undefined });

  const readChat = Effect.fn("DecisionInbox.readChat")(function* (
    threadId: ThreadId,
    item?: DecisionInboxItem,
  ) {
    if (!threadManagement) return;
    const { thread, messages, runs } = yield* threadManagement
      .getThreadRecords(threadId, ["messages", "runs"], {
        messageRoles: ["user"],
        runStatuses: ["queued"],
      })
      .pipe(
        Effect.mapError((cause) => new DecisionInboxSideChatError({ code: "unavailable", cause })),
      );
    if (thread.id !== threadId) return;
    return readSideChatMessages(thread, messages, runs, item);
  });

  const chatIds = Effect.fn("DecisionInbox.chatIds")(function* (
    threadId: string,
    messageId: string,
  ) {
    const hash = yield* sha256(threadId.length + ":" + threadId + messageId);
    return {
      submissionKey: "side-chat:" + hash,
      receiptId: "receipt:" + hash,
      closeKey: "side-chat-close:" + hash,
      closeReceiptId: "close-receipt:" + hash,
    };
  });

  // No words are kept here. A restart or eviction requires a fresh Get before a new write.
  const readWords = yield* Cache.make<
    string,
    | {
        hash: string;
        card: string;
        revision: number | undefined;
        digest: string | undefined;
        contentChangedAt: RemoteCardRecord["contentChangedAt"];
      }
    | undefined
  >({
    capacity: 1024,
    lookup: () => Effect.undefined,
  });
  const matchesRead = Effect.fn("DecisionInbox.matchesRead")(function* (
    submissionKey: string,
    words: string,
    card?: { item: DecisionInboxItem; record: RemoteCardRecord },
  ) {
    const expected = Option.getOrUndefined(yield* Cache.getSuccess(readWords, submissionKey));
    return (
      expected !== undefined &&
      expected.hash === (yield* sha256(words)) &&
      (!card ||
        (expected.card === decisionItemKey(card.item) &&
          expected.revision === card.item.cardRevision &&
          expected.digest === card.item.contentDigest &&
          expected.contentChangedAt === card.record.contentChangedAt))
    );
  });

  // Undo clears the answer cache, but never releases the original message for a different write.
  const usedMessages = yield* Cache.make<string, void>({
    capacity: 1024,
    lookup: () => Effect.void,
  });
  const messageKey = (id: string, messageId: string) => JSON.stringify([id, messageId]);
  const alreadyUsed = Effect.fn("DecisionInbox.alreadyUsed")(function* (
    record: RemoteCardRecord,
    messageId: string,
    ids: { submissionKey: string; receiptId: string; closeReceiptId: string },
  ) {
    return (
      (record.submissions != null &&
        (!Array.isArray(record.submissions) ||
          record.submissions.some(
            (submission) => submission?.provenance?.saidInChat?.messageId === messageId,
          ))) ||
      (record.receipts != null &&
        (!Array.isArray(record.receipts) ||
          record.receipts.some(
            (receipt) =>
              !receipt ||
              receipt.submissionKey === ids.submissionKey ||
              receipt.receiptId === ids.receiptId ||
              receipt.saidInChat?.messageId === messageId,
          ))) ||
      (record.personEdits != null &&
        (!Array.isArray(record.personEdits) ||
          record.personEdits.some(
            (edit) => !edit?.saidInChat || edit.saidInChat.messageId === messageId,
          ))) ||
      (record.personNotes != null &&
        (!Array.isArray(record.personNotes) ||
          record.personNotes.some(
            (note) =>
              !note ||
              note.receiptId === ids.closeReceiptId ||
              note.saidInChat?.messageId === messageId,
          ))) ||
      (yield* Cache.has(usedMessages, messageKey(record.id, messageId)))
    );
  });

  const ownsAnswer = Effect.fn("DecisionInbox.ownsAnswer")(function* (
    record: RemoteCardRecord,
    scope: SideChatScope,
  ) {
    const provenance = record.answer?.provenance;
    const said = provenance?.saidInChat;
    if (
      !boundTo(record, scope) ||
      provenance?.surface !== "side-chat" ||
      said?.threadId !== scope.threadId ||
      typeof said.messageId !== "string" ||
      typeof said.delegated !== "boolean"
    )
      return;
    const ids = yield* chatIds(scope.threadId, said.messageId);
    if (
      record.answer?.submissionKey !== ids.submissionKey ||
      provenance.receiptId !== ids.receiptId
    )
      return;
    return { ...ids, said };
  });

  const terminalState = (record: RemoteCardRecord) => {
    if (record.state === "closed" || record.state === "resolved" || record.closing?.withdrawn)
      return "closed";
    if (record.state === "answered" || record.answer != null || record.answeredAt != null)
      return "answered";
  };

  const answerUnlocked = Effect.fn("DecisionInbox.answer")(function* (
    request: DecisionInboxAnswerRequest,
    principal?: EnvironmentSessionPrincipalShape,
    sideChat?: SideChatAnswer,
  ) {
    const source = yield* loadAnswer(request);
    const { itemId, threadId } = request;
    const recovered =
      source.kind === "remote" ? recoverRemoteAnswer(source.record, request) : undefined;
    if (sideChat && source.kind === "remote") {
      const { record } = source;
      if (!boundTo(record, sideChat)) return yield* new DecisionChatError({ reason: "thread" });
      const state = terminalState(record);
      if (state === "closed")
        return yield* new DecisionInboxItemClosedError({ itemId, status: "resolved" });
      if (state === "answered") {
        const existing = yield* ownsAnswer(record, sideChat);
        if (
          !recovered ||
          recovered === "undone" ||
          record.state !== "answered" ||
          record.contentDigest !== sideChat.contentDigest ||
          existing?.said.messageId !== sideChat.messageId ||
          existing.said.delegated !== sideChat.delegated
        )
          return yield* new DecisionInboxItemClosedError({ itemId, status: "answered" });
      } else if (
        recovered ||
        record.closing != null ||
        (record.state !== "open" && record.state !== "snoozed")
      ) {
        return yield* new DecisionInboxStaleError({ itemId });
      }
    }
    if (
      sideChat &&
      (source.kind !== "remote" ||
        !source.client.isSideChatConfigured() ||
        !(yield* source.client.sideChatEnabled("sideChatAnswers")))
    ) {
      if (recovered && recovered !== "undone")
        return yield* new DecisionInboxItemClosedError({ itemId, status: "answered" });
      return yield* new DecisionChatError({ reason: "answer_disabled" });
    }
    if (source.kind === "replay") {
      const { entry } = source;
      return {
        ok: true,
        itemId,
        recordedAt: entry.recordedAt,
        receiptId: entry.receiptId,
        settlement: entry.settlement ?? "recorded",
        ...(entry.payload.specificsHash === undefined
          ? {}
          : { specificsHash: entry.payload.specificsHash }),
      };
    }
    const { item } = source;
    const { chat, choicesHash, contentDigest } = yield* validateTerms(
      item,
      request,
      source.kind === "remote" ? source.record.contentDigest : undefined,
    );

    const key = decisionItemKey(item);
    const version = item.cardRevision === undefined ? contentDigest : String(item.cardRevision);
    const signature = yield* sha256(canonicalAnswerSignature(request));
    if (sideChat && source.kind === "remote") {
      const { record } = source;
      if (record.guard != null || item.guard)
        return yield* new DecisionChatError({ reason: "guarded" });
      if (record.need !== "decision" || item.choices.length === 0)
        return yield* new DecisionChatError({ reason: "ineligible_answer" });
      const ids = yield* chatIds(sideChat.threadId, sideChat.messageId);
      if (
        !record.contentDigest ||
        record.contentDigest !== sideChat.contentDigest ||
        (record.receipts != null && !Array.isArray(record.receipts)) ||
        (!recovered && (yield* alreadyUsed(record, sideChat.messageId, ids)))
      ) {
        return yield* new DecisionInboxStaleError({ itemId });
      }
    }
    if (recovered === "undone") {
      return yield* new DecisionInboxItemClosedError({ itemId, status: "answered" });
    }
    const previous =
      sideChat && recovered
        ? undefined
        : Option.getOrUndefined(yield* Cache.getSuccess(accepted, key));
    if (previous && previous.submissionKey === request.submissionKey) {
      if (sideChat || previous.version !== version || previous.signature !== signature) {
        return yield* new DecisionInboxStaleError({ itemId });
      }
      return previous.response;
    }
    if (
      previous?.version === version ||
      (!recovered && (item.status === "answered" || item.status === "resolved"))
    ) {
      return yield* new DecisionInboxItemClosedError({
        itemId,
        status: item.status === "resolved" ? "resolved" : "answered",
      });
    }
    const problem = answerProblem(item, request);
    if (problem !== null) return yield* new DecisionInboxAnswerInvalidError({ itemId, problem });
    const guard = item.guard;
    const specificsHash = guard && hashDecisionSpecifics(guard.specifics);
    if (specificsHash === null)
      return yield* new DecisionInboxGuardError({ itemId, problem: "unhashable" });
    if (guard && request.specificsHash !== specificsHash) {
      return yield* new DecisionInboxGuardError({
        itemId,
        problem: request.specificsHash ? "mismatch" : "missing",
      });
    }
    const canonicalAnswerText = formatDecisionAnswerText(item, request);
    const payload = { ...request, text: request.text?.trim() ? request.text : canonicalAnswerText };
    const prepareGuardedReceipt = (receiptId: string) =>
      guard && specificsHash !== undefined
        ? recordGuardedReceipt({
            item,
            guardClass: guard.class,
            answerText: canonicalAnswerText,
            specificsHash,
            receiptId,
          })
        : Effect.undefined;
    let receipt: Receipt & { submissionKey?: string; undoUntil?: string };
    if (recovered) {
      receipt = recovered;
    } else if (source.kind === "remote") {
      const receiptId = sideChat
        ? (yield* chatIds(sideChat.threadId, sideChat.messageId)).receiptId
        : yield* generateReceiptId("answer");
      const t3MessageId = yield* prepareGuardedReceipt(receiptId);
      let saidInChat: SaidInChat | undefined;
      if (sideChat) {
        const { threadId, messageId, delegated } = sideChat;
        const reversible = item.reversible?.value;
        // Re-read after the remote lookup, under the same mutation lock as every other answer.
        const current = yield* readChat(threadId, item).pipe(Effect.orElseSucceed(() => undefined));
        if (
          current?.itemId !== itemId ||
          current.project !== item.project ||
          current.latest?.messageId !== messageId ||
          !currentSideChatTerms(
            item,
            source.record,
            current.latest,
            reversible === true ? "write" : "acknowledge",
          ) ||
          !request.submissionKey ||
          !(yield* matchesRead(
            request.submissionKey,
            current.latest.words,
            reversible === true ? undefined : source,
          )) ||
          chatNote(current.latest.words, delegated) !== request.note
        ) {
          return yield* new DecisionInboxStaleError({ itemId });
        }
        if (!matchesSideChatChoice(item, request.values, current.latest.words.trim(), delegated))
          return yield* new DecisionChatError({ reason: "unclear_answer" });
        if (reversible === false) return yield* new DecisionChatError({ reason: "permanent" });
        if (reversible !== true)
          return yield* new DecisionChatError({
            reason: "not_undoable",
            choiceLabel: sideChatChoiceLabel(item, request.values),
          });
        saidInChat = { threadId, messageId, delegated };
      }
      const submit = source.client.submitDecision({
        record: source.record,
        request: payload,
        receiptId,
        submissionKey: request.submissionKey ?? receiptId,
        ...(t3MessageId === undefined ? {} : { t3MessageId }),
        ...(saidInChat === undefined ? {} : { saidInChat }),
        ...(specificsHash === undefined
          ? {}
          : { guardSeen: source.record.specificsHash ?? specificsHash }),
      });
      receipt = yield* submit.pipe(
        Effect.catchTags({
          DecisionInboxUnavailableError: Effect.fnUntraced(function* (cause) {
            if (!sideChat || cause.reason === "command_refused") return yield* cause;
            // A dropped reply can follow a committed write. Read once without resubmitting.
            const saved = yield* source.client
              .getDecision("answer", itemId, item.project)
              .pipe(Effect.orElseSucceed(() => undefined));
            if (
              saved?.record.id === itemId &&
              saved.record.ownerDesk === item.project &&
              saved.record.contentDigest === sideChat.contentDigest &&
              saved.record.state === "answered"
            ) {
              const own = yield* ownsAnswer(saved.record, sideChat);
              const result = recoverRemoteAnswer(saved.record, payload);
              if (
                result &&
                result !== "undone" &&
                own?.said.messageId === sideChat.messageId &&
                own.said.delegated === sideChat.delegated
              )
                return result;
            }
            return yield* new DecisionInboxUnavailableError({
              operation: "answer",
              reason: "answer_unconfirmed",
              cause,
            });
          }),
        }),
      );
    } else {
      receipt = yield* source.backend.recordAnswer({
        item,
        ...(source.seed === undefined ? {} : { seed: source.seed }),
        prepareGuardedReceipt,
        payload,
      });
    }

    const response = {
      ok: true,
      itemId,
      ...receipt,
      ...(specificsHash === undefined ? {} : { specificsHash }),
    };
    const submissionKey =
      request.submissionKey ?? receipt.submissionKey ?? receipt.receiptId ?? signature;
    yield* Cache.set(accepted, key, { version, signature, submissionKey, response });
    if (sideChat) yield* Cache.set(usedMessages, messageKey(itemId, sideChat.messageId), undefined);
    // A local shell can mint a pairing code and pose as a device. Device type and proof key make that auditable.
    if (principal) {
      yield* Effect.logInfo("decision inbox answer accepted", {
        subject: principal.subject,
        method: principal.method,
        deviceType: principal.deviceType ?? "unknown",
        ...(principal.proofKeyThumbprint === undefined
          ? {}
          : { proofKeyThumbprint: principal.proofKeyThumbprint }),
        sessionIdHash: yield* sha256(principal.sessionId),
        path: chat ? "chat" : "inbox",
        ...(chat ? { threadId: chat.threadId } : {}),
        project: item.project,
        itemId,
        ...(item.cardRevision === undefined ? {} : { cardRevision: item.cardRevision }),
        choicesHash,
        contentDigest,
        specificsHash: specificsHash ?? null,
        stepUp: false,
      });
    }
    yield* refreshAndPublish().pipe(Effect.ignore);
    if (chat) {
      const id = yield* submissionId(key, submissionKey);
      const until = receipt.undoUntil === undefined ? 0 : Date.parse(receipt.undoUntil);
      const delay = Math.max(0, until - (yield* Clock.currentTimeMillis));
      const send = chat.threads
        .sendToThread({
          projectId: chat.projectId,
          threadId: chat.threadId,
          commandId: CommandId.make(`decision-inbox-echo:${id}`),
          messageId: MessageId.make(`decision-inbox-answer:${id}`),
          text: canonicalAnswerText,
          attachments: [],
          mode: "card",
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.retry({
            times: 1,
            while: (error) =>
              error._tag === "ThreadManagementProjectionLoadError" ||
              error._tag === "ThreadManagementDurableRunProjectionError",
          }),
          Effect.asVoid,
          Effect.catch(() => Effect.logWarning("decision inbox echo failed", { threadId, itemId })),
        );
      yield* FiberMap.run(
        echoes,
        id,
        delay > 0
          ? Effect.sleep(delay).pipe(
              Effect.andThen(mutationLock.withPermits(1)(Effect.void)),
              Effect.andThen(send),
            )
          : send,
        { onlyIfMissing: true },
      );
    }
    if (!sideChat) return response;
    return { ...response, recordedChoice: sideChatChoiceLabel(item, request.values) };
  });
  const answer: DecisionInbox["Service"]["answer"] = (request, principal) =>
    mutationLock.withPermits(1)(answerUnlocked(request, principal));

  const validateFutureTime = Effect.fnUntraced(function* (itemId: string, rawTime: string) {
    const iso = readIsoTime(rawTime);
    const nowMs = yield* Clock.currentTimeMillis;
    if (iso === undefined || Date.parse(iso) <= nowMs) {
      return yield* new DecisionInboxDeferInvalidError({ itemId });
    }
    return iso;
  });

  const deferUnlocked = Effect.fnUntraced(function* (request: DecisionInboxDeferRequest) {
    const remote = resolveRemoteClient();
    if (remote._tag === "invalid") {
      return yield* new DecisionInboxUnavailableError({
        operation: "defer",
        reason: "command_refused",
      });
    }
    if (remote._tag === "configured") {
      const until =
        request.until === undefined
          ? undefined
          : yield* validateFutureTime(request.itemId, request.until);
      const { recordedAt } = yield* remote.client.snoozeDecision({
        itemId: request.itemId,
        project: request.project,
        ...(until === undefined ? {} : { until }),
      });
      yield* refreshAndPublish().pipe(Effect.ignore);
      return { ok: true, itemId: request.itemId, status: "deferred" as const, recordedAt };
    }
    const { backend, item } = yield* loadWaitingItem("defer", request);
    const { itemId, project } = item;
    const until =
      request.until === undefined ? undefined : yield* validateFutureTime(itemId, request.until);
    const { recordedAt } = yield* backend.recordDefer({
      itemId,
      project,
      ...(until === undefined ? {} : { until }),
    });
    yield* refreshAndPublish().pipe(Effect.ignore);
    return { ok: true, itemId, status: "deferred" as const, recordedAt };
  });

  const defer = Effect.fn("DecisionInbox.defer")(
    (request: DecisionInboxDeferRequest) => deferUnlocked(request),
    mutationLock.withPermits(1),
  );

  const undoUnlocked = Effect.fn("DecisionInbox.undo")(function* (
    request: DecisionInboxUndoRequest,
  ) {
    const remote = resolveRemoteClient();
    if (remote._tag === "invalid") {
      return yield* new DecisionInboxUnavailableError({
        operation: "undo",
        reason: "command_refused",
      });
    }
    if (remote._tag === "configured") {
      const { recordedAt } = yield* remote.client.undoDecision(request);
      const key = decisionItemKey(request);
      yield* FiberMap.remove(echoes, yield* submissionId(key, request.submissionKey));
      yield* Cache.invalidate(accepted, key);
      yield* refreshAndPublish().pipe(Effect.ignore);
      return { ok: true, itemId: request.itemId, status: "open" as const, recordedAt };
    }
    const backend = configuredBackend();
    if (backend === null) return yield* new DecisionInboxNotConfiguredError();
    return yield* new DecisionInboxUndoUnsupportedError({ itemId: request.itemId });
  });
  const undo = (request: DecisionInboxUndoRequest) =>
    mutationLock.withPermits(1)(undoUnlocked(request));

  const sleep = Effect.fn("DecisionInbox.sleep")(function* (request: DecisionInboxSleepRequest) {
    const wakeBy =
      request.wakeBy === undefined
        ? undefined
        : yield* validateFutureTime(request.itemId, request.wakeBy);
    const remote = resolveRemoteClient();
    if (remote._tag === "invalid") {
      return yield* new DecisionInboxUnavailableError({
        operation: "sleep",
        reason: "command_refused",
      });
    }
    if (remote._tag === "configured") {
      const result = yield* remote.client.sleepForInvestigation({
        ...request,
        ...(wakeBy === undefined ? {} : { wakeBy }),
      });
      yield* refreshAndPublish().pipe(Effect.ignore);
      return {
        ok: true,
        itemId: request.itemId,
        status: "deferred" as const,
        recordedAt: result.recordedAt,
        ...(result.snoozedUntil === undefined ? {} : { snoozedUntil: result.snoozedUntil }),
      };
    }
    const deferred = yield* deferUnlocked({
      itemId: request.itemId,
      project: request.project,
      ...(wakeBy === undefined ? {} : { until: wakeBy }),
    });
    return {
      ok: deferred.ok,
      itemId: deferred.itemId,
      status: deferred.status,
      recordedAt: deferred.recordedAt,
      ...(wakeBy === undefined ? {} : { snoozedUntil: wakeBy }),
    };
  }, mutationLock.withPermits(1));

  const isRemoteSideChatConfigured = () => {
    const remote = resolveRemoteClient();
    return remote._tag === "configured" && remote.client.isSideChatConfigured();
  };

  const requireRemoteSideChat = Effect.fnUntraced(function* () {
    const remote = resolveRemoteClient();
    if (remote._tag !== "configured" || !remote.client.isSideChatConfigured()) {
      return yield* new DecisionInboxSideChatError({ code: "not_configured" });
    }
    return remote.client;
  });

  const invalidChat = (cause?: unknown) =>
    new DecisionInboxSideChatError({ code: "invalid_request", cause });
  const chatNote = (words: string, delegated: boolean) =>
    delegated ? words.trim() + "\n\nThe side chat picked this." : words.trim();

  type Chat = NonNullable<ReturnType<typeof readSideChatMessages>>;
  const boundCard = Effect.fn("DecisionInbox.boundCard")(function* (
    scope: SideChatScope,
    attached?: Chat,
  ) {
    const client = yield* requireRemoteSideChat();
    const chat = attached ?? (yield* readChat(scope.threadId));
    if (!chat) return yield* new DecisionInboxSideChatError({ code: "unbound_thread" });
    const { record, item } = yield* client
      .getDecision("list", chat.itemId, chat.project)
      .pipe(
        Effect.mapError((cause) => new DecisionInboxSideChatError({ code: "unavailable", cause })),
      );
    if (record.id !== chat.itemId || record.ownerDesk !== chat.project || !boundTo(record, scope)) {
      return yield* new DecisionInboxSideChatError({ code: "decision_mismatch" });
    }
    return { client, record, item };
  });

  // A refused retry says nothing about an earlier write whose reply was lost.
  const submitInChat = Effect.fnUntraced(function* (
    scope: SideChatScope,
    submit: (chat: Chat) => Effect.Effect<{ readonly message: string }, DecisionInboxSideChatError>,
  ) {
    const chat = yield* readChat(scope.threadId).pipe(
      Effect.filterOrFail(
        (attached): attached is Chat => attached !== undefined,
        () => new DecisionInboxSideChatError({ code: "unbound_thread" }),
      ),
      Effect.mapError((cause) =>
        unconfirmed.values().some((pending) => pending.threadId === scope.threadId)
          ? new DecisionInboxSideChatError({ code: "outcome_unknown", cause })
          : cause,
      ),
    );
    const key = decisionItemKey(chat);
    const receipt = yield* submit(chat).pipe(
      Effect.mapError((cause) => {
        if (cause.code === "outcome_unknown")
          unconfirmed.set(key, { threadId: scope.threadId, sequence: ++sequence });
        else if (unconfirmed.has(key))
          return new DecisionInboxSideChatError({ code: "outcome_unknown", cause });
        return cause;
      }),
    );
    unconfirmed.delete(key);
    return receipt;
  }, mutationLock.withPermits(1));

  const sideChatGetDecision: DecisionInbox["Service"]["sideChatGetDecision"] = Effect.fn(
    "DecisionInbox.sideChatGetDecision",
  )(function* (input) {
    const client = yield* requireRemoteSideChat();
    const started = sequence;
    // A cold inbox list omits answered cards. Recover their retained link from the local attachment.
    const { item: decision, record } = yield* client.sideChatGetDecision(input).pipe(
      Effect.catchTags({
        DecisionInboxSideChatError: (error) =>
          error.code === "unbound_thread"
            ? boundCard(input).pipe(Effect.mapError(() => error))
            : Effect.fail(error),
      }),
    );
    if (
      (input.decisionId !== undefined && input.decisionId !== decision.itemId) ||
      decision.sideChatRef?.threadId !== input.threadId ||
      decision.sideChatRef.environmentId !== input.environmentId
    ) {
      return yield* new DecisionInboxSideChatError({ code: "decision_mismatch" });
    }
    const chat = yield* readChat(input.threadId, decision).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    // A non-undoable pick can be acknowledged directly from Get, without a subsequent submit.
    const needsGuidance =
      isNonUndoableDecision(decision) &&
      record.need === "decision" &&
      !terminalState(record) &&
      !record.closing &&
      (yield* client.sideChatEnabled("sideChatAnswers"));
    const latest =
      chat?.itemId === decision.itemId &&
      chat.project === decision.project &&
      chat.latest &&
      (!needsGuidance || currentSideChatTerms(decision, record, chat.latest, "acknowledge"))
        ? chat.latest
        : undefined;
    let used = false;
    if (latest) {
      const ids = yield* chatIds(input.threadId, latest.messageId);
      used = needsGuidance && (yield* alreadyUsed(record, latest.messageId, ids));
      yield* Cache.set(readWords, ids.submissionKey, {
        hash: yield* sha256(latest.words),
        card: decisionItemKey(decision),
        revision: decision.cardRevision,
        digest: decision.contentDigest,
        contentChangedAt: record.contentChangedAt,
      });
    }
    const pending = unconfirmed.has(decisionItemKey(decision));
    settleRead(decision, started);
    return {
      decision,
      contentDigest: decision.contentDigest ?? hashDecisionContent(decision),
      ...(needsGuidance && !used && !pending
        ? { answerGuidance: nonUndoableAnswerGuidance(decision, latest?.words) }
        : {}),
      ...(latest ? { messageId: latest.messageId, words: latest.words } : {}),
    };
  });

  const sideChatAnswer: DecisionInbox["Service"]["sideChatAnswer"] = Effect.fn(
    "DecisionInbox.sideChatAnswer",
  )(function* (input) {
    return yield* submitInChat(input, (chat) => answerInChat(input, chat));
  });
  const answerInChat = Effect.fnUntraced(function* (input: SideChatAnswer, chat: Chat) {
    const openCard = Effect.fnUntraced(function* () {
      if (unconfirmed.has(decisionItemKey(chat)))
        return yield* new DecisionInboxSideChatError({ code: "outcome_unknown" });
      const { record, item } = yield* boundCard(input, chat);
      const state = terminalState(record);
      if (state) return yield* new DecisionInboxSideChatError({ code: state });
      return item;
    });
    // A bare agreement may name an option. Recheck it against the bound card before refusing.
    const latest = chat.latest ?? chat.latestFor(yield* openCard());
    const reject = Effect.fnUntraced(function* (
      refusal: NonNullable<DecisionInboxSideChatError["refusal"]>,
    ) {
      if (chat.latest) yield* openCard();
      return yield* new DecisionInboxSideChatError({ code: "invalid_request", refusal });
    });
    if (!latest || latest.messageId !== input.messageId)
      return yield* reject(latest ? "stale_answer" : "missing_answer");
    if (Object.hasOwn(input.rows ?? {}, "choice")) return yield* reject("invalid_answer");
    const note = chatNote(latest.words, input.delegated);
    if (note.length > SIDE_CHAT_ANSWER_LIMIT) return yield* reject("long_answer");
    const values = {
      ...input.rows,
      ...(input.choice === undefined ? {} : { choice: input.choice }),
    };
    const { submissionKey } = yield* chatIds(input.threadId, input.messageId);
    const receipt = yield* answerUnlocked(
      {
        project: chat.project,
        itemId: chat.itemId,
        submissionKey,
        values,
        note,
        contentDigest: input.contentDigest,
      },
      undefined,
      input,
    ).pipe(
      Effect.mapError((cause) => {
        const refused = (
          refusal: NonNullable<DecisionInboxSideChatError["refusal"]>,
          choiceLabel?: string,
        ) =>
          new DecisionInboxSideChatError({ code: "invalid_request", refusal, choiceLabel, cause });
        switch (cause._tag) {
          case "DecisionChatError":
            return cause.reason === "thread"
              ? new DecisionInboxSideChatError({ code: "decision_mismatch", cause })
              : refused(cause.reason, cause.choiceLabel);
          case "DecisionInboxGuardError":
            return refused("guarded");
          case "DecisionInboxAnswerInvalidError":
            return refused(cause.problem === "incomplete" ? "incomplete_answer" : "invalid_answer");
          case "DecisionInboxStaleError":
            return refused("stale_answer");
          case "DecisionInboxItemClosedError":
            return new DecisionInboxSideChatError({
              code: cause.status === "answered" ? "answered" : "closed",
              cause,
            });
          case "DecisionInboxItemNotFoundError":
            return new DecisionInboxSideChatError({ code: "not_found", cause });
          case "DecisionInboxNotConfiguredError":
            return new DecisionInboxSideChatError({ code: "not_configured", cause });
          case "DecisionInboxUnavailableError":
            if (cause.reason === "command_refused") return refused("answer_denied");
            return new DecisionInboxSideChatError({
              code: cause.reason === "answer_unconfirmed" ? "outcome_unknown" : "unavailable",
              cause,
            });
        }
      }),
    );
    if (!("recordedChoice" in receipt))
      return yield* new DecisionInboxSideChatError({ code: "outcome_unknown" });
    return { message: "Recorded: " + receipt.recordedChoice };
  });

  const editInChat = Effect.fn("DecisionInbox.editInChat")(function* (
    input: SideChatEdit,
    attached: Chat,
    patch: SideChatEditPatch | undefined,
  ) {
    const { client, record, item } = yield* boundCard(input, attached);
    const { threadId, messageId, contentDigest } = input;
    const { cardRevision, contentChangedAt } = record;
    const refuse = (refusal: NonNullable<DecisionInboxSideChatError["refusal"]>) =>
      new DecisionInboxSideChatError({ code: "invalid_request", refusal });
    const unknown = () => new DecisionInboxSideChatError({ code: "outcome_unknown" });
    const receipt = (saved: RemoteCardRecord, recovered: boolean) => {
      if (
        saved.id !== record.id ||
        saved.ownerDesk !== record.ownerDesk ||
        !boundTo(saved, input) ||
        !Array.isArray(saved.personEdits)
      )
        return;
      const entry = saved.personEdits.find((edit) => edit?.saidInChat?.messageId === messageId);
      if (entry?.saidInChat.threadId !== threadId || entry.saidInChat.delegated !== false) return;
      return sideChatEditReceipt(
        entry,
        mapRemoteReversible(saved.reversible)?.value === true,
        recovered,
      );
    };
    // A retry may carry different wording and the original revision.
    if (
      Array.isArray(record.personEdits) &&
      record.personEdits.some((edit) => edit?.saidInChat?.messageId === messageId)
    ) {
      const saved = receipt(record, true);
      if (!saved) return yield* unknown();
      return saved;
    }
    const state = terminalState(record);
    if (state) return yield* new DecisionInboxSideChatError({ code: state });
    if ((record.state !== "open" && record.state !== "snoozed") || record.closing != null)
      return yield* new DecisionInboxSideChatError({ code: "closed" });
    if (record.guard != null) return yield* refuse("edit_guarded");
    if (record.need !== "decision") return yield* refuse("edit_kind");
    if (!(yield* client.sideChatEnabled("sideChatEdits"))) return yield* refuse("edit_disabled");
    const chat = yield* readChat(threadId, item);
    if (
      chat?.itemId !== record.id ||
      chat.project !== record.ownerDesk ||
      chat.latest?.messageId !== messageId ||
      !chat.latest.paired
    )
      return yield* refuse("edit_sender");
    const { latest } = chat;
    const note = latest.words;
    if (latest.opening && (item.body.length > 2000 || (record.body?.length ?? 0) > 2000))
      return yield* refuse("edit_long_body");
    const ids = yield* chatIds(threadId, messageId);
    if (
      typeof cardRevision !== "number" ||
      !Number.isSafeInteger(cardRevision) ||
      cardRevision < 0 ||
      typeof contentChangedAt !== "number" ||
      latest.receivedAt <= contentChangedAt ||
      record.contentDigest !== contentDigest ||
      !currentSideChatTerms(item, record, latest) ||
      !(yield* matchesRead(ids.submissionKey, note, { item, record })) ||
      (yield* alreadyUsed(record, messageId, ids))
    )
      return yield* refuse("edit_stale");
    if (note.length > 4000) return yield* refuse("invalid_edit");
    if (mixedSideChatEdit(note, item)) return yield* refuse("edit_mixed");
    const request = {
      target: record.id,
      threadId,
      messageId,
      contentDigest,
      cardRevision,
      contentChangedAt,
      receiptId: ids.receiptId,
      note,
    };
    let write;
    if (patch !== undefined) {
      if (patch.why !== undefined && record.why != null && typeof record.why !== "string")
        return yield* refuse("invalid_edit");
      if (patch.why !== undefined && (record.why ?? "").trim() !== (item.why ?? "").trim())
        return yield* refuse("edit_extra_body");
      if (
        (patch.dropChoice !== undefined && record.rows != null) ||
        (patch.facts !== undefined && !sameEditFacts(record.facts, item.facts)) ||
        !matchesSideChatEdit(item, patch, note)
      )
        return yield* refuse("invalid_edit");
      write = client.editDecision({ ...request, patch });
    } else {
      const edit = newestOpenEdit(record.personEdits ?? []);
      if (!matchesSideChatTakeBackEdit(note, edit)) return yield* refuse("unclear_take_back");
      if (!edit) return yield* refuse("edit_missing");
      if (!edit.saidInChat.messageId || edit.saidInChat.threadId !== threadId)
        return yield* refuse("invalid_edit");
      write = client.takeBackEdit({ ...request, editMessageId: edit.saidInChat.messageId });
    }
    const result = yield* write.pipe(
      Effect.map((saved) => receipt(saved, false)),
      Effect.filterOrFail((result) => result !== undefined, unknown),
      Effect.catchTags({
        DecisionInboxSideChatError: Effect.fnUntraced(function* (error) {
          if (
            error.code !== "outcome_unknown" &&
            error.code !== "edit_conflict" &&
            error.code !== "closed" &&
            error.code !== "answered"
          )
            return yield* error;
          const saved = yield* boundCard(input, attached).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          if (!saved) return yield* unknown();
          const recovered = receipt(saved.record, true);
          if (
            patch === undefined &&
            error.code === "edit_conflict" &&
            !saved.record.personEdits?.some((edit) => edit?.saidInChat?.messageId === messageId)
          )
            return yield* refuse("take_back_changed");
          if (!recovered) return yield* error;
          return recovered;
        }),
      }),
    );
    yield* Cache.set(usedMessages, messageKey(record.id, messageId), undefined);
    yield* refreshAndPublish().pipe(Effect.ignore);
    return result;
  });

  const sideChatEdit: DecisionInbox["Service"]["sideChatEdit"] = (input) =>
    submitInChat(input, (chat) => editInChat(input, chat, input.patch));
  const sideChatTakeBackEdit: DecisionInbox["Service"]["sideChatTakeBackEdit"] = (input) =>
    submitInChat(input, (chat) => editInChat(input, chat, undefined));

  const sideChatClose: DecisionInbox["Service"]["sideChatClose"] = Effect.fn(
    "DecisionInbox.sideChatClose",
  )(function* (input) {
    return yield* submitInChat(input, (chat) => closeInChat(input, chat));
  });
  const closeInChat = Effect.fnUntraced(function* (
    input: Parameters<DecisionInbox["Service"]["sideChatClose"]>[0],
    attached: Chat,
  ) {
    const { client, record, item } = yield* boundCard(input, attached);
    const state = terminalState(record);
    if (state && record.state !== "closed")
      return yield* new DecisionInboxSideChatError({ code: state });
    if (!(yield* client.sideChatEnabled("sideChatClose")))
      return yield* new DecisionInboxSideChatError({ code: "close_disabled" });
    const { threadId, messageId } = input;
    const { cardRevision } = record;
    if (
      (record.state !== "open" && record.state !== "snoozed" && record.state !== "closed") ||
      typeof cardRevision !== "number" ||
      !Number.isSafeInteger(cardRevision) ||
      cardRevision < 0
    )
      return yield* invalidChat();

    const ids = yield* chatIds(threadId, messageId);
    // The service hashes the card ID and write key into personNotes[].noteId.
    const noteId = yield* encodeJson([record.id, ids.closeKey]).pipe(
      Effect.mapError(invalidChat),
      Effect.flatMap(sha256),
    );
    const chat = yield* readChat(threadId, item);
    if (
      chat?.itemId !== record.id ||
      chat.project !== record.ownerDesk ||
      chat.latest?.messageId !== messageId ||
      !chat.latest.paired
    )
      return yield* invalidChat();
    if (
      record.contentDigest !== input.contentDigest ||
      !currentSideChatTerms(item, record, chat.latest)
    )
      return yield* new DecisionInboxSideChatError({ code: "stale_read" });
    const body = chat.latest.words;
    if (body.length < 1 || body.length > 4000) return yield* invalidChat();
    if (!isSideChatCloseRequest(body, item, { followUp: !chat.latest.opening }))
      return yield* new DecisionInboxSideChatError({ code: "unclear_close" });

    const matches = (saved: RemoteCardRecord) =>
      saved.id === record.id &&
      saved.ownerDesk === record.ownerDesk &&
      boundTo(saved, input) &&
      saved.cardRevision === cardRevision &&
      saved.contentDigest === input.contentDigest &&
      saved.state === "closed" &&
      saved.answer == null &&
      saved.answeredAt == null &&
      saved.closing?.withdrawn === true &&
      saved.closing.quote === body &&
      Array.isArray(saved.personNotes) &&
      saved.personNotes.some(
        (note) =>
          note?.withdrawn === true &&
          note.noteId === noteId &&
          note.receiptId === ids.closeReceiptId &&
          note.cardRevision === cardRevision &&
          note.body === body &&
          note.saidInChat?.threadId === threadId &&
          note.saidInChat.messageId === messageId &&
          note.saidInChat.delegated === false,
      );
    const key = messageKey(record.id, messageId);
    const receipt = { message: "Closed without approval. Nothing was sent, paid, or signed." };
    if (record.state === "closed") {
      if (!matches(record)) return yield* new DecisionInboxSideChatError({ code: "closed" });
      yield* Cache.set(usedMessages, key, undefined);
      return receipt;
    }
    if (record.closing != null || (yield* alreadyUsed(record, messageId, ids)))
      return yield* new DecisionInboxSideChatError({ code: "close_conflict" });
    if (!(yield* matchesRead(ids.submissionKey, body, { item, record })))
      return yield* new DecisionInboxSideChatError({ code: "stale_read" });

    yield* client
      .closeDecision({
        target: record.id,
        body,
        cardRevision,
        ...(typeof record.contentChangedAt === "number"
          ? { contentChangedAt: record.contentChangedAt }
          : {}),
        idempotencyKey: ids.closeKey,
        receiptId: ids.closeReceiptId,
        threadId,
        messageId,
      })
      .pipe(
        Effect.filterOrFail(
          matches,
          () => new DecisionInboxSideChatError({ code: "outcome_unknown" }),
        ),
        Effect.catchTags({
          DecisionInboxSideChatError: Effect.fnUntraced(function* (error) {
            if (error.code !== "outcome_unknown" && error.code !== "closed") return yield* error;
            // A concurrent close or lost reply needs one authoritative read, never a second POST.
            const saved = yield* client
              .getDecision("list", record.id, record.ownerDesk)
              .pipe(Effect.orElseSucceed(() => undefined));
            if (!saved || !matches(saved.record)) return yield* error;
            return saved.record;
          }),
        }),
      );
    yield* Cache.set(usedMessages, key, undefined);
    yield* refreshAndPublish().pipe(Effect.ignore);
    return receipt;
  });

  const sideChatAnnotateDecision: DecisionInbox["Service"]["sideChatAnnotateDecision"] = Effect.fn(
    "DecisionInbox.sideChatAnnotateDecision",
  )(function* (input) {
    const client = yield* requireRemoteSideChat();
    const result = yield* client.sideChatAnnotateDecision(input);
    yield* publishLock.withPermits(1)(publishCachedRemote(client));
    return result;
  });

  const sideChatUndo: DecisionInbox["Service"]["sideChatUndo"] = Effect.fn(
    "DecisionInbox.sideChatUndo",
  )(function* (input) {
    const { record, item } = yield* boundCard(input);
    const chat = yield* readChat(input.threadId, item);
    if (
      chat?.itemId !== item.itemId ||
      chat.project !== item.project ||
      chat.latest?.messageId !== input.messageId ||
      chat.latest.words.length > 4000 ||
      isSideChatQuestion(chat.latest.words)
    )
      return yield* invalidChat();
    const words = chat.latest.words;
    const undoKey = (yield* chatIds(input.threadId, input.messageId)).submissionKey;
    // The remote receipt identifies the original answer, not the message that undid it.
    const retryKey = "undo:" + messageKey(record.id, undoKey);
    if (
      namesSideChatEdit(
        words,
        item.status !== "answered" &&
          !!record.personEdits?.length &&
          !(yield* Cache.has(usedMessages, retryKey)),
      )
    )
      return yield* invalidChat();
    const own = yield* ownsAnswer(record, input);
    const earlier = chat.earlierMessageIds();
    if (!own) {
      if (record.answer == null && Array.isArray(record.receipts)) {
        const undone = new Set(
          record.receipts
            .filter((receipt) => receipt?.undone === true || receipt?.undoneAt != null)
            .map((receipt) => receipt.submissionKey),
        );
        if (undone.size) {
          for (const id of earlier) {
            if (undone.has((yield* chatIds(input.threadId, id)).submissionKey))
              return { message: "Undone." };
          }
        }
      }
      return yield* invalidChat();
    }
    if (!earlier.some((id) => id === own.said.messageId) || !(yield* matchesRead(undoKey, words)))
      return yield* invalidChat();
    return yield* undoUnlocked({
      project: item.project,
      itemId: item.itemId,
      submissionKey: own.submissionKey,
    }).pipe(
      Effect.tap(() => Cache.set(usedMessages, retryKey, undefined)),
      Effect.as({ message: "Undone." }),
      Effect.catchTags({
        DecisionInboxUndoTooLateError: () =>
          sideChatAnnotateDecision({
            threadId: input.threadId,
            decisionId: item.itemId,
            body: words,
            idempotencyKey: undoKey + ":late",
          }).pipe(
            Effect.as({
              message: "Too late to undo. Your words were added to the card as a note.",
            }),
            Effect.orElseSucceed(() => ({
              message:
                "Too late to undo. The note could not be confirmed. Show the card with decision_show.",
            })),
          ),
      }),
      Effect.mapError(
        (cause) =>
          new DecisionInboxSideChatError({
            code:
              cause._tag === "DecisionInboxItemClosedError"
                ? "closed"
                : cause._tag === "DecisionInboxAnswerInvalidError"
                  ? "answer_changed"
                  : "unavailable",
            cause,
          }),
      ),
    );
  }, mutationLock.withPermits(1));

  const sideChatWakeDecision: DecisionInbox["Service"]["sideChatWakeDecision"] = Effect.fn(
    "DecisionInbox.sideChatWakeDecision",
  )(function* (input) {
    const client = yield* requireRemoteSideChat();
    const result = yield* client.sideChatWakeDecision(input).pipe(
      Effect.catchIf(
        (error) => error.code === "unbound_thread",
        () => boundCard(input).pipe(Effect.andThen(() => client.sideChatWakeDecision(input))),
      ),
      Effect.catchIf(
        (error) => error.code === "closed" && error.decisionId !== undefined,
        (error) =>
          Effect.succeed({
            ok: true as const,
            decisionId: error.decisionId!,
            message: "Card already answered or closed. No wake needed; summary was not saved.",
          }),
      ),
    );
    yield* publishLock.withPermits(1)(publishCachedRemote(client));
    return result;
  });

  return DecisionInbox.of({
    isConfigured,
    resolveWaiting,
    list,
    subscribe,
    answer,
    defer,
    undo,
    sleep,
    isRemoteSideChatConfigured,
    sideChatGetDecision,
    sideChatAnswer,
    sideChatClose,
    sideChatEdit,
    sideChatTakeBackEdit,
    sideChatUndo,
    sideChatAnnotateDecision,
    sideChatWakeDecision,
  });
});

export const layer = Layer.effect(DecisionInbox, make());

const failUnavailable = (error: DecisionInboxUnavailableError) =>
  failEnvironmentInternal("decision_inbox_unavailable", error, error.message);

const mutationErrorCases = {
  DecisionInboxUnavailableError: failUnavailable,
  DecisionInboxNotConfiguredError: () =>
    failEnvironmentInvalidRequest("decision_inbox_not_configured"),
  DecisionInboxItemNotFoundError: () => failEnvironmentNotFound("decision_not_found"),
  DecisionInboxItemClosedError: () => failEnvironmentInvalidRequest("decision_closed"),
};

const GUARD_REASONS = {
  missing: "decision_specifics_hash_required",
  mismatch: "decision_specifics_hash_mismatch",
  unhashable: "decision_specifics_unhashable",
} as const;

const requirePerson = Effect.fn("DecisionInbox.requirePerson")(function* () {
  const principal = yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
  if (!isPersonSession(principal)) {
    return yield* new EnvironmentHttpForbiddenError({
      message: "Decision answers and Undo require a person session.",
    });
  }
  return principal;
});

export const layerHttp = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "decisionInbox",
  Effect.fnUntraced(function* (handlers) {
    const decisionInbox = yield* DecisionInbox;
    return handlers
      .handle(
        "list",
        Effect.fn("environment.decisionInbox.list")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* decisionInbox
            .list()
            .pipe(Effect.catchTags({ DecisionInboxUnavailableError: failUnavailable }));
        }),
      )
      .handle(
        "answer",
        Effect.fn("environment.decisionInbox.answer")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          const principal = yield* requirePerson();
          return yield* decisionInbox.answer(args.payload, principal).pipe(
            Effect.catchTags({
              ...mutationErrorCases,
              DecisionInboxAnswerInvalidError: () =>
                failEnvironmentInvalidRequest("decision_answer_invalid"),
              DecisionChatError: (error) =>
                Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
              DecisionInboxGuardError: (error) =>
                failEnvironmentInvalidRequest(GUARD_REASONS[error.problem]),
              DecisionInboxStaleError: () =>
                failEnvironmentInvalidRequest("decision_specifics_hash_mismatch"),
            }),
          );
        }),
      )
      .handle(
        "defer",
        Effect.fn("environment.decisionInbox.defer")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          return yield* decisionInbox.defer(args.payload).pipe(
            Effect.catchTags({
              ...mutationErrorCases,
              DecisionInboxDeferInvalidError: () =>
                failEnvironmentInvalidRequest("decision_defer_invalid"),
            }),
          );
        }),
      )
      .handle(
        "undo",
        Effect.fn("environment.decisionInbox.undo")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requirePerson();
          return yield* decisionInbox.undo(args.payload).pipe(
            Effect.catchTags({
              ...mutationErrorCases,
              DecisionInboxUndoTooLateError: () =>
                failEnvironmentInvalidRequest("decision_undo_too_late"),
              DecisionInboxUndoUnsupportedError: () =>
                failEnvironmentInvalidRequest("decision_undo_unsupported"),
              DecisionInboxAnswerInvalidError: () =>
                failEnvironmentInvalidRequest("decision_answer_invalid"),
            }),
          );
        }),
      )
      .handle(
        "sleep",
        Effect.fn("environment.decisionInbox.sleep")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          return yield* decisionInbox.sleep(args.payload).pipe(
            Effect.catchTags({
              ...mutationErrorCases,
              DecisionInboxDeferInvalidError: () =>
                failEnvironmentInvalidRequest("decision_defer_invalid"),
            }),
          );
        }),
      );
  }),
);
