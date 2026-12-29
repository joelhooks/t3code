import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthTokenExchangeGrantType,
} from "@t3tools/contracts/auth";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as UrlParams from "effect/http/UrlParams";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as RealServer from "../../testkit/RealServer.ts";

type World = RealServer.RealServer["Service"];

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeAs = <A>(schema: Schema.Codec<A, unknown>, value: unknown) =>
  decodeJson(value).pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)));

/** What a client that wants to pass for another device might send. */
const FORGED = {
  sessionId: "forged-session",
  subject: "forged-subject",
  method: "dpop-access-token",
  deviceType: "desktop",
  proofKeyThumbprint: "forged-thumbprint",
  receivedAt: "2001-01-01T00:00:00.000Z",
};
const forged = {
  ...FORGED,
  senderStamp: { version: 1, sentBy: FORGED, receivedAt: FORGED.receivedAt },
  sentBy: FORGED,
  session: FORGED,
  client: FORGED,
};

/** A paired app that holds its own device key, talking to the server in raw JSON. */
const pairDevice = Effect.fn("pairDevice")(function* (
  world: World,
  server: RealServer.Running,
  deviceType: "mobile" | "tablet" | "desktop",
  /** The older route's ticket is not bound to the key, so its socket carries no proof of it. */
  ticketRoute: "/api/auth/websocket-ticket/rpc" | "/api/auth/websocket-ticket",
) {
  const http = yield* HttpClient.HttpClient;
  const key = makeDpopKey();
  /** Everything the server sent this device, from every route. */
  const received: Array<string> = [];
  const request = Effect.fnUntraced(function* (
    method: "GET" | "POST",
    path: string,
    token: string,
    options: { readonly body?: UrlParams.UrlParams; readonly bootstrap?: true } = {},
  ) {
    const url = `${server.origin}${path}`;
    const iat = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
    const response = yield* http.execute(
      HttpClientRequest.make(method)(url, {
        headers: {
          dpop: key.sign({ method, url, token, iat }),
          [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION),
          ...(options.bootstrap ? {} : { authorization: `DPoP ${token}` }),
        },
        ...(options.body === undefined ? {} : { body: HttpBody.urlParams(options.body) }),
      }),
    );
    const text = yield* response.text;
    expect(response.status, `${method} ${path}: ${text.slice(0, 300)}`).toBe(200);
    return text;
  });

  const { credential } = yield* decodeAs(
    Schema.Struct({ credential: Schema.String }),
    yield* world.cli(["auth", "pairing", "create", "--json"]),
  );
  const { access_token: token } = yield* decodeAs(
    Schema.Struct({ access_token: Schema.String }),
    yield* request("POST", "/oauth/token", credential, {
      bootstrap: true,
      body: UrlParams.fromInput({
        grant_type: AuthTokenExchangeGrantType,
        subject_token: credential,
        subject_token_type: AuthEnvironmentBootstrapTokenType,
        requested_token_type: AuthAccessTokenType,
        client_label: "Test device",
        client_device_type: deviceType,
      }),
    }),
  );
  const { sessionId } = yield* decodeAs(
    Schema.Struct({ sessionId: Schema.String }),
    yield* request("GET", "/api/auth/session", token),
  );
  const { ticket } = yield* decodeAs(
    Schema.Struct({ ticket: Schema.String }),
    yield* request("POST", ticketRoute, token),
  );

  const socketUrl = new URL("/ws", server.origin);
  socketUrl.searchParams.set("orchestrationProtocol", String(ORCHESTRATION_PROTOCOL_VERSION));
  socketUrl.searchParams.set("wsTicket", ticket);
  socketUrl.searchParams.set(
    "dpop",
    key.sign({
      method: "GET",
      url: `${server.origin}/ws`,
      token: ticket,
      iat: Math.floor((yield* Clock.currentTimeMillis) / 1_000),
    }),
  );
  const waiting = new Map<string, (frame: unknown) => void>();
  const socket = yield* Effect.acquireRelease(
    Effect.callback<WebSocket>((resume) => {
      const opened = new WebSocket(socketUrl.href.replace("http", "ws"));
      opened.addEventListener("open", () => resume(Effect.succeed(opened)));
      opened.addEventListener("error", () => resume(Effect.die("The socket was refused.")));
    }),
    (opened) => Effect.sync(() => opened.close()),
  );
  socket.addEventListener("message", ({ data }) => {
    const text = String(data);
    received.push(text);
    for (const frame of [JSON.parse(text)].flat()) {
      if (frame._tag === "Chunk") {
        socket.send(JSON.stringify({ _tag: "Ack", requestId: frame.requestId }));
      }
      if (frame._tag === "Exit") waiting.get(frame.requestId)?.(frame.exit);
    }
  });
  let requests = 0;
  const send = (tag: string, payload: unknown) => {
    const id = String(requests++);
    socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    return id;
  };
  const call = (tag: string, payload: unknown) =>
    Effect.callback<unknown>((resume) => {
      waiting.set(send(tag, payload), (exit) => resume(Effect.succeed(exit)));
    }).pipe(
      Effect.tap((exit) => {
        expect(exit, tag).toMatchObject({ _tag: "Success" });
        return Effect.void;
      }),
    );
  /** Sends what the server should refuse, and returns all it answered. */
  const refused = (tag: string, payload: unknown) =>
    Effect.callback<unknown>((resume) => {
      waiting.set(send(tag, payload), (exit) => resume(Effect.succeed(exit)));
    }).pipe(
      Effect.map((exit) => {
        expect(exit, tag).toMatchObject({ _tag: "Failure" });
        return JSON.stringify(exit);
      }),
    );
  let commands = 0;
  return {
    refused,
    thumbprint: key.thumbprint,
    sessionId,
    received,
    /** Orchestration reads only: the routes about sign-ins do name sessions and keys. */
    clearReceived: Effect.sync(() => received.splice(0)),
    get: (path: string) =>
      request("GET", path, token).pipe(
        Effect.tap((text) => Effect.sync(() => received.push(text))),
      ),
    subscribe: (tag: string, payload: unknown) => Effect.sync(() => send(tag, payload)),
    call,
    dispatch: (command: Readonly<Record<string, unknown>>) =>
      call("orchestration.dispatchCommand", {
        ...forged,
        ...command,
        commandId: `command:${sessionId}:${commands++}`,
      }),
  };
});

/** The query a reader of the database runs. */
const stampOf = (world: World, messageId: string) =>
  world
    .read<{ readonly stamp: string | null }>(
      "statev2.sqlite",
      `SELECT payload_json -> '$.senderStamp' AS stamp
       FROM orchestration_v2_projection_messages WHERE message_id = '${messageId}'`,
    )
    .pipe(
      Effect.flatMap((rows) => {
        expect(rows, messageId).toHaveLength(1);
        return rows[0]!.stamp === null ? Effect.succeed(null) : decodeJson(rows[0]!.stamp);
      }),
    );

it.live("records the device each message came in on, and shows it to nobody", () =>
  Effect.gen(function* () {
    const world = yield* RealServer.RealServer;
    const fs = yield* FileSystem.FileSystem;
    const server = yield* world.start();
    yield* world.ready(server);
    const [phone, tablet, unproven] = yield* Effect.all(
      [
        pairDevice(world, server, "mobile", "/api/auth/websocket-ticket/rpc"),
        pairDevice(world, server, "tablet", "/api/auth/websocket-ticket/rpc"),
        pairDevice(world, server, "desktop", "/api/auth/websocket-ticket"),
      ],
      { concurrency: 3 },
    );
    const session = (device: typeof phone, deviceType: string) => ({
      sessionId: device.sessionId,
      method: "dpop-access-token",
      subject: "one-time-token",
      deviceType,
      proofKeyThumbprint: device.thumbprint,
    });
    const startedAt = DateTime.formatIso(yield* DateTime.now);
    /** The server's own clock, since this test began. */
    const receivedAt = expect.toSatisfy(
      (at: unknown) => typeof at === "string" && at >= startedAt && at < "2100",
    );
    const onPhone = { version: 1, receivedAt, sentBy: session(phone, "mobile") };
    const tappedAt = "2026-01-01T09:58:00.000Z";
    const typedOnPhone = { ...onPhone, tappedAt, typedByPerson: true };
    yield* Effect.all([phone.clearReceived, tablet.clearReceived]);

    const threadId = world.threadId;
    const [{ projectId } = { projectId: "" }] = yield* world.read<{ readonly projectId: string }>(
      "statev2.sqlite",
      `SELECT payload_json ->> '$.projectId' AS projectId FROM orchestration_v2_projection_threads
       WHERE thread_id = '${threadId}'`,
    );
    for (const device of [phone, tablet]) {
      yield* device.subscribe("orchestration.subscribeThread", { threadId });
      yield* device.subscribe("orchestration.subscribeShell", {});
    }

    const say = (messageId: string, text: string) => ({
      type: "message.dispatch",
      threadId,
      messageId,
      text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });
    const taken = (messageId: string) =>
      world.eventually(
        server,
        `${messageId} ran`,
        world.promptsTaken.pipe(
          Effect.map((all) =>
            all.some((prompt) => prompt.messageId === messageId && prompt.completedAt !== null)
              ? true
              : undefined,
          ),
        ),
      );

    // The long turn keeps what follows it in the queue, where the tablet edits it.
    yield* fs.writeFileString(world.holdPath, "");
    yield* phone.dispatch({ ...say("sent", "marmalade first"), tappedAt, typedByPerson: true });
    yield* phone.dispatch(say("edited", "marmalade draft"));
    const [queued] = yield* world.read<{ readonly runId: string }>(
      "statev2.sqlite",
      `SELECT run_id AS runId FROM orchestration_v2_projection_messages WHERE message_id = 'edited'`,
    );
    yield* tablet.dispatch({
      type: "queued-run.edit",
      threadId,
      runId: queued!.runId,
      text: "marmalade second",
      typedByPerson: true,
    });
    const firstMessage = {
      ...forged,
      commandId: "launch",
      threadId: "launched",
      projectId,
      title: "Launched",
      modelSelection: { instanceId: "devReplay", model: "multi-turn" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: {
        ...forged,
        messageId: "launch",
        text: "marmalade launch",
        tappedAt,
        typedByPerson: true,
        attachments: [],
      },
    };
    yield* phone.call("orchestration.launchThread", firstMessage);
    for (const [id, creationSource, claims] of [
      ["invalid-time", "mobile", { tappedAt: "invalid", spokenUnseen: true, typedByPerson: true }],
      ["card", "html_card", { tappedAt, typedByPerson: true, spokenUnseen: true }],
      ["legacy", "mobile", {}],
    ] as const) {
      yield* phone.call("orchestration.launchThread", {
        ...firstMessage,
        commandId: id,
        threadId: id,
        creationSource,
        initialMessage: { messageId: id, text: id, attachments: [], ...claims },
      });
      expect(yield* stampOf(world, id)).toEqual(
        id === "invalid-time" ? { ...onPhone, spokenUnseen: true } : onPhone,
      );
    }
    yield* unproven.dispatch({
      ...say("unproven", "marmalade third"),
      tappedAt: { invalid: true },
      spokenUnseen: true,
      typedByPerson: true,
    });
    yield* fs.remove(world.holdPath);
    yield* Effect.forEach(["sent", "edited", "launch", "unproven"], taken);

    expect(yield* stampOf(world, "sent")).toEqual(typedOnPhone);
    expect(yield* stampOf(world, "launch")).toEqual(typedOnPhone);
    const { proofKeyThumbprint: _unproven, ...unprovenSession } = session(unproven, "desktop");
    expect(yield* stampOf(world, "unproven")).toEqual({
      version: 1,
      receivedAt,
      sentBy: unprovenSession,
      spokenUnseen: true,
    });
    const editedStamp = {
      ...onPhone,
      edits: [{ at: expect.any(String), by: session(tablet, "tablet"), typedByPerson: true }],
    };
    expect(yield* stampOf(world, "edited")).toEqual(editedStamp);
    const stamps = yield* Effect.forEach(["sent", "edited", "launch"], (id) => stampOf(world, id));
    // The thread's own first message came in on another agent's MCP sign-in.
    const unstamped = yield* world.read(
      "statev2.sqlite",
      `SELECT message_id FROM orchestration_v2_projection_messages
       WHERE role = 'user' AND payload_json -> '$.senderStamp' IS NULL`,
    );
    expect(unstamped.length).toBeGreaterThan(0);

    const http = `/api/orchestration/threads/${encodeURIComponent(threadId)}`;
    const reads = Effect.fnUntraced(function* (device: typeof phone) {
      yield* device.get(http);
      yield* device.get(`${http}/transcript`);
      const { historyCursor } = yield* decodeAs(
        Schema.Struct({ historyCursor: Schema.optional(Schema.NullOr(Schema.String)) }),
        yield* device.get(`${http}/bounded`),
      );
      if (historyCursor) {
        yield* device.get(`${http}/history?cursor=${encodeURIComponent(historyCursor)}`);
      }
      yield* device.get("/api/orchestration/shell");
      yield* device.call("orchestration.getThreadProjection", { threadId });
      yield* device.call("orchestration.getThreadProjection", { threadId, fields: ["messages"] });
      yield* device.call("orchestration.searchThreads", { query: "marmalade" });
      yield* device.call("orchestration.searchThread", { threadId, query: "marmalade" });
      yield* device.call("orchestration.getThreadFamily", { threadId });
      yield* device.dispatch({
        type: "thread.fork",
        sourceThreadId: threadId,
        targetThreadId: "fork",
        sourcePoint: { type: "latest_stable" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* device.call("orchestration.getThreadProjection", { threadId: "fork" });
      // Replays the event log rather than a snapshot.
      yield* device.subscribe("orchestration.subscribeThread", { threadId, afterSequence: 1 });
    });
    yield* reads(tablet);
    // The path of agents outside T3 Code: the MCP tools, and the guide text around them.
    const toAgents = yield* Effect.all(
      [world.cli(["thread", "show", threadId, "--json"]), world.cli(["thread", "list", "--json"])],
      { concurrency: 2 },
    );
    const sentOut = [...phone.received, ...tablet.received, ...toAgents].join("\n");
    for (const text of ["marmalade first", "marmalade second", "marmalade launch"]) {
      expect(sentOut).toContain(text);
    }
    expect(toAgents[0]).toContain("marmalade second");
    for (const secret of [
      phone.thumbprint,
      tablet.thumbprint,
      phone.sessionId,
      tablet.sessionId,
      "senderStamp",
      "typedByPerson",
      "spokenUnseen",
      "tappedAt",
      "forged-",
    ]) {
      expect(sentOut.includes(secret), secret).toBe(false);
    }

    // Another session may not take the id of the phone's message, however it brings it.
    const rowOf = (messageId: string) =>
      world.read<{ readonly threadId: string; readonly runId: string; readonly payload: string }>(
        "statev2.sqlite",
        `SELECT thread_id AS threadId, run_id AS runId, payload_json AS payload
         FROM orchestration_v2_projection_messages WHERE message_id = '${messageId}'`,
      );
    const kept = yield* rowOf("sent");
    const reuse = { ...say("sent", "the tablet's words"), commandId: "reuse:send" };
    const launch = {
      commandId: "reuse:launch",
      threadId: "reusing",
      projectId,
      title: "Reusing",
      modelSelection: { instanceId: "devReplay", model: "multi-turn" },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: { messageId: "sent", text: "the tablet's words", attachments: [] },
    };
    const dispatchTag = "orchestration.dispatchCommand";
    for (const [tag, payload] of [
      [dispatchTag, reuse],
      // From another thread, which would move the message there.
      [dispatchTag, { ...reuse, commandId: "reuse:other-thread", threadId: "launched" }],
      // Fields and command ids of the server's own follow-ups are a client's to write, too.
      [
        dispatchTag,
        {
          ...reuse,
          commandId: `command:unread-steer:${kept[0]!.runId}:sent`,
          steerFollowUpOfRunId: kept[0]!.runId,
        },
      ],
      [
        dispatchTag,
        {
          type: "thread.metadata.update",
          commandId: "reuse:continuation",
          threadId: "launched",
          continuation: { messageId: "sent", resumeRunId: kept[0]!.runId },
        },
      ],
      ["orchestration.launchThread", launch],
      ["orchestration.launchThread", { ...launch, commandId: "reuse:retry" }],
    ] as const) {
      const answer = yield* tablet.refused(tag, payload);
      expect(answer).toContain("A message with this id already exists");
      // An app that retried reads this to tell that its first send arrived.
      expect(answer.includes('"messageIdTaken":true')).toBe(tag === dispatchTag);
      expect(yield* rowOf("sent")).toEqual(kept);
    }

    // A plain create puts no message in the thread, so it needs no refusal: the server drops the
    // first message a client adds to it.
    for (const messageId of ["sent", "smuggled"]) {
      yield* tablet.call(dispatchTag, {
        type: "thread.create",
        commandId: `create:${messageId}`,
        threadId: `created-with-${messageId}`,
        projectId,
        title: "Created",
        modelSelection: { instanceId: "devReplay", model: "multi-turn" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
        initialMessage: { messageId, text: "the tablet's words", attachments: [] },
      });
    }
    expect(yield* rowOf("sent")).toEqual(kept);
    expect(yield* rowOf("smuggled")).toEqual([]);

    // The phone's own retry of one command gets the first answer again, on either route.
    const once = { ...say("once", "sent once"), commandId: "phone:once" };
    const first = yield* phone.call(dispatchTag, once);
    const firstStamp = yield* stampOf(world, "once");
    expect(firstStamp).toEqual(onPhone);
    expect(yield* phone.call(dispatchTag, once)).toEqual(first);
    expect(yield* stampOf(world, "once")).toEqual(firstStamp);
    expect(
      yield* world.read(
        "statev2.sqlite",
        "SELECT 1 FROM orchestration_v2_projection_runs WHERE payload_json ->> '$.userMessageId' = 'once'",
      ),
    ).toHaveLength(1);
    yield* phone.call("orchestration.launchThread", {
      ...launch,
      commandId: "launch",
      threadId: "launched",
      initialMessage: { messageId: "launch", text: "marmalade launch", attachments: [] },
    });
    expect(yield* stampOf(world, "launch")).toEqual(typedOnPhone);

    // The next start reads the same files, and an edit's record is still beside its sender.
    yield* server.kill;
    const restarted = yield* world.start();
    yield* world.ready(restarted);
    expect(yield* Effect.forEach(["sent", "edited", "launch"], (id) => stampOf(world, id))).toEqual(
      stamps,
    );
    expect(yield* stampOf(world, "once")).toEqual(firstStamp);
  }).pipe(
    Effect.scoped,
    Effect.provide(RealServer.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);
