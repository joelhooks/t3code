// oxlint-disable-next-line effecttsgo/node-builtin-import -- parent directory watches need native filename filtering so atomic renames and null filenames are caught without stat churn
import * as NodeFS from "node:fs";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  DecisionInboxSettlement,
  DecisionInboxUnavailableError,
  EnvironmentHttpApi,
  MessageId,
  ThreadId,
  type DecisionInboxAnswerRequest,
  type DecisionInboxAnswerResponse,
  type DecisionInboxCounts,
  type DecisionInboxDeferRequest,
  type DecisionInboxDeferResponse,
  type DecisionInboxGuardClass,
  type DecisionInboxItem,
  type DecisionInboxListResponse,
  type DecisionInboxSettlement as DecisionInboxSettlementValue,
} from "@t3tools/contracts";
import {
  decisionInboxBucket,
  formatDecisionAnswerText,
  hashDecisionChoices,
  hashDecisionContent,
  hashDecisionSpecifics,
} from "@t3tools/shared/decisionInbox";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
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
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

export { DecisionInboxUnavailableError } from "@t3tools/contracts";

import {
  annotateEnvironmentRequest,
  failEnvironmentInternal,
  failEnvironmentInvalidRequest,
  failEnvironmentNotFound,
  requireEnvironmentScope,
} from "./auth/http.ts";
import {
  applyDecisionInboxLog,
  DecisionInboxLogEntry,
  decisionItemKey,
  findAnsweredDecisionEntry,
  findPendingDecisionEntry,
  normalizeDecisionInbox,
  readIsoTime,
  type DecisionInboxPendingLogEntry,
  type DecisionInboxSnapshot,
} from "./decisionInboxSource.ts";
import * as ThreadManagementService from "./orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "./processRunner.ts";

const COMMAND_ENV = "T3CODE_DECISION_INBOX_COMMAND";
const FILE_ENV = "T3CODE_DECISION_INBOX_FILE";
const ANSWERS_FILE_ENV = "T3CODE_DECISION_INBOX_ANSWERS_FILE";
const ANSWER_COMMAND_ENV = "T3CODE_DECISION_INBOX_ANSWER_COMMAND";
const HOME_THREAD_ID_ENV = "T3CODE_HOME_THREAD_ID";
const COMMAND_TIMEOUT = "15 seconds";
const ITEMS_MAX_BYTES = 4 * 1024 * 1024;
const ANSWERS_MAX_BYTES = 32 * 1024 * 1024;
const WATCH_DEBOUNCE_MS = 150;

const EMPTY_DECISION_INBOX: DecisionInboxListResponse = {
  items: [],
  counts: { now: 0, today: 0, later: 0, total: 0 },
  observedAt: null,
  source: null,
};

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

export class DecisionInboxNotConfiguredError extends Schema.TaggedError<DecisionInboxNotConfiguredError>()(
  "DecisionInboxNotConfiguredError",
  {},
) {
  override get message(): string {
    return `No decision inbox is configured. Set ${COMMAND_ENV} or ${FILE_ENV}.`;
  }
}

export class DecisionInboxItemNotFoundError extends Schema.TaggedError<DecisionInboxItemNotFoundError>()(
  "DecisionInboxItemNotFoundError",
  { project: Schema.String, itemId: Schema.String },
) {
  override get message(): string {
    return `Decision ${this.itemId} is not in the inbox for ${this.project}.`;
  }
}

export class DecisionInboxItemClosedError extends Schema.TaggedError<DecisionInboxItemClosedError>()(
  "DecisionInboxItemClosedError",
  { itemId: Schema.String, status: Schema.Literals(["answered", "resolved"]) },
) {
  override get message(): string {
    return `Decision ${this.itemId} is already ${this.status}.`;
  }
}

export class DecisionInboxAnswerInvalidError extends Schema.TaggedError<DecisionInboxAnswerInvalidError>()(
  "DecisionInboxAnswerInvalidError",
  { itemId: Schema.String, problem: Schema.Literals(["empty", "choice", "row", "incomplete"]) },
) {
  override get message(): string {
    if (this.problem === "empty") {
      return `The answer to decision ${this.itemId} has no selection or note.`;
    }
    if (this.problem === "incomplete") {
      return `The answer to decision ${this.itemId} does not answer every offered choice.`;
    }
    return `The answer to decision ${this.itemId} selects a ${this.problem} the decision does not offer.`;
  }
}

export class DecisionInboxDeferInvalidError extends Schema.TaggedError<DecisionInboxDeferInvalidError>()(
  "DecisionInboxDeferInvalidError",
  { itemId: Schema.String },
) {
  override get message(): string {
    return `Decision ${this.itemId} can only be deferred until a valid time in the future.`;
  }
}

export class DecisionInboxGuardError extends Schema.TaggedError<DecisionInboxGuardError>()(
  "DecisionInboxGuardError",
  { itemId: Schema.String, problem: Schema.Literals(["missing", "mismatch", "unhashable"]) },
) {
  override get message(): string {
    switch (this.problem) {
      case "missing":
        return `Decision ${this.itemId} is guarded, so its answer needs a specificsHash.`;
      case "mismatch":
        return `The specificsHash does not match decision ${this.itemId}. Its specifics may have changed since they were shown.`;
      case "unhashable":
        return `The specifics of decision ${this.itemId} contain invalid text, so they cannot be confirmed.`;
    }
  }
}

export class DecisionInboxStaleError extends Schema.TaggedError<DecisionInboxStaleError>()(
  "DecisionInboxStaleError",
  { itemId: Schema.String },
) {
  override get message(): string {
    return `Decision ${this.itemId} changed before the answer could be recorded.`;
  }
}

type DecisionInboxMutationError =
  | DecisionInboxUnavailableError
  | DecisionInboxNotConfiguredError
  | DecisionInboxItemNotFoundError
  | DecisionInboxItemClosedError;

export class DecisionInbox extends Context.Service<
  DecisionInbox,
  {
    readonly list: () => Effect.Effect<DecisionInboxListResponse, DecisionInboxUnavailableError>;
    readonly subscribe: () => Stream.Stream<
      DecisionInboxListResponse,
      DecisionInboxUnavailableError
    >;
    readonly answer: (
      request: DecisionInboxAnswerRequest,
    ) => Effect.Effect<
      DecisionInboxAnswerResponse,
      | DecisionInboxMutationError
      | DecisionInboxAnswerInvalidError
      | DecisionInboxGuardError
      | DecisionInboxStaleError
    >;
    readonly defer: (
      request: DecisionInboxDeferRequest,
    ) => Effect.Effect<
      DecisionInboxDeferResponse,
      DecisionInboxMutationError | DecisionInboxDeferInvalidError
    >;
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

type GuardedReceiptRecorder = Pick<
  ThreadManagementService.ThreadManagementService["Service"],
  "getThreadShell" | "recordThreadMessage"
>;

function snapshotChangeDigest(response: DecisionInboxListResponse): string {
  return JSON.stringify({
    items: response.items,
    counts: response.counts,
    source: response.source,
    seed: response.seed ?? null,
  });
}

interface PublishedDecisionInboxSnapshot {
  readonly response: DecisionInboxListResponse;
  readonly digest: string;
}

export const make = Effect.fn("DecisionInbox.make")(function* (options?: {
  readonly readEnv?: (name: string) => string | undefined;
  readonly threadManagement?: GuardedReceiptRecorder;
  readonly watchDebounceMs?: number;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const random = yield* SecureRandom.SecureRandom;
  const serviceThreadManagement = yield* Effect.serviceOption(
    ThreadManagementService.ThreadManagementService,
  );
  const threadManagement =
    options?.threadManagement ?? Option.getOrUndefined(serviceThreadManagement);
  // Two answers to one item must not both pass the "still waiting" check.
  const mutationLock = yield* Semaphore.make(1);
  const publishLock = yield* Semaphore.make(1);
  const updates = yield* PubSub.sliding<PublishedDecisionInboxSnapshot>(16);
  const lastPublished = yield* Ref.make<PublishedDecisionInboxSnapshot | null>(null);
  let activeSubscribers = 0;
  const readEnv = options?.readEnv ?? ((name: string) => process.env[name]);
  const watchDebounceMs = options?.watchDebounceMs ?? WATCH_DEBOUNCE_MS;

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
        ...(homeThreadId ? { homeThreadId } : {}),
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
    const backend = configuredBackend();
    if (backend === null) return EMPTY_DECISION_INBOX;
    const snapshot = yield* backend.load("list");
    return {
      items: snapshot.items,
      counts: countItems(snapshot.items),
      observedAt: snapshot.observedAt,
      source: snapshot.source ?? backend.name,
      ...(snapshot.seed === undefined ? {} : { seed: snapshot.seed }),
    };
  });

  const publishResponse = Effect.fn("DecisionInbox.publishResponse")(function* (
    response: DecisionInboxListResponse,
  ) {
    const digest = snapshotChangeDigest(response);
    const previous = yield* Ref.get(lastPublished);
    if (previous !== null && previous.digest === digest) return false;
    const next: PublishedDecisionInboxSnapshot = { response, digest };
    yield* Ref.set(lastPublished, next);
    yield* PubSub.publish(updates, next);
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

  const subscribe = (): Stream.Stream<DecisionInboxListResponse, DecisionInboxUnavailableError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            activeSubscribers += 1;
          }),
          () =>
            Effect.sync(() => {
              activeSubscribers = Math.max(0, activeSubscribers - 1);
            }),
        );
        // Subscribe before reading so an update between the two cannot be missed.
        const subscription = yield* PubSub.subscribe(updates);
        const initial = yield* list();
        const initialDigest = snapshotChangeDigest(initial);
        yield* publishLock.withPermits(1)(
          Ref.update(lastPublished, (current) =>
            current === null ? { response: initial, digest: initialDigest } : current,
          ),
        );
        let lastEmittedDigest = initialDigest;
        const live = Stream.fromSubscription(subscription).pipe(
          Stream.filter((entry) => {
            if (entry.digest === lastEmittedDigest) return false;
            lastEmittedDigest = entry.digest;
            return true;
          }),
          Stream.map((entry) => entry.response),
        );
        return Stream.concat(Stream.succeed(initial), live);
      }),
    );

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

  const answer = Effect.fn("DecisionInbox.answer")(function* (request: DecisionInboxAnswerRequest) {
    const backend = configuredBackend();
    if (backend === null) return yield* new DecisionInboxNotConfiguredError();
    const snapshot = yield* backend.load("answer");
    const key = decisionItemKey(request);
    const item = snapshot.items.find((candidate) => decisionItemKey(candidate) === key);
    const idempotentAnswer =
      request.submissionKey !== undefined && snapshot.entries !== undefined
        ? (() => {
            const answered = findAnsweredDecisionEntry(snapshot.entries, key);
            if (answered === undefined) return undefined;
            const recordedKey = answered.submissionKey ?? answered.payload.submissionKey;
            return recordedKey === request.submissionKey ? answered : undefined;
          })()
        : undefined;
    if (item === undefined) {
      if (idempotentAnswer !== undefined) {
        return {
          ok: true,
          itemId: request.itemId,
          recordedAt: idempotentAnswer.recordedAt,
          receiptId: idempotentAnswer.receiptId,
          settlement: idempotentAnswer.settlement ?? "recorded",
          ...(idempotentAnswer.payload.specificsHash === undefined
            ? {}
            : { specificsHash: idempotentAnswer.payload.specificsHash }),
        };
      }
      const { project, itemId } = request;
      return yield* new DecisionInboxItemNotFoundError({ project, itemId });
    }
    if (item.status === "answered" || item.status === "resolved") {
      if (item.status === "answered" && idempotentAnswer !== undefined) {
        return {
          ok: true,
          itemId: item.itemId,
          recordedAt: idempotentAnswer.recordedAt,
          receiptId: idempotentAnswer.receiptId,
          settlement: idempotentAnswer.settlement ?? "recorded",
          ...(idempotentAnswer.payload.specificsHash === undefined
            ? {}
            : { specificsHash: idempotentAnswer.payload.specificsHash }),
        };
      }
      return yield* new DecisionInboxItemClosedError({ itemId: item.itemId, status: item.status });
    }
    const { itemId } = item;
    if (
      request.choicesHash !== undefined &&
      request.choicesHash !== hashDecisionChoices(item.choices)
    ) {
      return yield* new DecisionInboxStaleError({ itemId });
    }
    if (
      request.contentDigest !== undefined &&
      request.contentDigest !== hashDecisionContent(item)
    ) {
      return yield* new DecisionInboxStaleError({ itemId });
    }
    const problem = answerProblem(item, request);
    if (problem !== null) {
      return yield* new DecisionInboxAnswerInvalidError({ itemId, problem });
    }
    let specificsHash: string | undefined;
    if (item.guard !== undefined) {
      const expected = hashDecisionSpecifics(item.guard.specifics);
      if (expected === null) {
        return yield* new DecisionInboxGuardError({ itemId, problem: "unhashable" });
      }
      if (!request.specificsHash) {
        return yield* new DecisionInboxGuardError({ itemId, problem: "missing" });
      }
      if (request.specificsHash !== expected) {
        return yield* new DecisionInboxGuardError({ itemId, problem: "mismatch" });
      }
      specificsHash = expected;
    }
    const canonicalAnswerText = formatDecisionAnswerText(item, request);
    const text = request.text?.trim() ? request.text : canonicalAnswerText;
    const guard = item.guard;
    const confirmedSpecificsHash = specificsHash;
    const receipt = yield* backend.recordAnswer({
      item,
      ...(snapshot.seed === undefined ? {} : { seed: snapshot.seed }),
      prepareGuardedReceipt: (receiptId) =>
        guard !== undefined && confirmedSpecificsHash !== undefined
          ? recordGuardedReceipt({
              item,
              guardClass: guard.class,
              answerText: canonicalAnswerText,
              specificsHash: confirmedSpecificsHash,
              receiptId,
            })
          : Effect.undefined,
      payload: { ...request, text },
    });
    yield* refreshAndPublish().pipe(Effect.ignore);
    return {
      ok: true,
      itemId,
      ...receipt,
      ...(specificsHash === undefined ? {} : { specificsHash }),
    };
  }, mutationLock.withPermits(1));

  const defer = Effect.fn("DecisionInbox.defer")(function* (request: DecisionInboxDeferRequest) {
    const { backend, item } = yield* loadWaitingItem("defer", request);
    const { itemId, project } = item;
    let until: string | undefined;
    if (request.until !== undefined) {
      until = readIsoTime(request.until);
      const nowMs = yield* Clock.currentTimeMillis;
      if (until === undefined || Date.parse(until) <= nowMs) {
        return yield* new DecisionInboxDeferInvalidError({ itemId });
      }
    }
    const { recordedAt } = yield* backend.recordDefer({
      itemId,
      project,
      ...(until === undefined ? {} : { until }),
    });
    yield* refreshAndPublish().pipe(Effect.ignore);
    return { ok: true, itemId, status: "deferred" as const, recordedAt };
  }, mutationLock.withPermits(1));

  return DecisionInbox.of({ list, subscribe, answer, defer });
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
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          return yield* decisionInbox.answer(args.payload).pipe(
            Effect.catchTags({
              ...mutationErrorCases,
              DecisionInboxAnswerInvalidError: () =>
                failEnvironmentInvalidRequest("decision_answer_invalid"),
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
      );
  }),
);
