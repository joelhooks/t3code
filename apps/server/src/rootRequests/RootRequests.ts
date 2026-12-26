// One root command from an agent's call to its result: the card, the phone's answer and what the
// checker says. Each request belongs to this service, not to the call, so a call that ends early
// loses nothing. T3 Code never rewrites the request and never reports success on its own.
import {
  CommandId,
  MessageId,
  TurnItemId,
  ThreadId,
  type NodeId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpRequestRootCommandResult } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ROOT_REQUEST_THREAD_MAX_BYTES,
  RootRequestError,
  type RootCheckerSavePhoneKeyInput,
  type RootCheckerSavePhoneKeyResult,
  type RootCheckerSetupResult,
  type RootCommand,
  type RootRequestAnswerInput,
  type RootRequestCard,
} from "@t3tools/contracts/rootRequest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RootChecker from "./RootChecker.ts";

type RootResult = OrchestratorMcpRequestRootCommandResult;

/** A little longer than the checker's ten minutes, in case it never says "expired". */
const GIVE_UP_AFTER = "11 minutes";
const CARD_POLL_INTERVAL = "500 millis";
/** A follow-up is read in the conversation, so it carries less than a tool result. */
const FOLLOW_UP_OUTPUT_CHARS = 16_000;

const LOG_NOTE =
  "The machine's log has the result. Don't ask for the command again because of this; it may have run.";

const WHY = {
  lostBefore: "The connection to the root checker ended before anyone answered. Nothing ran.",
  gaveUp: "Nobody answered in time. Nothing ran.",
  lostAfter: "Approved, but the connection to the root checker broke before it answered.",
  restartBefore: "T3 Code restarted, so this request ended. Nothing ran.",
  restartAfter: "Approved, but T3 Code restarted before the result came.",
  closed: "The card closed before anyone answered. Nothing ran.",
} as const;

export class RootRequestRefusedError extends Schema.TaggedError<RootRequestRefusedError>()(
  "RootRequestRefusedError",
  { message: Schema.String },
) {}

interface Asked extends RootCommand {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  /** How long the call may wait. Afterwards the result follows as a message. */
  readonly waitFor: Duration.Input;
}

interface CardRef {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly nodeId: NodeId;
  readonly turnItemId: TurnItemId;
}

interface Open {
  readonly ref: CardRef;
  readonly ask: RootChecker.RootAsk;
  /**
   * Set by the first valid answer. An answer sets this, and an end without an answer sets
   * `ended`, only while holding `lock`: exactly one of them happens, and nothing outside the
   * lock may conclude from the card alone that nobody answered.
   */
  readonly decided: Deferred.Deferred<RootRequestAnswerInput["answer"]>;
  /** Answers, the end of the card and a call that stops waiting take turns. */
  readonly lock: Semaphore.Semaphore;
  ended: boolean;
  card: RootRequestCard;
  followUp: boolean;
  readonly result: Deferred.Deferred<RootResult>;
}

export class RootRequests extends Context.Service<
  RootRequests,
  {
    /** Shows the card and waits for its end, or answers `waiting` in time. */
    readonly request: (input: Asked) => Effect.Effect<RootResult, RootRequestRefusedError>;
    readonly answer: (input: RootRequestAnswerInput) => Effect.Effect<void, RootRequestError>;
    readonly setup: Effect.Effect<RootCheckerSetupResult, RootRequestError>;
    readonly savePhoneKey: (
      input: RootCheckerSavePhoneKeyInput,
    ) => Effect.Effect<RootCheckerSavePhoneKeyResult, RootRequestError>;
  }
>()("t3/rootRequests/RootRequests") {}

/** The thread's name as the checker takes it: no control characters, at most 120 bytes. */
const threadNameForChecker = (title: string): string => {
  let name = "";
  let bytes = 0;
  for (const char of title.replaceAll(/[\p{Cc}\s]+/gu, " ").trim()) {
    bytes += Buffer.byteLength(char);
    if (bytes > ROOT_REQUEST_THREAD_MAX_BYTES) break;
    name += char;
  }
  return name;
};

const commandText = (command: RootCommand) => [command.program, ...command.args].join(" ");

/** systemctl only passes the order on, so ending it at the time limit stops nothing. */
const timedOutNote = ({ program, args }: RootCommand) =>
  program === "/usr/bin/systemctl"
    ? `No answer after 5 minutes. systemd may still be doing this. Look at the state first with \`systemctl status ${args.at(-1) ?? ""}\`, which needs no root. Don't ask again before that.`
    : "The command was still running after 5 minutes and was ended. What it did until then stays done, so look before you ask again.";

const resultOfDone = (command: RootCommand, done: RootChecker.RootDone): RootResult => {
  const notes = [
    ...(done.timedOut ? [timedOutNote(command)] : []),
    ...(done.cutBytes > 0
      ? [`The first ${done.cutBytes} bytes of the output are missing; this is its end.`]
      : []),
  ];
  return {
    status: "done",
    exitCode: done.exitCode,
    ...(done.signal === null ? {} : { signal: done.signal }),
    output: done.output,
    ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
  };
};

const doneWhy = (done: RootChecker.RootDone) =>
  done.timedOut
    ? "No answer after 5 minutes. It may still be going on."
    : done.signal !== null
      ? `Ended by signal ${done.signal}.`
      : undefined;

/** What a result reads as when it arrives as a message. */
const followUpText = (command: RootCommand, result: RootResult): string => {
  const name = `\`${commandText(command)}\``;
  if (result.status !== "done")
    return `Your request to run ${name} as root ended: ${result.status}. ${result.note}`;
  const cut = result.output.length > FOLLOW_UP_OUTPUT_CHARS;
  const output = cut ? result.output.slice(-FOLLOW_UP_OUTPUT_CHARS) : result.output;
  const how =
    result.exitCode === null ? `ended by signal ${result.signal}` : `exit code ${result.exitCode}`;
  return [
    `Your request to run ${name} as root was approved, and it ran: ${how}.`,
    ...(result.note === undefined ? [] : [result.note]),
    ...(cut ? [`Only the last ${FOLLOW_UP_OUTPUT_CHARS} characters of the output follow.`] : []),
    output === "" ? "It printed nothing." : `Output:\n${output}`,
  ].join("\n\n");
};

const make = Effect.gen(function* () {
  const checker = yield* RootChecker.RootChecker;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const hostname = yield* HostProcess.Hostname;
  const sql = yield* SqlClient.SqlClient;
  const scope = yield* Effect.scope;
  const open = new Map<string, Open>();

  const record = (ref: CardRef, card: RootRequestCard, followUp: boolean) =>
    threads.dispatch({
      type: "root_request.record",
      commandId: CommandId.make(
        `root-request:${ref.turnItemId}:${card.rootStatus}${followUp ? ":follow-up" : ""}`,
      ),
      ...ref,
      card,
      ...(followUp ? { followUp: true as const } : {}),
    });

  const readCard = (ref: Pick<CardRef, "threadId" | "turnItemId">) =>
    threads
      .getThreadRecords(ref.threadId, ["turnItems"], {
        turnItemTypes: ["root_request"],
        messageRoles: [],
      })
      .pipe(
        Effect.map(({ turnItems }) => {
          const item = turnItems.find((candidate) => candidate.id === ref.turnItemId);
          return item?.type === "root_request" ? item : undefined;
        }),
      );

  /** Reaches the agent even though its call is over. After Stop it waits for the next turn. */
  const sendFollowUp = Effect.fnUntraced(function* (
    ref: CardRef,
    command: RootCommand,
    result: RootResult,
  ) {
    const { runs } = yield* threads.getThreadRecords(ref.threadId, ["runs"], {
      runIds: [ref.runId],
      messageRoles: [],
    });
    const stopped = runs.find((run) => run.id === ref.runId)?.status === "interrupted";
    const worked = result.status === "done" && result.exitCode === 0;
    const message = {
      commandId: CommandId.make(`root-request:${ref.turnItemId}:message`),
      messageId: MessageId.make(`message:root-request:${ref.turnItemId}`),
      threadId: ref.threadId,
      text: followUpText(command, result),
    } as const;
    if (stopped) {
      return yield* threads.dispatch({
        ...message,
        type: "message.record",
        delivery: { wake: "next" },
      });
    }
    return yield* threads.dispatch({
      ...message,
      type: "message.dispatch",
      notification: {
        source: { kind: "background_task" },
        sourceRunId: ref.runId,
        outcome: worked ? "completed" : result.status === "declined" ? "cancelled" : "failed",
        summary:
          result.status === "done"
            ? "The root command ran"
            : result.status === "unknown"
              ? "It isn't known whether the root command ran"
              : "The root command did not run",
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const logged = <A, E>(what: string, effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.tapCause((cause) => Effect.logWarning(`Root request: could not ${what}`, cause)),
      Effect.exit,
    );

  /**
   * Ends the card and hands the result to the waiting call, or to the thread. `quiet` when the
   * user closed the card by what they did, so no message may start a turn over it.
   */
  const settle = (entry: Open, end: Partial<RootRequestCard>, result: RootResult, quiet = false) =>
    entry.lock.withPermits(1)(
      Effect.gen(function* () {
        const { request: _, ...card } = entry.card;
        entry.card = { ...card, ...end };
        // The message goes first: a restart in between sends it again, under the same id.
        if (entry.followUp && !quiet) {
          yield* logged("send the result", sendFollowUp(entry.ref, card, result));
        }
        yield* logged("record its end", record(entry.ref, entry.card, entry.followUp));
        yield* Deferred.succeed(entry.result, result);
      }),
    );

  const settleRefusal = (entry: Open, { code, why }: RootChecker.RootRefusal) => {
    const rootStatus =
      code === "declined" ? "declined" : code === "expired" ? "closed" : ("refused" as const);
    return settle(entry, { rootStatus, why }, { status: rootStatus, note: why });
  };

  /**
   * Ends once the card is no longer pending: Stop, a new message from the user, settling, or an
   * answer being recorded right now. Only `endUnanswered` tells which.
   */
  const closedElsewhere = Effect.fnUntraced(function* (entry: Open) {
    while (true) {
      const item = yield* readCard(entry.ref).pipe(Effect.option);
      if (Option.isSome(item) && item.value?.rootStatus !== "pending") return "closed" as const;
      yield* Effect.sleep(CARD_POLL_INTERVAL);
    }
  });

  /** Whether the request ended without an answer. From then on no answer counts. */
  const endUnanswered = (entry: Open) =>
    entry.lock.withPermits(1)(
      Effect.map(Deferred.isDone(entry.decided), (decided) => {
        if (!decided) entry.ended = true;
        return !decided;
      }),
    );

  /** Follows one request to its end. */
  const follow = Effect.fnUntraced(function* (entry: Open) {
    // Read once by a fiber of its own: a read that loses the race would take the reply with it.
    const reply = yield* Effect.forkChild(Effect.result(entry.ask.outcome));
    const answer = yield* Effect.raceAllFirst([
      Deferred.await(entry.decided),
      Fiber.join(reply),
      closedElsewhere(entry),
      Effect.sleep(GIVE_UP_AFTER).pipe(Effect.as("gave-up" as const)),
    ]);
    const unanswered = yield* endUnanswered(entry);
    if (unanswered && typeof answer === "string") {
      const why = answer === "closed" ? WHY.closed : WHY.gaveUp;
      return yield* settle(
        entry,
        { rootStatus: "closed", why },
        { status: "closed", note: why },
        answer === "closed",
      );
    }
    if (unanswered && Result.isResult(answer)) {
      if (Result.isSuccess(answer) && answer.success.type === "refused")
        return yield* settleRefusal(entry, answer.success);
      const why = WHY.lostBefore;
      return yield* settle(entry, { rootStatus: "closed", why }, { status: "closed", note: why });
    }
    const outcome = yield* Fiber.join(reply);
    if (Result.isSuccess(outcome)) {
      const end = outcome.success;
      if (end.type === "refused") return yield* settleRefusal(entry, end);
      const why = doneWhy(end);
      return yield* settle(
        entry,
        {
          rootStatus: "done",
          ...(end.exitCode === null ? {} : { exitCode: end.exitCode }),
          ...(why === undefined ? {} : { why }),
        },
        resultOfDone(entry.card, end),
      );
    }
    if ((yield* Deferred.await(entry.decided)).type === "decline") {
      const why = "The user declined.";
      return yield* settle(
        entry,
        { rootStatus: "declined", why },
        { status: "declined", note: why },
      );
    }
    yield* settle(
      entry,
      { rootStatus: "unknown", why: `${WHY.lostAfter} The machine's log has the result.` },
      { status: "unknown", note: `${WHY.lostAfter} ${LOG_NOTE}` },
    );
  });

  const refused = (message: string) => new RootRequestRefusedError({ message });

  const start = Effect.fnUntraced(function* (input: Asked) {
    const records = yield* threads
      .getThreadRecords(input.threadId, ["runs"], { messageRoles: [] })
      .pipe(Effect.mapError(() => refused("Could not read this thread.")));
    const run = ThreadManagementService.latestActiveRun(records);
    if (
      run === undefined ||
      run.rootNodeId === null ||
      run.providerInstanceId !== input.providerInstanceId
    ) {
      return yield* refused("Asking for a root command requires an active run in this thread.");
    }
    const nodeId = run.rootNodeId;
    const { program, args, reason } = input;
    const requestScope = yield* Scope.fork(scope);
    return yield* Effect.gen(function* () {
      const ask = yield* checker
        .ask({ program, args, reason, thread: threadNameForChecker(records.thread.title) })
        .pipe(
          Scope.provide(requestScope),
          Effect.mapError((error) => refused(`${error.message} Nothing ran.`)),
        );
      if ("type" in ask) return ask;
      const entry: Open = {
        ref: {
          threadId: input.threadId,
          runId: run.id,
          nodeId,
          turnItemId: TurnItemId.make(`turn-item:root-request:${yield* random.uuidV4()}`),
        },
        ask,
        decided: yield* Deferred.make<RootRequestAnswerInput["answer"]>(),
        lock: yield* Semaphore.make(1),
        card: {
          program,
          args,
          reason,
          rootStatus: "pending",
          request: Base64.encode(ask.request),
        },
        ended: false,
        followUp: false,
        result: yield* Deferred.make<RootResult>(),
      };
      open.set(entry.ref.turnItemId, entry);
      yield* record(entry.ref, entry.card, false).pipe(
        Effect.mapError(() => refused("Could not show the request. Nothing ran.")),
        Effect.tapError(() => Effect.sync(() => open.delete(entry.ref.turnItemId))),
      );
      yield* follow(entry).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => open.delete(entry.ref.turnItemId)).pipe(
            Effect.andThen(Scope.close(requestScope, exit)),
          ),
        ),
        Effect.forkIn(scope),
      );
      return entry;
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && !("type" in exit.value)
          ? Effect.void
          : Scope.close(requestScope, exit),
      ),
    );
  });

  /** From here on the result goes to the thread, unless it is there already. */
  const stopWaiting = (entry: Open) =>
    entry.lock.withPermits(1)(
      Effect.gen(function* () {
        if (yield* Deferred.isDone(entry.result)) return yield* Deferred.await(entry.result);
        entry.followUp = true;
        yield* logged("record that the call ended", record(entry.ref, entry.card, true));
        return {
          status: "waiting",
          note: "The user hasn't answered yet. The result comes to this thread as a message. Go on with other work or end your turn; don't ask again.",
        } satisfies RootResult;
      }),
    );

  const request: RootRequests["Service"]["request"] = Effect.fn("RootRequests.request")((input) =>
    // No gap between the open card and the wait, or a call cut off right there would lose it.
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // A request made before the list is read would count as left over.
        yield* Deferred.await(leftoversListed);
        const started = yield* start(input);
        if ("type" in started) {
          yield* Effect.annotateCurrentSpan({ "root_request.refusal": started.code });
          return started.code === "declined"
            ? { status: "declined", note: started.why }
            : { status: "refused", note: started.why };
        }
        const result = yield* restore(
          Deferred.await(started.result).pipe(Effect.timeoutOption(input.waitFor)),
        ).pipe(
          // The client gave up on the call, or the user stopped it. The request goes on alone.
          Effect.onInterrupt(() => stopWaiting(started)),
        );
        return Option.isSome(result) ? result.value : yield* stopWaiting(started);
      }),
    ),
  );

  const answer: RootRequests["Service"]["answer"] = Effect.fn("RootRequests.answer")(
    function* (input) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.thread_id": input.threadId,
        "root_request.answer": input.answer.type,
      });
      const entry = open.get(input.turnItemId);
      if (entry === undefined || entry.ref.threadId !== input.threadId)
        return yield* new RootRequestError({ reason: "ended" });
      yield* entry.lock.withPermits(1)(
        Effect.gen(function* () {
          if (yield* Deferred.isDone(entry.decided)) {
            // The phone lost our first reply and sends the same answer again.
            const first = yield* Deferred.await(entry.decided);
            const same =
              first.type === "approve" && input.answer.type === "approve"
                ? first.signature === input.answer.signature
                : first.type === input.answer.type;
            return same ? undefined : yield* new RootRequestError({ reason: "already_answered" });
          }
          if (entry.ended) return yield* new RootRequestError({ reason: "ended" });
          if (input.answer.type === "decline") {
            yield* Deferred.succeed(entry.decided, input.answer);
            return yield* entry.ask.decline;
          }
          const signature = yield* Base64.decode(input.answer.signature).pipe(
            Effect.fromResult,
            Effect.mapError((cause) => new RootRequestError({ reason: "ended", cause })),
          );
          // Recorded before the checker gets it. If T3 Code dies in between, the card says that
          // the command may have run, which is the safe side.
          const { request: _, ...card } = entry.card;
          const approved = { ...card, rootStatus: "approved" as const };
          yield* record(entry.ref, approved, entry.followUp).pipe(
            Effect.mapError((cause) => new RootRequestError({ reason: "record_failed", cause })),
          );
          // Stop may have closed the card just before. Then nothing goes to the checker.
          const stored = yield* readCard(entry.ref).pipe(
            Effect.mapError((cause) => new RootRequestError({ reason: "record_failed", cause })),
          );
          if (stored?.rootStatus !== "approved")
            return yield* new RootRequestError({ reason: "ended" });
          entry.card = approved;
          yield* Deferred.succeed(entry.decided, input.answer);
          yield* entry.ask.sign(signature);
        }).pipe(Effect.uninterruptible),
      );
    },
  );

  const setup: RootRequests["Service"]["setup"] = Effect.gen(function* () {
    if (!(yield* checker.isInstalled)) return { identity: null };
    return { identity: yield* checker.identity };
  }).pipe(
    Effect.mapError((cause) => new RootRequestError({ reason: "unreachable", cause })),
    Effect.withSpan("RootRequests.setup"),
  );

  const savePhoneKey: RootRequests["Service"]["savePhoneKey"] = Effect.fn(
    "RootRequests.savePhoneKey",
  )(function* ({ publicKey }) {
    if (!(yield* checker.isInstalled))
      return yield* new RootRequestError({ reason: "not_installed" });
    const keyFile = path.join(config.stateDir, "phone-key.pub");
    yield* fileSystem
      .writeFileString(keyFile, `${publicKey}\n`)
      .pipe(Effect.mapError((cause) => new RootRequestError({ reason: "save_failed", cause })));
    return { hostname, keyFile };
  });

  // Nothing can answer a request from before a restart: its connection is gone.
  const leftoversListed = yield* Deferred.make<void>();
  const listLeftovers = sql<{ readonly thread_id: string; readonly turn_item_id: string }>`
    SELECT thread_id, turn_item_id FROM orchestration_v2_projection_turn_items
      INDEXED BY orchestration_v2_projection_turn_items_active_run_idx
    WHERE status IN ('pending', 'running', 'waiting') AND type = 'root_request'
  `.pipe(Effect.ensuring(Deferred.succeed(leftoversListed, undefined)));
  const endLeftovers = Effect.gen(function* () {
    for (const row of yield* listLeftovers) {
      const item = yield* readCard({
        threadId: ThreadId.make(row.thread_id),
        turnItemId: TurnItemId.make(row.turn_item_id),
      });
      if (item === undefined || item.runId === null || item.nodeId === null) continue;
      const ref = {
        threadId: item.threadId,
        runId: item.runId,
        nodeId: item.nodeId,
        turnItemId: item.id,
      };
      const { program, args, reason } = item;
      const approved = item.rootStatus === "approved";
      const result: RootResult = approved
        ? { status: "unknown", note: `${WHY.restartAfter} ${LOG_NOTE}` }
        : { status: "closed", note: `${WHY.restartBefore} Ask again if it is still needed.` };
      if (approved || item.followUp === true) {
        yield* logged("send the result", sendFollowUp(ref, { program, args, reason }, result));
      }
      yield* logged(
        "record its end",
        record(
          ref,
          {
            program,
            args,
            reason,
            rootStatus: approved ? "unknown" : "closed",
            why: approved
              ? `${WHY.restartAfter} The machine's log has the result.`
              : WHY.restartBefore,
          },
          item.followUp === true,
        ),
      );
    }
  });
  yield* logged("end the requests from before the restart", endLeftovers).pipe(Effect.forkScoped);

  return RootRequests.of({ request, answer, setup, savePhoneKey });
});

export const layer = Layer.effect(RootRequests, make);
