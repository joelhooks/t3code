// Answers stay in the secret store behind one-use refs; orchestration records only request status.
// Consuming tools keep values out of transcripts, projections, clients and model context.
// A `file` request, or a secret pasted in chat, goes to an owner-only file for the agent's shell.
// Every agent runs as that owner and could read it, so the file lives for one job.
import {
  CommandId,
  RunId,
  SecretRef,
  ThreadId,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { SecretReference } from "@t3tools/contracts/secretReference";
import {
  SecretRequestError,
  type SecretRequestAnswerInput,
} from "@t3tools/contracts/secretRequest";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as Metrics from "../observability/Metrics.ts";
import { latestRestartContinuation } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

const SECRET_REF_PREFIX = "secret-ref:";
const storeName = (ref: SecretRef) => `secret-request-${ref.slice(SECRET_REF_PREFIX.length)}`;
const REF_PATTERN = /^secret-ref:[0-9a-f]{32}$/;
const SECRET_TTL_MS = 15 * 60 * 1000;
/** For a composer secret whose message still waits in a draft or the queue. */
const UNSENT_FILE_TTL_MS = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL = "1 minute";
/** How far back a sent composer secret is looked for. */
const RECENT_MESSAGES = 50;
const STORE_NAME_PATTERN = /^(secret-request-[0-9a-f]{32})\.bin$/;
const FILE_NAME_PATTERN = /^([0-9a-f]{32})(\.partial|\.owner)?$/;
const WORKING_SUBAGENT_STATUSES: ReadonlySet<string> = new Set(["pending", "running", "waiting"]);

const StoredSecret = Schema.fromJsonString(
  Schema.Struct({ projectId: Schema.String, value: Schema.String, savedAt: Schema.Number }),
);
const encodeStored = Schema.encodeEffect(StoredSecret);
const decodeStored = Schema.decodeUnknownOption(StoredSecret);

/** Kept beside a secret file, so that its life goes on across a restart. */
const FileOwner = Schema.fromJsonString(
  Schema.Struct({
    threadId: ThreadId,
    /** Null until the message that carries a composer secret starts or joins a run. */
    runId: Schema.NullOr(RunId),
    expiresAt: Schema.Number,
  }),
);
type FileOwner = typeof FileOwner.Type;
const encodeOwner = Schema.encodeEffect(FileOwner);
const decodeOwner = Schema.decodeUnknownOption(FileOwner);

export interface SecretFile {
  readonly file: string;
  /** ISO time after which the file is gone. The end of its run can come first. */
  readonly expiresAt: string;
}

type SecretRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "secret_request" }>;
/** `undefined` names the value of a request without fields. */
type FieldName = string | undefined;
const fieldNames = (item: SecretRequestItem): ReadonlyArray<FieldName> =>
  item.fields?.map((field) => field.name) ?? [undefined];

/**
 * The answer's value per answered field, or undefined unless it answers every required field,
 * no unknown ones, and at least one.
 */
function answerValues(
  item: SecretRequestItem,
  answer: Exclude<SecretRequestAnswerInput["answer"], { readonly type: "decline" }>,
): ReadonlyArray<readonly [FieldName, string]> | undefined {
  if (item.fields === undefined)
    return "secret" in answer ? [[undefined, answer.secret]] : undefined;
  if (!("values" in answer)) return undefined;
  const { values } = answer;
  const entries: Array<readonly [string, string]> = [];
  for (const field of item.fields) {
    const value = Object.hasOwn(values, field.name) ? values[field.name] : undefined;
    if (value !== undefined) entries.push([field.name, value]);
    else if (field.optional !== true) return undefined;
  }
  return entries.length > 0 && entries.length === Object.keys(values).length ? entries : undefined;
}

export class SecretRequests extends Context.Service<
  SecretRequests,
  {
    readonly answer: (input: SecretRequestAnswerInput) => Effect.Effect<void, SecretRequestError>;
    readonly savedRef: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
    }) => Effect.Effect<Option.Option<SecretRef>>;
    readonly consume: (input: {
      readonly ref: SecretRef;
      readonly projectId: ProjectId;
    }) => Effect.Effect<string, SecretRequestError>;
    /** Moves a saved `file` request's values to owner-only files, one per field. */
    readonly saveToFile: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId: string;
    }) => Effect.Effect<
      | SecretFile
      | {
          readonly files: { readonly [name: string]: string };
          readonly expiresAt: string;
        },
      SecretRequestError
    >;
    /** Writes a secret the user pasted in chat, or one read through `reference`, to an owner-only file. */
    readonly savePasted: (
      input: {
        readonly threadId: ThreadId;
        /** The provider session's namespace, so two sessions' keys never share a file. */
        readonly requestNamespace: string;
        readonly requestKey: string;
        /** The run the secret serves, or null for one whose message is not sent yet. */
        readonly runId: RunId | null;
      } & ({ readonly value: string } | { readonly reference: SecretReference }),
    ) => Effect.Effect<SecretFile, SecretRequestError>;
  }
>()("t3/secrets/SecretRequests") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const resolver = yield* SecretResolver.SecretResolver;
  // Beside the store's own files so the same owner-only directory and cleanup rules apply.
  const filesDir = store.directory === undefined ? undefined : path.join(store.directory, "files");

  const mac = yield* Mac.Mac;
  // Keyed by the salt's hex text, as refs saved by earlier versions were.
  const refKey = yield* Mac.key(
    Mac.hmacSha256,
    new TextEncoder().encode(
      Hex.encode(yield* store.getOrCreateRandom("secret-request-salt", 32).pipe(Effect.orDie)),
    ),
  ).pipe(Effect.orDie);
  const refFor = (threadId: ThreadId, turnItemId: string, field?: string) =>
    mac
      .sign(
        refKey,
        new TextEncoder().encode(
          field === undefined
            ? `${threadId}\u0000${turnItemId}`
            : `${threadId}\u0000${turnItemId}\u0000${field}`,
        ),
      )
      .pipe(
        Effect.orDie,
        Effect.map((tag) => SecretRef.make(`${SECRET_REF_PREFIX}${Hex.encode(tag).slice(0, 32)}`)),
      );
  const removeAnswered = (threadId: ThreadId, item: SecretRequestItem) =>
    Effect.forEach(fieldNames(item), (field) =>
      refFor(threadId, item.id, field).pipe(Effect.flatMap((ref) => removeLogged(storeName(ref)))),
    );

  const readReference = Effect.fn("SecretRequests.readReference")(function* (
    reference: SecretReference,
  ) {
    // The resolver keeps failed reads for the server's life; a retry after unlocking must re-read.
    yield* resolver.invalidate([reference]);
    const [value] = yield* resolver.read([reference]);
    if (value === undefined || value.trim() === "") {
      return yield* new SecretRequestError({
        reason: "reference_unreadable",
        provider: yield* resolver.label(reference.provider),
      });
    }
    return value;
  });

  // One answer at a time: fields are stored one by one, so two racing answers could otherwise
  // each keep some of their values on one card.
  const answerLock = yield* Semaphore.make(1);
  const answer: SecretRequests["Service"]["answer"] = Effect.fn("SecretRequests.answer")(function* (
    input,
  ) {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.thread_id": input.threadId,
      "secret_request.answer": input.answer.type,
    });
    const records = yield* threadManagement
      .getThreadRecords(input.threadId, ["runs", "turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })));
    const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
    if (item?.type !== "secret_request" || item.runId === null || item.nodeId === null) {
      return yield* new SecretRequestError({ reason: "not_found" });
    }
    if (item.secretStatus !== "pending") {
      return yield* new SecretRequestError({ reason: "already_answered" });
    }
    const run = records.runs.find((candidate) => candidate.id === item.runId);
    if (run === undefined || ThreadManagementService.isTerminalRunStatus(run.status)) {
      return yield* new SecretRequestError({ reason: "agent_stopped" });
    }
    // Overwrite before recording under answerLock so retries replace stale values from failed attempts.
    const values =
      input.answer.type === "decline"
        ? undefined
        : input.answer.type === "reference" && item.fields === undefined
          ? [[undefined, yield* readReference(input.answer.reference)] as const]
          : (answerValues(item, input.answer) ??
            (yield* new SecretRequestError({ reason: "fields_mismatch" })));
    const removeField = (field: FieldName) =>
      refFor(input.threadId, item.id, field).pipe(
        Effect.flatMap((ref) => store.remove(storeName(ref))),
        Effect.mapError(
          (error) => new SecretRequestError({ reason: "store_failed", cause: error }),
        ),
      );
    if (values === undefined) {
      yield* Effect.forEach(fieldNames(item), removeField);
    } else {
      const savedAt = yield* Clock.currentTimeMillis;
      const answeredFields = new Set(values.map(([field]) => field));
      const omittedFields = fieldNames(item).filter((field) => !answeredFields.has(field));
      // Cleared when interrupted too, or a retry would keep these values beside its own.
      yield* Effect.gen(function* () {
        yield* Effect.forEach(values, ([field, value]) =>
          Effect.gen(function* () {
            const encoded = yield* encodeStored({
              projectId: records.thread.projectId,
              value,
              savedAt,
            }).pipe(Effect.orDie);
            yield* store
              .set(
                storeName(yield* refFor(input.threadId, item.id, field)),
                new TextEncoder().encode(encoded),
              )
              .pipe(
                Effect.mapError(
                  (error) => new SecretRequestError({ reason: "store_failed", cause: error }),
                ),
              );
          }),
        );
        yield* Effect.forEach(omittedFields, removeField);
      }).pipe(Effect.onError(() => removeAnswered(input.threadId, item)));
    }
    const secretStatus = values === undefined ? "declined" : "saved";
    yield* threadManagement
      .dispatch({
        type: "secret_request.record",
        commandId: CommandId.make(`secret-request:${item.id}:${secretStatus}`),
        threadId: input.threadId,
        runId: item.runId,
        nodeId: item.nodeId,
        turnItemId: item.id,
        label: item.label,
        reason: item.reason,
        ...(item.url === undefined ? {} : { url: item.url }),
        ...(item.placeholder === undefined ? {} : { placeholder: item.placeholder }),
        ...(item.delivery === undefined ? {} : { delivery: item.delivery }),
        ...(item.fields === undefined ? {} : { fields: item.fields }),
        secretStatus,
      })
      .pipe(
        Effect.mapError((cause) => new SecretRequestError({ reason: "record_failed", cause })),
        // Clear failed saves so the pending card can be answered again.
        Effect.tapError(() =>
          values !== undefined ? removeAnswered(input.threadId, item) : Effect.void,
        ),
      );
    if (values === undefined) return;
    // The wait may have closed the card; delete unrecorded answers because no one receives their refs.
    const recorded = yield* threadManagement
      .getThreadRecords(input.threadId, ["turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "record_failed", cause })));
    const card = recorded.turnItems.find((candidate) => candidate.id === item.id);
    if (card?.type === "secret_request" && card.secretStatus !== "saved") {
      yield* removeAnswered(input.threadId, item);
      return yield* new SecretRequestError({ reason: "agent_stopped" });
    }
  }, answerLock.withPermits(1));

  const savedRef: SecretRequests["Service"]["savedRef"] = Effect.fn("SecretRequests.savedRef")(
    function* (input) {
      const ref = yield* refFor(input.threadId, input.turnItemId);
      const stored = yield* store.get(storeName(ref)).pipe(Effect.orElseSucceed(Option.none));
      return Option.map(stored, () => ref);
    },
  );

  const removeLogged = (name: string) =>
    store.remove(name).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("Could not delete a secret request value", {
          errorTag: error._tag,
        }).pipe(Effect.as(false)),
      ),
    );

  // Serialize get/remove so concurrent consumers cannot read the same one-use ref.
  const consumeLock = yield* Semaphore.make(1);
  const consume: SecretRequests["Service"]["consume"] = (input) =>
    consumeRef(input).pipe(
      consumeLock.withPermits(1),
      Effect.tap(() => Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "used" })),
      Effect.tapError(() =>
        Metrics.increment(Metrics.secretRefsConsumedTotal, { result: "rejected" }),
      ),
      Effect.withSpan("SecretRequests.consume"),
    );

  /** A live ref's value, left in the store. */
  const readRef = Effect.fn("SecretRequests.readRef")(function* (input: {
    readonly ref: SecretRef;
    readonly projectId: ProjectId;
  }) {
    if (!REF_PATTERN.test(input.ref))
      return yield* new SecretRequestError({ reason: "invalid_ref" });
    const stored = yield* store
      .get(storeName(input.ref))
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "read_failed", cause })));
    const decoded = Option.flatMap(stored, (bytes) =>
      decodeStored(new TextDecoder().decode(bytes)),
    );
    if (Option.isNone(decoded) || decoded.value.projectId !== input.projectId) {
      return yield* new SecretRequestError({ reason: "ref_unavailable" });
    }
    if ((yield* Clock.currentTimeMillis) - decoded.value.savedAt >= SECRET_TTL_MS) {
      yield* removeLogged(storeName(input.ref));
      return yield* new SecretRequestError({ reason: "ref_expired" });
    }
    return decoded.value.value;
  });

  const consumeRef = Effect.fn("SecretRequests.consumeRef")(function* (input: {
    readonly ref: SecretRef;
    readonly projectId: ProjectId;
  }) {
    const value = yield* readRef(input);
    // One use: the value moves into whatever consumed it. If it cannot be
    // deleted, it is not handed out, so a ref is never used twice.
    if (!(yield* removeLogged(storeName(input.ref)))) {
      return yield* new SecretRequestError({ reason: "consume_failed" });
    }
    return value;
  });

  const ownerPath = (file: string) => `${file}.owner`;
  const writeOwner = (file: string, owner: FileOwner) =>
    encodeOwner(owner).pipe(
      Effect.flatMap((text) => fileSystem.writeFileString(ownerPath(file), text, { mode: 0o600 })),
    );
  const readOwner = (file: string) =>
    fileSystem
      .readFileString(ownerPath(file))
      .pipe(Effect.map(decodeOwner), Effect.orElseSucceed(Option.none));
  const savedFile = (file: string, { expiresAt }: FileOwner): SecretFile => ({
    file,
    expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAt)),
  });
  /** A file that an earlier try of the same request wrote, while it is still good. */
  const liveFile = Effect.fnUntraced(function* (file: string) {
    if (!(yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false)))) return undefined;
    const owner = Option.getOrUndefined(yield* readOwner(file));
    if (owner === undefined || owner.expiresAt <= (yield* Clock.currentTimeMillis))
      return undefined;
    return savedFile(file, owner);
  });

  const writeSecretFile = Effect.fnUntraced(function* (
    dir: string,
    file: string,
    value: string,
    asked: Pick<FileOwner, "threadId" | "runId">,
  ) {
    const partial = `${file}.partial`;
    const life = asked.runId === null ? UNSENT_FILE_TTL_MS : SECRET_TTL_MS;
    const owner = { ...asked, expiresAt: (yield* Clock.currentTimeMillis) + life };
    yield* fileSystem.makeDirectory(dir, { recursive: true, mode: 0o700 }).pipe(
      Effect.andThen(fileSystem.chmod(dir, 0o700)),
      // First, so that no file is ever without its end.
      Effect.andThen(writeOwner(file, owner)),
      Effect.andThen(fileSystem.remove(partial, { force: true })),
      // `wx` never follows or replaces an existing path.
      Effect.andThen(
        fileSystem.writeFile(partial, new TextEncoder().encode(value), {
          flag: "wx",
          mode: 0o600,
        }),
      ),
      Effect.andThen(fileSystem.rename(partial, file)),
      Effect.mapError((cause) => new SecretRequestError({ reason: "store_failed", cause })),
    );
    return savedFile(file, owner);
  });

  const saveToFile: SecretRequests["Service"]["saveToFile"] = Effect.fn(
    "SecretRequests.saveToFile",
  )(function* (input) {
    const records = yield* threadManagement
      .getThreadRecords(input.threadId, ["turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(Effect.mapError((cause) => new SecretRequestError({ reason: "load_failed", cause })));
    const item = records.turnItems.find((candidate) => candidate.id === input.turnItemId);
    // Only a card that told the user the agent's commands can read the value may write it out.
    if (
      item?.type !== "secret_request" ||
      item.secretStatus !== "saved" ||
      item.delivery !== "file"
    ) {
      return yield* new SecretRequestError({ reason: "not_a_file_request" });
    }
    if (filesDir === undefined) return yield* new SecretRequestError({ reason: "store_failed" });
    const projectId = records.thread.projectId;
    const { runId } = item;
    const deliver = Effect.fn("SecretRequests.deliverFile")(function* (field: FieldName) {
      const ref = yield* refFor(input.threadId, item.id, field);
      const file = path.join(filesDir, ref.slice(SECRET_REF_PREFIX.length));
      // One use: the file counts as delivered only once the stored copy is gone. A retry with the
      // same clientRequestId gets the file the first call wrote and finishes that removal.
      const removeStored = removeLogged(storeName(ref)).pipe(
        Effect.flatMap((removed) =>
          removed ? Effect.void : new SecretRequestError({ reason: "consume_failed" }),
        ),
      );
      const earlier = yield* liveFile(file);
      if (earlier !== undefined) {
        yield* removeStored;
        return earlier;
      }
      // The stored value goes only after the file is complete, so a failed write can retry.
      const value = yield* readRef({ ref, projectId });
      const saved = yield* writeSecretFile(filesDir, file, value, {
        threadId: input.threadId,
        runId,
      });
      yield* removeStored;
      return saved;
    });
    const expired = new SecretRequestError({ reason: "file_expired" });
    const { fields } = item;
    return yield* Effect.gen(function* () {
      if (fields === undefined) return yield* deliver(undefined);
      const files: Record<string, string> = {};
      let expiresAt: string | undefined;
      for (const field of fields) {
        const saved = yield* deliver(field.name).pipe(
          // An optional field the user left empty was never stored.
          Effect.catchIf(
            (error) => field.optional === true && error.reason === "ref_unavailable",
            () => Effect.undefined,
          ),
        );
        if (saved === undefined) continue;
        files[field.name] = saved.file;
        expiresAt ??= saved.expiresAt;
      }
      return expiresAt === undefined ? yield* expired : { files, expiresAt };
    }).pipe(
      // The card was answered, so a value that is neither stored nor in a file had its time.
      Effect.catchIf(
        ({ reason }) => reason === "ref_unavailable" || reason === "ref_expired",
        () => expired,
      ),
      consumeLock.withPermits(1),
    );
  });

  const savePasted: SecretRequests["Service"]["savePasted"] = Effect.fn(
    "SecretRequests.savePasted",
  )(function* (input) {
    if (filesDir === undefined) return yield* new SecretRequestError({ reason: "store_failed" });
    const ref = yield* refFor(
      input.threadId,
      `pasted\u0000${input.requestNamespace}\u0000${input.requestKey}`,
    );
    const file = path.join(filesDir, ref.slice(SECRET_REF_PREFIX.length));
    // Read outside the lock: a locked provider can wait on an unlock prompt.
    const value = "reference" in input ? yield* readReference(input.reference) : input.value;
    // A retry with the same clientRequestId gets the file the first call wrote, unchanged, so a
    // command already holding that path never reads another value.
    return yield* Effect.gen(function* () {
      const { threadId, runId } = input;
      return (
        (yield* liveFile(file)) ??
        (yield* writeSecretFile(filesDir, file, value, { threadId, runId }))
      );
    }).pipe(consumeLock.withPermits(1));
  });

  const sweepExpired = Effect.gen(function* () {
    if (store.directory === undefined) return;
    const now = yield* Clock.currentTimeMillis;
    const names = (yield* fileSystem.readDirectory(store.directory)).flatMap((file) => {
      const match = STORE_NAME_PATTERN.exec(file);
      return match?.[1] === undefined ? [] : [match[1]];
    });
    let removed = 0;
    for (const name of names) {
      const stored = yield* store.get(name).pipe(Effect.orElseSucceed(Option.none));
      const decoded = Option.flatMap(stored, (bytes) =>
        decodeStored(new TextDecoder().decode(bytes)),
      );
      if (Option.isSome(decoded) && now - decoded.value.savedAt < SECRET_TTL_MS) continue;
      if (yield* removeLogged(name)) removed += 1;
    }
    yield* Effect.annotateCurrentSpan({ "secret_request.expired_removed": removed });
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not sweep expired secret refs", cause)),
    Effect.withSpan("SecretRequests.sweepExpired"),
  );
  /** The started run whose message names a composer secret, or undefined while none has. */
  const runWithSecret = Effect.fnUntraced(function* (threadId: ThreadId, id: string) {
    const { messages } = yield* threadManagement.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user"],
      recentMessageLimit: RECENT_MESSAGES,
    });
    const runIds = messages.flatMap(({ text, runId }) =>
      runId !== null && text.includes(id) ? [runId] : [],
    );
    if (runIds.length === 0) return undefined;
    const { runs } = yield* threadManagement.getThreadRecords(threadId, ["runs"], { runIds });
    return runs.find(({ startedAt }) => startedAt !== null);
  });

  /** Whether the run is over, with nothing it left running that may still read its files. */
  const isWorkOver = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
    const { runs, subagents, providerThreads } = yield* threadManagement.getThreadRecords(
      threadId,
      ["runs", "subagents", "providerThreads"],
      {
        runIds: [runId],
        includeRestartContinuations: true,
        providerThreadsWithPendingBackgroundTasksOnly: true,
      },
    );
    const asked = runs.find(({ id }) => id === runId);
    if (asked === undefined) return false;
    const run = latestRestartContinuation(runs, asked);
    return (
      ThreadManagementService.isTerminalRunStatus(run.status) &&
      !subagents.some(({ status }) => WORKING_SUBAGENT_STATUSES.has(status)) &&
      !providerThreads.some(({ pendingBackgroundTasks }) => pendingBackgroundTasks?.length) &&
      !(yield* threadManagement.restartContinuationPending(run))
    );
  });

  const isFileOver = Effect.fnUntraced(function* (file: string, now: number) {
    let owner = Option.getOrUndefined(yield* readOwner(file));
    if (owner === undefined) {
      // From a version that kept no owner.
      const { mtime } = yield* fileSystem.stat(file);
      return !Option.exists(mtime, (time) => now - time.getTime() < SECRET_TTL_MS);
    }
    const { threadId } = owner;
    if (owner.expiresAt > now && owner.runId === null) {
      const run = yield* runWithSecret(threadId, path.basename(file));
      if (run === undefined) return false;
      // Not from the run's start: the message can join a run that began hours ago.
      owner = { threadId, runId: run.id, expiresAt: now + SECRET_TTL_MS };
      yield* writeOwner(file, owner);
    }
    if (owner.expiresAt <= now) return true;
    return owner.runId !== null && (yield* isWorkOver(threadId, owner.runId));
  });

  /** False for one that can't be deleted. It waits for the next round and keeps no other. */
  const removeFile = (file: string) =>
    Effect.forEach([file, `${file}.partial`, ownerPath(file)], (left) =>
      fileSystem.remove(left, { force: true }),
    ).pipe(
      Effect.as(true),
      Effect.catch((error) =>
        // Without the path: whoever knows a file's name can read it.
        Effect.logWarning("Could not delete a secret file", { reason: error.reason._tag }).pipe(
          Effect.as(false),
        ),
      ),
    );

  const sweepFiles = Effect.gen(function* () {
    if (filesDir === undefined || !(yield* fileSystem.exists(filesDir))) return;
    const now = yield* Clock.currentTimeMillis;
    const names = yield* fileSystem.readDirectory(filesDir);
    let removed = 0;
    for (const id of new Set(names.flatMap((name) => FILE_NAME_PATTERN.exec(name)?.[1] ?? []))) {
      const file = path.join(filesDir, id);
      // What it cannot read about the thread leaves the file to its own end.
      const over =
        !names.includes(id) ||
        (yield* isFileOver(file, now).pipe(Effect.orElseSucceed(() => false)));
      if (over && (yield* removeFile(file))) removed += 1;
    }
    yield* Effect.annotateCurrentSpan({ "secret_request.files_removed": removed });
  }).pipe(
    // No file is swept while it is being written.
    consumeLock.withPermits(1),
    Effect.catchCause((cause) => Effect.logWarning("Could not sweep secret files", cause)),
    Effect.withSpan("SecretRequests.sweepFiles"),
  );
  const sweep = Effect.andThen(sweepExpired, sweepFiles);
  yield* sweep;
  yield* Effect.sleep(SWEEP_INTERVAL).pipe(
    Effect.andThen(sweep),
    Effect.forever,
    Effect.forkScoped,
  );

  return SecretRequests.of({ answer, savedRef, consume, saveToFile, savePasted });
});

export const layer = Layer.effect(SecretRequests, make);
