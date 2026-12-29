import { describe, expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  EventId,
  GuestMessageId,
  MessageId,
  NodeId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import {
  makeMessage,
  makeProviderSession,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import {
  type ClientSender,
  editedSender,
  type MessageSender,
  questionReplySender,
  senderOf,
  stampCommand,
  withClientSender,
} from "./messageSender.ts";
import { CommandSentByPerson } from "./CommandPolicy.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const phoneSession = {
  sessionId: AuthSessionId.make("session-phone"),
  method: "dpop-access-token",
  subject: "one-time-token",
  deviceType: "mobile",
  proofKeyThumbprint: "thumbprint-phone",
} as const;
const receivedAt = "2026-01-01T10:00:00.000Z";
const phone = {
  ...phoneSession,
  receivedAt: DateTime.makeUnsafe(receivedAt),
} satisfies ClientSender;
/** The stamp of a message the phone sent. */
const sentByPhone = { version: 1, sentBy: phoneSession, receivedAt } as const;

const encodeWireProjection = Schema.encodeEffect(
  Schema.toCodecJson(OrchestrationV2ThreadProjection),
);
const encodeWireEvent = Schema.encodeEffect(Schema.toCodecJson(OrchestrationV2StoredEvent));

const layerRuntime = Layer.unwrap(
  Effect.sync(() => {
    const layerDatabase = SqlitePersistence.layerMemory;
    return ProviderReplayHarness.layerWithRegistry(
      { name: "message-sender" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ).pipe(Layer.merge(OrchestrationEventStore.layer.pipe(Layer.provideMerge(layerDatabase))));
  }),
);

const storedStamp = Effect.fnUntraced(function* (messageId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly stamp: string | null }>`
    SELECT payload_json -> '$.senderStamp' AS stamp
    FROM orchestration_v2_projection_messages WHERE message_id = ${messageId}`;
  expect(rows, messageId).toHaveLength(1);
  return rows[0]!.stamp === null ? null : JSON.parse(rows[0]!.stamp);
});

describe("who sent a message", () => {
  const send = {
    type: "message.dispatch",
    commandId: CommandId.make("send"),
    threadId: ThreadId.make("thread"),
    messageId: MessageId.make("message"),
    text: "yes",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "mobile",
  } satisfies OrchestrationV2Command;

  it("comes from the server's session, never from the command", () => {
    const claimed = { ...phoneSession, sessionId: "claimed" };
    const claim = { version: 1, sentBy: claimed, receivedAt: "2001-01-01T00:00:00.000Z" };
    const claiming = { ...send, ...claim, senderStamp: claim, client: claimed };
    expect(senderOf(stampCommand(claiming, undefined))).toBeUndefined();
    expect(senderOf(stampCommand(claiming, phone))).toEqual(sentByPhone);
  });

  it("keeps the client's word that a person typed the text, and only when it gave it", () => {
    const vouching = { ...send, typedByPerson: true };
    expect(senderOf(stampCommand(vouching, phone))).toEqual({
      ...sentByPhone,
      typedByPerson: true,
    });
    expect(senderOf(stampCommand({ ...send, typedByPerson: false }, phone))).toEqual({
      ...sentByPhone,
    });
    // An agent's tool can say it too, but it comes in on no client session.
    expect(senderOf(stampCommand(vouching, undefined))).toBeUndefined();
  });

  it("accepts only canonical client times and never vouches for an unseen transcript", () => {
    const tappedAt = "2026-01-01T09:58:00.000Z";
    const input = { ...send, typedByPerson: true, spokenUnseen: true };
    expect(senderOf(stampCommand({ ...input, tappedAt }, phone))).toEqual({
      ...sentByPhone,
      tappedAt,
      spokenUnseen: true,
    });
    for (const invalid of [
      undefined,
      null,
      0,
      {},
      ["bad"],
      "yesterday",
      "2026-02-30T00:00:00.000Z",
      "2026-01-01",
      "2026-01-01T00:00:00.000+01:00",
      "+999999-01-01T00:00:00.000Z",
    ]) {
      expect(senderOf(stampCommand({ ...input, tappedAt: invalid }, phone))).toEqual({
        ...sentByPhone,
        spokenUnseen: true,
      });
    }
  });

  it("discards composer claims for programs, guests, schedules and cards", () => {
    for (const marks of [{ typedByPerson: true }, { spokenUnseen: true }]) {
      const input = { ...send, ...marks, tappedAt: receivedAt };
      const bot = { ...phone, deviceType: "bot" as const };
      expect(senderOf(stampCommand(input, bot))).toEqual({
        ...sentByPhone,
        sentBy: { ...phoneSession, deviceType: "bot" },
      });
      for (const command of [
        { ...input, createdBy: "agent" as const },
        { ...input, creationSource: "mcp" as const },
        { ...input, creationSource: "html_card" as const },
        { ...input, scheduledTaskId: ScheduledTaskId.make("scheduled") },
        { ...input, senderThreadId: send.threadId },
      ])
        expect(senderOf(stampCommand(command, phone))).toEqual(sentByPhone);
      expect(
        senderOf(stampCommand({ ...input, guestMessageId: GuestMessageId.make("guest") }, phone)),
      ).toBeUndefined();
    }
  });

  it.each([
    ["one session that vouches for every other edit", [phone, phone], [true, false]],
    [
      "two sessions that vouch for all of them",
      [phone, { ...phone, subject: "tablet" }],
      [true, true],
    ],
  ])("folds the oldest edits of %s into one that vouches for nothing", (_name, by, vouches) => {
    const sender = (count: number) => {
      const message: OrchestrationV2ConversationMessage = withClientSender(
        makeMessage(send.threadId, send.messageId, DateTime.makeUnsafe(0), { role: "user" }),
        phone,
        { typedByPerson: true },
      );
      for (let edit = 1; edit <= count; edit++) {
        const command = stampCommand(
          {
            type: "queued-run.edit",
            commandId: CommandId.make("edit"),
            threadId: send.threadId,
            runId: RunId.make("run"),
            text: "yes",
            typedByPerson: vouches[edit % 2]!,
          },
          { ...by[edit % 2]!, sessionId: AuthSessionId.make(`session-${by[edit % 2]!.subject}`) },
        );
        Object.assign(message, editedSender(message, command, DateTime.makeUnsafe(edit)));
      }
      return senderOf(message)!;
    };
    const full = sender(20);
    expect(full.edits).toHaveLength(20);
    expect(full.edits!.some((edit) => edit.earlier !== undefined)).toBe(false);

    const capped = sender(50);
    expect(capped).toMatchObject({ ...sentByPhone, typedByPerson: true });
    expect(capped.edits).toHaveLength(20);
    expect(capped.edits![0]).toEqual({ at: "1970-01-01T00:00:00.031Z", earlier: 31 });
    // The newest are as they were.
    expect(capped.edits!.at(-1)!.at).toBe("1970-01-01T00:00:00.050Z");
    expect(capped.edits!.every((edit) => edit.typedByPerson)).toBe(false);
  });

  it("leaves out what the session does not say", () => {
    const { proofKeyThumbprint: _key, ...unbound } = phone;
    expect(senderOf(stampCommand(send, { ...unbound, deviceType: "unknown" }))?.sentBy).toEqual({
      sessionId: phone.sessionId,
      method: phone.method,
      subject: phone.subject,
    });
  });

  it("is not the person who passed a guest's words on", () => {
    const guest = { ...send, guestMessageId: GuestMessageId.make("guest-message") };
    expect(senderOf(stampCommand(guest, phone))).toBeUndefined();
  });
});

it.effect("a person's dispatch starts nothing that counts as that person", () => {
  const inside: Array<boolean> = [];
  const forked: Array<Deferred.Deferred<boolean>> = [];
  const layer = ProviderReplayHarness.layerWithRegistry(
    { name: "message-sender-person" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: SqlitePersistence.layerMemory,
      runEffectWorker: false,
      wrapProjectionStore: (store) => ({
        ...store,
        getThreadRecords: (threadId, fields, filter) =>
          Effect.gen(function* () {
            inside.push(yield* CommandSentByPerson);
            const seen = yield* Deferred.make<boolean>();
            forked.push(seen);
            yield* Effect.forkDetach(Deferred.completeWith(seen, CommandSentByPerson));
            return yield* store.getThreadRecords(threadId, fields, filter);
          }),
      }),
    },
  );
  return Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("person");
    const runId = RunId.make("run:person");
    const message = makeMessage(threadId, MessageId.make("person:queued"), now, {
      runId,
      role: "user",
      text: "first words",
    });
    yield* sink.write({
      events: [
        threadCreatedEvent("person:thread", makeThread(threadId, now), now),
        messageUpdatedEvent("person:message", message, now),
        runEvent(
          "person:run",
          "run.created",
          makeRun(threadId, runId, now, {
            ordinal: 1,
            userMessageId: message.id,
            status: "queued",
            queuePosition: 1,
          }),
          now,
        ),
      ],
    });
    const edit = (text: string) =>
      orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make(text),
        threadId,
        runId,
        text,
      });
    const text = orchestrator
      .getThreadProjection(threadId)
      .pipe(Effect.map(({ messages }) => messages[0]?.text));

    expect((yield* edit("not a person's").pipe(Effect.result))._tag).toBe("Failure");
    expect(yield* text).toBe("first words");
    inside.length = 0;
    forked.length = 0;
    yield* edit("a person's").pipe(Effect.provideService(CommandSentByPerson, true));
    expect(yield* text).toBe("a person's");
    expect(inside.length).toBeGreaterThan(0);
    expect(new Set(inside)).toEqual(new Set([false]));
    expect(new Set(yield* Effect.forEach(forked, Deferred.await))).toEqual(new Set([false]));
  }).pipe(Effect.provide(layer));
});

it.effect("keeps the stamp in the database and out of every wire encoding", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const eventLog = yield* OrchestrationEventStore.OrchestrationEventStore;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("stored");
    const message = makeMessage(threadId, MessageId.make("stamped"), now, { role: "user" });
    const sender: MessageSender = { ...sentByPhone, typedByPerson: true };
    yield* sink.write({
      events: [
        threadCreatedEvent("stored:thread", makeThread(threadId, now), now),
        messageUpdatedEvent(
          "stored:stamped",
          withClientSender(message, phone, { typedByPerson: true }),
          now,
        ),
        messageUpdatedEvent("stored:old", { ...message, id: MessageId.make("old") }, now),
      ],
    });
    expect(yield* storedStamp("stamped")).toEqual(sender);
    expect(yield* storedStamp("old")).toBeNull();

    const projection = yield* orchestrator.getThreadProjection(threadId);
    const loaded = projection.messages.find(({ id }) => id === message.id)!;
    expect(senderOf(loaded)).toEqual(sender);
    const events = yield* eventLog.readAgentEvents({ threadId }).pipe(Stream.runCollect);
    const logged = events.find(({ event }) => event.id === "stored:stamped")!;
    expect(senderOf(logged.event.payload)).toEqual(sender);

    // An update that never mentions the stamp keeps it, as recovery's do.
    yield* sink.write({
      events: [messageUpdatedEvent("stored:again", { ...loaded, updatedAt: now }, now)],
    });
    expect(yield* storedStamp("stamped")).toEqual(sender);

    const out = [
      yield* encodeWireProjection(projection),
      yield* encodeWireEvent(logged),
      // A way out that skips the schemas.
      projection,
      logged,
    ].map((value) => JSON.stringify(value));
    for (const text of out) {
      expect(text).toContain("stamped");
      for (const secret of [
        phone.proofKeyThumbprint,
        phone.sessionId,
        "senderStamp",
        "typedByPerson",
        receivedAt,
      ]) {
        expect(text.includes(secret), secret).toBe(false);
      }
    }

    // A stamp from a newer server costs its reader the stamp, not the message.
    yield* sql`UPDATE orchestration_v2_projection_messages
      SET payload_json = json_set(payload_json, '$.senderStamp.version', 2)
      WHERE message_id = 'stamped'`;
    const { messages } = yield* orchestrator.getThreadProjection(threadId);
    const newer = messages.find(({ id }) => id === message.id)!;
    expect(newer.text).toBe(message.text);
    expect(senderOf(newer)).toBeUndefined();
  }).pipe(Effect.provide(layerRuntime)),
);

it.each([
  ["an option's value", { ship: "ship" }, "picked"],
  ["an option's label", { ship: "Wait" }, "picked"],
  ["several options", { ship: ["ship", "Wait"] }, "picked"],
  ["no option of a checklist", { ship: [] }, "picked"],
  ["an untouched prefill", { plan: "Deploy on green" }, "picked"],
  ["own words", { ship: "Not until the fix is in" }, "typed"],
  ["an option and own words", { ship: ["ship", "after lunch"] }, "both"],
  ["a reworked prefill", { plan: "Deploy on green, slowly" }, undefined],
  ["nothing", {}, undefined],
] as const)("an answer of %s reads as its words' origin", (_name, answers, input) => {
  const reply = questionReplySender(
    {
      type: "runtime-request.respond",
      commandId: CommandId.make("answer"),
      threadId: ThreadId.make("thread"),
      requestId: RuntimeRequestId.make("request"),
    },
    [
      { id: "ship", options: [{ label: "Ship it", value: "ship" }, { label: "Wait" }] },
      { id: "plan", options: [], initialAnswer: "Deploy on green" },
    ],
    answers,
  );
  expect(senderOf(reply)).toEqual({
    version: 1,
    answer: { to: "question", ...(input === undefined ? {} : { input }) },
  });
});

/** A request the provider waits on: a question with one option, or an approval. */
const pendingRequest = (
  threadId: ThreadId,
  sessionId: ProviderSessionId,
  name: string,
  kind: "user_input" | "command",
  now: DateTime.Utc,
): ReadonlyArray<OrchestrationV2DomainEvent> => {
  const nodeId = NodeId.make(`node:${name}`);
  const requestId = RuntimeRequestId.make(name);
  const runId = RunId.make("run:asked");
  const base = { threadId, nodeId, occurredAt: now };
  const unbound = { providerTurnId: null, nativeItemRef: null, providerThreadId: null };
  const question = kind === "user_input";
  return [
    {
      ...base,
      id: EventId.make(`node:${name}`),
      type: "node.updated",
      payload: {
        ...unbound,
        id: nodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: question ? "user_input_request" : "approval_request",
        status: "waiting",
        countsForRun: false,
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    },
    {
      ...base,
      id: EventId.make(`request:${name}`),
      type: "runtime-request.updated",
      payload: {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind,
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId: sessionId,
          ...(question ? {} : { supportsFeedback: true }),
        },
        createdAt: now,
        resolvedAt: null,
      },
    },
    ...(question
      ? [
          {
            ...base,
            id: EventId.make(`item:${name}`),
            type: "turn-item.updated" as const,
            payload: {
              ...unbound,
              id: TurnItemId.make(`item:${name}`),
              type: "user_input_request" as const,
              threadId,
              runId,
              nodeId,
              parentItemId: null,
              ordinal: 1,
              status: "waiting" as const,
              title: null,
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              requestId,
              questions: [
                {
                  id: "choice",
                  header: "Confirm",
                  question: "Send now?",
                  options: [{ label: "Send it", description: "Send now" }],
                },
              ],
            },
          },
        ]
      : []),
  ];
};

it.effect("marks the replies the server writes out, whoever gave them", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("asked");
    const sessionId = ProviderSessionId.make("session:asked");
    yield* sink.write({
      events: [
        threadCreatedEvent("asked:thread", makeThread(threadId, now), now),
        {
          id: EventId.make("asked:session"),
          type: "provider-session.attached",
          threadId,
          occurredAt: now,
          payload: makeProviderSession(sessionId, now),
        },
        ...pendingRequest(threadId, sessionId, "option", "user_input", now),
        ...pendingRequest(threadId, sessionId, "submit", "user_input", now),
        ...pendingRequest(threadId, sessionId, "agent", "user_input", now),
        ...pendingRequest(threadId, sessionId, "declined", "command", now),
      ],
    });
    const respond = (name: string) => ({
      type: "runtime-request.respond" as const,
      commandId: CommandId.make(`respond:${name}`),
      threadId,
      requestId: RuntimeRequestId.make(name),
      createdBy: "user" as const,
      creationSource: "mobile" as const,
    });
    const answers = { choice: "Send it" };
    yield* orchestrator.dispatch(stampCommand({ ...respond("option"), answers }, phone));
    yield* orchestrator.dispatch(stampCommand({ ...respond("submit"), answers }, phone));
    yield* orchestrator.dispatch({
      ...respond("agent"),
      answers,
      createdBy: "agent",
      creationSource: "mcp",
    });
    yield* orchestrator.dispatch(
      stampCommand({ ...respond("declined"), decision: "decline", feedback: "use the api" }, phone),
    );

    const picked = yield* storedStamp("async-answer:option");
    expect(picked).toStrictEqual({
      ...sentByPhone,
      answer: { to: "question", input: "picked" },
    });
    expect(yield* storedStamp("async-answer:submit")).toStrictEqual(picked);
    expect(yield* storedStamp("async-answer:agent")).toEqual({
      version: 1,
      answer: { to: "question", input: "picked" },
    });
    expect(yield* storedStamp("approval-feedback:declined")).toEqual({
      ...sentByPhone,
      answer: { to: "approval", input: "typed" },
    });
  }).pipe(Effect.provide(layerRuntime)),
);
