// oxlint-disable effecttsgo/node-builtin-import -- integration tests run a real local Node HTTP/WebSocket server
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";

import * as NodeCryptoPlatform from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { AuthSessionId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { isEligibleHumanRulingMessage } from "@t3tools/contracts/orchestrationV2";
import {
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import {
  hashDecisionChoices,
  hashDecisionContent,
  hashDecisionSpecifics,
} from "@t3tools/shared/decisionInbox";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { describe, expect } from "vite-plus/test";

import * as DecisionInbox from "./decisionInbox.ts";
import { sideChatEditReceipt } from "./decisionSideChat.ts";
import {
  createRemoteDecisionInboxClient,
  mapRemoteCardRecord,
  type RemoteCardRecord,
} from "./decisionInboxRemote.ts";
import * as ProcessRunner from "./processRunner.ts";
import { emptyProjection } from "./orchestration-v2/ProjectionStore.ts";
import {
  ThreadManagementDurableRunProjectionError,
  type ThreadManagementSendInput,
} from "./orchestration-v2/ThreadManagementService.ts";
import {
  makeDynamicToolItem,
  makeMessage,
  makeRun,
  makeThread,
} from "../testkit/PersistenceFixtures.ts";

const TestLayer = ProcessRunner.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCryptoPlatform.layer)),
);

const encodeFrame = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const BEARER_TOKEN = "person-secret-token";
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const FIXED_NOW_MS = Date.parse("2026-06-01T12:00:00.000Z");

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const length = payload.length;
  if (length < 126) {
    return Buffer.concat([Buffer.from([0x81, length]), payload]);
  }
  if (length < 65_536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(length), 2);
  return Buffer.concat([header, payload]);
}

function decodeMaskedClientTextFrames(buffer: Buffer): {
  readonly messages: string[];
  readonly rest: Buffer;
} {
  const messages: string[] = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const opcode = buffer[offset]! & 0x0f;
    const masked = (buffer[offset + 1]! & 0x80) !== 0;
    let payloadLen = buffer[offset + 1]! & 0x7f;
    let pos = offset + 2;
    if (payloadLen === 126) {
      if (pos + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (payloadLen === 127) {
      if (pos + 8 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(pos));
      pos += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + payloadLen > buffer.length) break;
    const payload = Buffer.alloc(payloadLen);
    if (masked) {
      const mask = buffer.subarray(pos, pos + 4);
      const data = buffer.subarray(pos + 4, pos + 4 + payloadLen);
      for (let i = 0; i < payloadLen; i += 1) {
        payload[i] = data[i]! ^ mask[i % 4]!;
      }
    } else {
      buffer.subarray(pos, pos + payloadLen).copy(payload);
    }
    offset = pos + maskLen + payloadLen;
    if (opcode === 0x01) {
      messages.push(payload.toString("utf8"));
    }
  }
  return { messages, rest: Buffer.from(buffer.subarray(offset)) };
}

interface FakeDecisionStoreHandle {
  readonly baseUrl: string;
  readonly records: Map<string, RemoteCardRecord>;
  readonly calls: Array<{
    readonly method: string;
    readonly path: string;
    readonly auth?: string;
    readonly body?: unknown;
  }>;
  readonly wsClientMessages: string[];
  readonly pingReceived: Promise<void>;
  readonly sseConnected: Promise<void>;
  readonly pushWsFrame: (frame: unknown) => void;
  readonly pushSseFrame: (frame: unknown, id?: string) => void;
  readonly setFailWsTickets: (fail: boolean) => void;
  readonly setNextRejection: (path: string, status: number, body: unknown) => void;
  readonly close: () => Promise<void>;
}

function makeCard(overrides: Partial<RemoteCardRecord> = {}): RemoteCardRecord {
  return {
    id: "card-1",
    ownerDesk: "operations",
    state: "open",
    bucket: "urgent",
    need: "decision",
    title: "Approve release window?",
    why: "Cutover needs a go-ahead.\n\nSecond paragraph of context.",
    body: "Extra details here.",
    statusSummary: "Waiting for sign-off",
    openedAt: Date.parse("2026-06-01T10:00:00.000Z"),
    cardRevision: 4,
    contentDigest: "remote-digest-card-1",
    undoForMs: 30_000,
    suggest: "ship",
    choices: [
      // oxlint-disable-next-line unicorn/no-thenable -- remote card choices name option outcomes `then`
      { value: "ship", label: "Ship now", then: "Starts rollout." },
      // oxlint-disable-next-line unicorn/no-thenable -- remote card choices name option outcomes `then`
      { value: "hold", label: "Hold", then: "Delays rollout." },
    ],
    facts: [{ k: "Region", v: "us-west" }],
    notes: [
      {
        at: Date.parse("2026-06-01T10:30:00.000Z"),
        author: { _tag: "Coordinator" },
        body: "Preflight checks passed.",
      },
      {
        at: Date.parse("2026-06-01T10:45:00.000Z"),
        author: { _tag: "SideChatAgent", threadId: "thread-side-1" },
        body: "Verified rollback steps.",
      },
    ],
    ...overrides,
  };
}

async function startFakeDecisionStore(
  initialCards: ReadonlyArray<RemoteCardRecord>,
  options?: { readonly loseSubmitReply: boolean },
): Promise<FakeDecisionStoreHandle> {
  const records = new Map<string, RemoteCardRecord>(initialCards.map((card) => [card.id, card]));
  const calls: FakeDecisionStoreHandle["calls"] = [];
  const wsSockets = new Set<NodeStream.Duplex>();
  const sseResponses = new Set<NodeHttp.ServerResponse>();
  const wsClientMessages: string[] = [];
  const validTickets = new Set<string>();
  const rejections = new Map<string, { readonly status: number; readonly body: unknown }>();
  let failWsTickets = false;
  let ticketCounter = 0;
  let cursorSeq = 1;
  let serverClockMs = FIXED_NOW_MS;

  let resolvePingReceived: (() => void) | undefined;
  const pingReceived = new Promise<void>((resolve) => {
    resolvePingReceived = resolve;
  });

  let resolveSseConnected: (() => void) | undefined;
  const sseConnected = new Promise<void>((resolve) => {
    resolveSseConnected = resolve;
  });

  const nextTimestampMs = () => {
    serverClockMs += 1_000;
    return serverClockMs;
  };

  const readJsonBody = async (req: NodeHttp.IncomingMessage): Promise<unknown> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    return text.trim().length === 0 ? undefined : JSON.parse(text);
  };

  // Older services read `target`, newer ones `input.decisionId`: a write names the card in both.
  const writtenCard = (body: unknown) => {
    const { target, input } = body as {
      readonly target: string;
      readonly input: { readonly decisionId?: string };
    };
    return input.decisionId === target ? records.get(target) : undefined;
  };

  const server = NodeHttp.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const auth = req.headers.authorization;
    const body = req.method === "POST" ? await readJsonBody(req) : undefined;
    calls.push({
      method: req.method ?? "GET",
      path: `${url.pathname}${url.search}`,
      ...(auth === undefined ? {} : { auth }),
      ...(body === undefined ? {} : { body }),
    });

    if (auth !== `Bearer ${BEARER_TOKEN}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ _tag: "Unauthorized" }));
      return;
    }

    const forced = rejections.get(url.pathname);
    if (forced !== undefined) {
      rejections.delete(url.pathname);
      res.writeHead(forced.status, { "content-type": "application/json" });
      res.end(JSON.stringify(forced.body));
      return;
    }

    if (req.method === "POST" && url.pathname === "/ws-ticket") {
      if (failWsTickets) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "ws unavailable" }));
        return;
      }
      ticketCounter += 1;
      const ticket = `ticket-${ticketCounter}`;
      validTickets.add(ticket);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ticket, expiresAt: nextTimestampMs() + 60_000 }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/stream") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      sseResponses.add(res);
      const frame = {
        _tag: "SnapshotResync",
        cursor: String(cursorSeq++),
        records: [...records.values()],
      };
      res.write(`id: ${frame.cursor}\ndata: ${JSON.stringify(frame)}\n\n`);
      resolveSseConnected?.();
      req.on("close", () => {
        sseResponses.delete(res);
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/person/ListInbox") {
      const parsed = (body ?? {}) as {
        readonly input?: { readonly view?: string };
        readonly after?: string;
      };
      const view = parsed.input?.view;
      const matching = [...records.values()].filter((card) =>
        view === "open"
          ? card.state === "open" || card.state === "proposed"
          : view === "snoozed"
            ? card.state === "snoozed"
            : true,
      );
      if (view === "open" && matching.length > 1) {
        const index = parsed.after ? Number(parsed.after) : 0;
        const page = matching.slice(index, index + 1);
        const nextCursor = index + 1 < matching.length ? String(index + 1) : null;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ entries: page, cursor: nextCursor }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ entries: matching, cursor: null }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/person/GetDecision") {
      const decisionId = ((body as { readonly input?: { readonly decisionId?: string } })?.input
        ?.decisionId ?? "") as string;
      const card = records.get(decisionId);
      if (card === undefined) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ _tag: "NotFound" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(card));
      return;
    }

    if (req.method === "POST" && url.pathname === "/person/SubmitDecision") {
      const card = writtenCard(body);
      if (card === undefined) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ _tag: "NotFound" }));
        return;
      }
      const nowMs = nextTimestampMs();
      const updated: RemoteCardRecord = {
        ...card,
        state: "answered",
        answeredAt: nowMs,
        updatedAt: nowMs,
      };
      if (options?.loseSubmitReply) {
        const { input } = body as {
          input: {
            values: Record<string, string>;
            rows: Record<string, string>;
            note: string;
            submissionKey: string;
            provenance: { receiptId: string };
          };
        };
        const render = (codes: Record<string, string>) =>
          Object.fromEntries(
            Object.entries(codes).map(([key, value]) => [key, { value, label: value }]),
          );
        const executableAt = nowMs + 7_000;
        records.set(card.id, {
          ...updated,
          answer: {
            ...input,
            values: render(input.values),
            rows: render(input.rows),
            submittedAt: nowMs,
            executableAt,
          },
          receipts: [{ submissionKey: input.submissionKey, receiptId: input.provenance.receiptId }],
        });
        res.destroy();
        return;
      }
      records.set(card.id, updated);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ reply: { record: updated } }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/person/UndoDecision") {
      const card = writtenCard(body);
      if (card === undefined) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ _tag: "NotFound" }));
        return;
      }
      const updated: RemoteCardRecord = { ...card, state: "open", updatedAt: nextTimestampMs() };
      records.set(card.id, updated);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ record: updated }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/person/SnoozeDecision") {
      const payload = body as { readonly input: { readonly snoozedUntil: number } };
      const card = writtenCard(body);
      if (card === undefined) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ _tag: "NotFound" }));
        return;
      }
      const updated: RemoteCardRecord = {
        ...card,
        state: "snoozed",
        snoozeReason: "later",
        snoozedUntil: payload.input.snoozedUntil,
        updatedAt: nextTimestampMs(),
      };
      records.set(card.id, updated);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ reply: { record: updated } }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/person/SleepForInvestigation") {
      const payload = body as {
        readonly input: {
          readonly sideChatRef: { readonly environmentId: string; readonly threadId: string };
          readonly wakeBy?: number;
        };
      };
      const card = writtenCard(body);
      if (card === undefined) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ _tag: "NotFound" }));
        return;
      }
      const updated: RemoteCardRecord = {
        ...card,
        state: "snoozed",
        snoozeReason: "investigating",
        sideChatRef: payload.input.sideChatRef,
        ...(payload.input.wakeBy === undefined ? {} : { snoozedUntil: payload.input.wakeBy }),
        updatedAt: nextTimestampMs(),
      };
      records.set(card.id, updated);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ reply: { record: updated } }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const ticket = url.searchParams.get("ticket");
    const key = req.headers["sec-websocket-key"];
    if (url.pathname !== "/ws" || !ticket || !validTickets.has(ticket) || !key) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    const accept = NodeCrypto.createHash("sha1").update(`${key}${WS_GUID}`).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n"),
    );
    wsSockets.add(socket);
    let pending: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      const decoded = decodeMaskedClientTextFrames(pending);
      pending = decoded.rest;
      for (const message of decoded.messages) {
        wsClientMessages.push(message);
        if (message === "ping") {
          socket.write(encodeWsTextFrame("pong"));
          resolvePingReceived?.();
        }
      }
    });
    socket.on("close", () => {
      wsSockets.delete(socket);
    });
    socket.on("error", () => {
      wsSockets.delete(socket);
    });
    const resync = {
      _tag: "SnapshotResync",
      cursor: String(cursorSeq++),
      records: [...records.values()],
    };
    socket.write(encodeWsTextFrame(JSON.stringify(resync)));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected TCP address");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    records,
    calls,
    wsClientMessages,
    pingReceived,
    sseConnected,
    pushWsFrame: (frame) => {
      const encoded = encodeWsTextFrame(JSON.stringify(frame));
      for (const socket of wsSockets) {
        socket.write(encoded);
      }
    },
    pushSseFrame: (frame, id) => {
      const data = `${id ? `id: ${id}\n` : ""}data: ${JSON.stringify(frame)}\n\n`;
      for (const res of sseResponses) {
        res.write(data);
      }
    },
    setFailWsTickets: (fail) => {
      failWsTickets = fail;
    },
    setNextRejection: (path, status, body) => {
      rejections.set(path, { status, body });
    },
    close: async () => {
      for (const socket of wsSockets) socket.destroy();
      for (const res of sseResponses) res.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

class DecisionInboxTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.decisionInbox,
) {}

const acquireRoutes = (
  service: DecisionInbox.DecisionInbox["Service"],
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) => {
  const principal = {
    sessionId: AuthSessionId.make("session"),
    subject: "test",
    method: "bearer-access-token" as const,
    scopes: new Set(scopes),
  };
  const routes = HttpApiBuilder.layer(DecisionInboxTestApi).pipe(
    Layer.provide(DecisionInbox.layerHttp),
    Layer.provide(Layer.succeed(DecisionInbox.DecisionInbox, service)),
    Layer.provide(
      Layer.succeed(EnvironmentAuthenticatedAuth, (httpEffect) =>
        Effect.provideService(httpEffect, EnvironmentAuthenticatedPrincipal, principal),
      ),
    ),
    Layer.provide(HttpPlatform.layer),
    Layer.provide(Etag.layerWeak),
    Layer.provide(NodeServices.layer),
  );
  return Effect.acquireRelease(
    Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
    (handler) => Effect.promise(() => handler.dispose()),
  );
};

describe("DecisionInbox remote adapter", () => {
  it.live(
    "sends exact person edit inputs and keeps uncertain outcomes distinct from rejections",
    () =>
      Effect.gen(function* () {
        const sent: unknown[] = [];
        let status = 409;
        let reply: unknown;
        const client = createRemoteDecisionInboxClient(
          { baseUrl: "https://example.test", token: BEARER_TOKEN },
          {
            fetch: async (url, init) => {
              sent.push({ url, body: JSON.parse(String(init?.body)), method: init?.method });
              if (reply === "disconnect") throw new Error("offline");
              return Response.json(reply, { status });
            },
          },
        );
        const base = {
          target: "card-1",
          threadId: "thread",
          messageId: "msg",
          receiptId: "receipt",
          cardRevision: 4,
          contentChangedAt: FIXED_NOW_MS,
          contentDigest: "digest",
          note: "Change the Region fact to east",
        };
        const patch = { facts: [{ label: "Region", value: "east" }] };
        const edit = client.editDecision({ ...base, patch });
        const undo = client.takeBackEdit({ ...base, editMessageId: "previous" });
        for (const contentChangedAt of [NaN, 1.5, -1]) {
          yield* Effect.flip(client.editDecision({ ...base, contentChangedAt, patch }));
        }
        expect(sent).toHaveLength(0);
        for (const [tag, code] of [
          ["SubmissionConflict", "edit_conflict"],
          ["Unauthorized", "edit_unauthorized"],
          ["AlreadyClosed", "closed"],
          ["NotFound", "not_found"],
          ["Incomplete", "invalid_request"],
        ]) {
          reply = { _tag: tag };
          for (const call of [edit, undo]) expect((yield* Effect.flip(call)).code).toBe(code);
        }
        const input = {
          cardRevision: 4,
          contentDigest: "digest",
          contentChangedAt: FIXED_NOW_MS,
          note: base.note,
          provenance: {
            _tag: "PersonTap",
            surface: "side-chat",
            receiptId: "receipt",
            saidInChat: { threadId: "thread", messageId: "msg", delegated: false },
          },
        };
        expect(sent.slice(0, 2)).toEqual([
          {
            method: "POST",
            url: "https://example.test/person/EditDecision",
            body: {
              target: "card-1",
              input: { ...input, patch: { facts: [{ k: "Region", v: "east" }] } },
            },
          },
          {
            method: "POST",
            url: "https://example.test/person/TakeBackEdit",
            body: { target: "card-1", input: { ...input, editMessageId: "previous" } },
          },
        ]);
        status = 200;
        const before = { title: "Draft", choices: [], why: null, facts: null };
        const after = { ...before, facts: [{ k: "Region", v: "east" }] };
        const entry = { before, after, saidInChat: input.provenance.saidInChat, takesBack: null };
        const record = { ...makeCard(), why: null, facts: null, personEdits: [entry] };
        reply = { record };
        for (const saved of [
          yield* edit,
          (yield* client.getDecision("list", "card-1", "operations")).record,
        ]) {
          expect(saved.why).toBeUndefined();
          expect(saved.facts).toBeUndefined();
          const savedEdit = saved.personEdits?.[0];
          expect(savedEdit?.takesBack).toBeUndefined();
          expect(savedEdit?.before).toEqual({ title: "Draft", choices: [] });
          expect(savedEdit?.after).toEqual({ title: "Draft", choices: [], facts: after.facts });
        }
        reply = { record: { ...record, personEdits: [{ ...entry, takesBack: "previous" }] } };
        expect((yield* undo).personEdits?.[0]?.takesBack).toBe("previous");
        expect((yield* Effect.flip(edit)).code).toBe("outcome_unknown");
        for (const invalid of [
          { before: { ...before, why: 1 } },
          { after: { ...after, facts: [{}] } },
        ]) {
          reply = { record: { ...record, personEdits: [{ ...entry, ...invalid }] } };
          const saved = yield* edit;
          expect(sideChatEditReceipt(saved.personEdits![0]!, true, false)).toBeUndefined();
        }
        for (const [code, body] of [
          [503, { _tag: "Incomplete" }],
          [200, { record: makeCard() }],
          [200, { reply: null }],
          [409, {}],
          [200, "disconnect"],
        ] as const) {
          status = code;
          reply = body;
          for (const call of [edit, undo])
            expect((yield* Effect.flip(call)).code).toBe("outcome_unknown");
        }
      }),
  );

  it("treats an unreadable undo mark as permanent and omits only missing marks", () => {
    for (const card of [makeCard(), makeCard({ reversible: null })]) {
      expect(mapRemoteCardRecord(card)).not.toHaveProperty("reversible");
    }
    const mark = (reversible: unknown) => mapRemoteCardRecord(makeCard({ reversible }))?.reversible;
    expect(mark({ value: true, why: " Editable " })).toEqual({ value: true, why: "Editable" });
    expect(mark({ value: false, why: " Final " })).toEqual({ value: false, why: "Final" });
    for (const reversible of [
      "yes",
      "no",
      {},
      { value: "true" },
      { value: null },
      false,
      true,
      123,
      [],
    ]) {
      expect(mark(reversible), JSON.stringify(reversible)).toEqual({ value: false, why: "" });
    }
  });

  it("maps remote CardRecords cleanly, skips proposed, handles row:choice collision, and normalizes guards", () => {
    expect(mapRemoteCardRecord(makeCard({ state: "proposed" }))).toBeNull();
    expect(mapRemoteCardRecord(makeCard({ contentChangedAt: null }))).not.toHaveProperty(
      "contentChangedAt",
    );

    const mapped = mapRemoteCardRecord(
      makeCard({
        need: "approval",
        contentChangedAt: FIXED_NOW_MS,
        bucket: "waiting",
        state: "snoozed",
        snoozeReason: "investigating",
        snoozedUntil: Date.parse("2026-06-02T12:00:00.000Z"),
        sideChatRef: { environmentId: "env-1", threadId: "thread-side-1" },
        guard: { class: "send", specifics: "Send email to team@example.test" },
        rows: [
          {
            key: "choice",
            label: "Rollout track",
            suggest: "canary",
            options: [
              // oxlint-disable-next-line unicorn/no-thenable -- remote card choices name option outcomes `then`
              { value: "canary", label: "Canary", then: "5% first." },
              // oxlint-disable-next-line unicorn/no-thenable -- remote card choices name option outcomes `then`
              { value: "full", label: "Full", then: "100% immediately." },
            ],
          },
          {
            key: "region",
            label: "Region",
            options: [{ value: "west", label: "West" }],
          },
        ],
      }),
    );

    expect(mapped).not.toBeNull();
    expect(mapped).toMatchObject({
      itemId: "card-1",
      project: "operations",
      desk: "operations",
      kind: "approval",
      urgency: "today",
      status: "deferred",
      why: "Cutover needs a go-ahead.",
      body: "Second paragraph of context.\n\nExtra details here.",
      cardRevision: 4,
      contentDigest: "remote-digest-card-1",
      contentChangedAt: FIXED_NOW_MS,
      snoozeReason: "investigating",
      snoozedUntil: "2026-06-02T12:00:00.000Z",
      sideChatRef: { environmentId: "env-1", threadId: "thread-side-1" },
      undoForMs: 30_000,
      guard: { class: "outward", specifics: "Send email to team@example.test" },
      notes: [
        {
          at: "2026-06-01T10:30:00.000Z",
          author: "coordinator",
          body: "Preflight checks passed.",
        },
        {
          at: "2026-06-01T10:45:00.000Z",
          author: "side_chat",
          threadId: "thread-side-1",
          body: "Verified rollback steps.",
        },
      ],
    });
    expect(mapped!.choices.map((c) => c.key)).toEqual(["choice", "row:choice", "region"]);
  });

  const chatSetup = Effect.fn("test.chatSetup")(function* (env: Record<string, string>) {
    const now = yield* DateTime.now;
    const sent: ThreadManagementSendInput[] = [];
    const attempts: ThreadManagementSendInput[] = [];
    const receipts: ThreadId[] = [];
    const service = yield* DecisionInbox.make({
      readEnv: (name) => env[name],
      threadManagement: {
        getThreadShell: (threadId) =>
          Effect.sync(() => {
            receipts.push(threadId);
            return null;
          }),
        recordThreadMessage: () => Effect.die("unexpected receipt"),
        getThreadRecords: (threadId) =>
          Effect.sync(() => ({
            ...emptyProjection({
              payload: makeThread(threadId, now, {
                archivedAt: threadId === "archived" ? now : null,
              }),
              occurredAt: now,
            }),
            turnItems:
              threadId === "missing"
                ? []
                : [
                    makeDynamicToolItem(threadId, TurnItemId.make("show"), now, {
                      toolName:
                        threadId === "other-tool"
                          ? "mcp__other__decision_show"
                          : "mcp__t3-code__decision_show",
                      status: threadId === "pending" ? "running" : "completed",
                      output: {
                        project: threadId === "wrong" ? "another" : "operations",
                        itemId: "card-1",
                      },
                    }),
                  ],
          })),
        sendToThread: (input) =>
          Effect.gen(function* () {
            attempts.push(input);
            if (input.threadId === "sibling" && attempts.length === 1) {
              return yield* new ThreadManagementDurableRunProjectionError({
                threadId: input.threadId,
                messageId: input.messageId,
              });
            }
            sent.push(input);
            return {
              dispatch: { sequence: 1, storedEvents: [] },
              delivery: "started" as const,
              run: makeRun(input.threadId, RunId.make("run"), now),
              message: makeMessage(input.threadId, input.messageId, now),
              turnItem: null,
            };
          }),
      },
    });
    const [item] = (yield* service.list()).items;
    if (!item) return yield* Effect.die("missing item");
    const request = {
      itemId: item.itemId,
      project: item.project,
      values: { choice: "ship" },
      submissionKey: "one",
      threadId: ThreadId.make("home"),
      choicesHash: hashDecisionChoices(item.choices),
      contentDigest: hashDecisionContent(item),
      cardRevision: 4,
    };
    return { service, sent, receipts, request, attempts };
  });

  it.effect(
    "checks the completed call and fresh local terms, echoes once in Home, and admits the next revision",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const file = path.join(yield* fs.makeTempDirectoryScoped(), "cards.json");
        const item = mapRemoteCardRecord(makeCard());
        const write = (cardRevision: number) =>
          fs.writeFileString(file, JSON.stringify([{ ...item, cardRevision }]));
        yield* write(4);
        const hooks: unknown[] = [];
        const runner = ProcessRunner.ProcessRunner.of({
          run: (input) =>
            Effect.sync(() => {
              hooks.push(JSON.parse(input.stdin ?? ""));
              return {
                stdout: '{"ok":true}',
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        });
        const { service, sent, request, receipts } = yield* chatSetup({
          T3CODE_DECISION_INBOX_FILE: file,
          T3CODE_DECISION_INBOX_ANSWER_COMMAND: "answer-hook",
          T3CODE_HOME_THREAD_ID: "home",
        }).pipe(Effect.provideService(ProcessRunner.ProcessRunner, runner));
        const client = yield* acquireRoutes(service, [AuthOrchestrationOperateScope]);
        const submit = (payload: unknown) =>
          Effect.promise(() =>
            client.handler(
              new Request("http://127.0.0.1/api/decision-inbox/answer", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(payload),
              }),
            ),
          );
        for (const threadId of ["missing", "archived", "wrong", "pending", "other-tool"]) {
          expect((yield* submit({ ...request, threadId })).status).toBe(403);
        }
        for (const change of [
          { choicesHash: undefined },
          { contentDigest: undefined },
          { contentDigest: "stale" },
          { choicesHash: "stale" },
          { cardRevision: 3 },
          { specificsHash: "extra" },
        ]) {
          expect((yield* submit({ ...request, ...change })).status).toBe(400);
        }
        expect(sent).toEqual([]);
        expect((yield* submit(request)).status).toBe(200);
        expect((yield* submit(request)).status).toBe(200);
        expect(
          (yield* submit({ ...request, threadId: "sibling", submissionKey: "two" })).status,
        ).toBe(400);
        expect(sent).toHaveLength(1);
        expect(hooks).toHaveLength(1);
        expect(hooks[0]).not.toHaveProperty("homeThreadId");
        expect(sent[0]).toMatchObject({
          threadId: "home",
          createdBy: "system",
          creationSource: "server",
          text: "### Q1. Approve release window?\nAnswer: Ship now (your recommendation)\n[ref: card-1 choice=ship]",
        });
        expect(isEligibleHumanRulingMessage(sent[0]!)).toBe(false);
        expect(receipts).toEqual([]);
        yield* write(5);
        expect((yield* submit(request)).status).toBe(400);
        expect(
          (yield* submit({
            ...request,
            cardRevision: 5,
            threadId: "sibling",
            submissionKey: "two",
          })).status,
        ).toBe(200);
        expect(sent.map((message) => message.threadId)).toEqual(["home", "sibling"]);
        expect(hooks[1]).toMatchObject({ homeThreadId: "home" });
        expect(sent[1]?.messageId).not.toBe(sent[0]?.messageId);
        expect(sent[1]?.commandId).not.toBe(sent[0]?.commandId);
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("recovers a lost submit reply only for the current matching, unrevoked answer", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(FIXED_NOW_MS);
      const card = makeCard({
        rows: [
          {
            key: "choice",
            label: "Region",
            options: [
              { value: "west", label: "West" },
              { value: "east", label: "East" },
            ],
          },
        ],
      });
      const store = yield* Effect.acquireRelease(
        Effect.promise(() => startFakeDecisionStore([card], { loseSubmitReply: true })),
        (handle) => Effect.promise(() => handle.close()),
      );
      const { service, sent, request } = yield* chatSetup({
        T3CODE_DECISION_INBOX_URL: store.baseUrl,
        T3CODE_DECISION_INBOX_TOKEN: BEARER_TOKEN,
      });
      const values = { choice: "ship", "row:choice": "west" };
      const submission = { ...request, values, note: "  ready  " };
      const logs: unknown[] = [];
      const answer = service
        .answer(submission, {
          method: "browser-session-cookie",
          subject: "test",
          sessionId: AuthSessionId.make("session"),
          scopes: new Set([AuthOrchestrationOperateScope]),
        })
        .pipe(
          Effect.provide(
            Logger.layer([Logger.make(({ message }) => logs.push(message))], {
              mergeWithExisting: false,
            }),
          ),
        );
      expect(yield* Effect.flip(answer)).toMatchObject({
        _tag: "DecisionInboxUnavailableError",
        reason: "read_failed",
      });
      const recorded = store.records.get(card.id)!;
      expect(recorded.state).toBe("answered");
      const { submissionKey: _key, ...withoutKey } = submission;
      expect(yield* Effect.flip(service.answer(withoutKey))).toMatchObject({
        _tag: "DecisionInboxItemClosedError",
      });
      for (const change of [
        { submissionKey: "other" },
        { values: { ...values, choice: "hold" } },
        { values: { ...values, "row:choice": "east" } },
        { rows: { choice: ["east"] } },
        { note: "later" },
      ]) {
        expect(yield* Effect.flip(service.answer({ ...submission, ...change }))).toMatchObject({
          _tag: "DecisionInboxItemClosedError",
        });
      }
      const receipt = recorded.receipts![0]!;
      for (const state of [recorded, { ...recorded, state: "open", answer: null }]) {
        store.records.set(card.id, {
          ...state,
          receipts: [{ ...receipt, undoneAt: FIXED_NOW_MS + 2_000 }],
        });
        expect(yield* Effect.flip(answer)).toMatchObject({ _tag: "DecisionInboxItemClosedError" });
      }
      expect(logs).toEqual([]);
      store.records.set(card.id, recorded);
      const result = yield* answer;
      expect(result).toMatchObject({
        ok: true,
        submissionKey: submission.submissionKey,
        receiptId: receipt.receiptId,
        recordedAt: "2026-06-01T12:00:01.000Z",
        undoUntil: "2026-06-01T12:00:08.000Z",
        settlement: "recorded",
      });
      expect(yield* answer).toEqual(result);
      expect(logs).toEqual([
        [
          "decision inbox answer accepted",
          expect.objectContaining({
            path: "chat",
            threadId: "home",
            itemId: card.id,
            subject: "test",
          }),
        ],
      ]);
      yield* TestClock.setTime(Date.parse(result.undoUntil!) - 1);
      expect(sent).toHaveLength(0);
      yield* TestClock.adjust(1);
      expect(sent.map((message) => message.threadId)).toEqual(["home"]);
      expect(store.calls.filter((call) => call.path === "/person/SubmitDecision")).toHaveLength(1);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "publishes before the remote Undo deadline, cancels on Undo, and echoes only the tapped chat once",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW_MS);
        const { undoForMs: _undo, ...card } = makeCard();
        const store = yield* Effect.acquireRelease(
          Effect.promise(() => startFakeDecisionStore([card])),
          (handle) => Effect.promise(() => handle.close()),
        );
        const { service, sent, request, receipts, attempts } = yield* chatSetup({
          T3CODE_DECISION_INBOX_URL: store.baseUrl,
          T3CODE_DECISION_INBOX_TOKEN: BEARER_TOKEN,
          T3CODE_HOME_THREAD_ID: "home",
        });
        for (const change of [
          { choicesHash: "changed" },
          { contentDigest: "stale" },
          { cardRevision: 3 },
        ]) {
          expect(yield* Effect.flip(service.answer({ ...request, ...change }))).toMatchObject({
            _tag: "DecisionInboxStaleError",
          });
        }
        expect(yield* Effect.flip(service.answer({ ...request, project: "other" }))).toMatchObject({
          _tag: "DecisionInboxItemNotFoundError",
        });
        store.records.set(card.id, { ...card, guard: { class: "money", specifics: "private" } });
        expect(yield* Effect.flip(service.answer(request))).toMatchObject({ reason: "guarded" });
        expect(store.calls.filter((call) => call.path === "/person/SubmitDecision")).toHaveLength(
          0,
        );
        store.records.set(card.id, card);
        const first = yield* service.answer(request);
        expect((yield* service.list()).counts.total).toBe(0);
        expect(Date.parse(first.undoUntil!) - Date.parse(first.recordedAt)).toBe(10_000);
        yield* service.undo(request);
        yield* TestClock.setTime(Date.parse(first.undoUntil!));
        expect(sent).toHaveLength(0);
        const second = { ...request, threadId: ThreadId.make("sibling"), submissionKey: "two" };
        const logs: unknown[] = [];
        const answer = service
          .answer(second, {
            method: "browser-session-cookie",
            subject: "test",
            deviceType: "bot",
            sessionId: AuthSessionId.make("session"),
            scopes: new Set([AuthOrchestrationOperateScope]),
          })
          .pipe(
            Effect.provide(
              Logger.layer([Logger.make(({ message }) => logs.push(message))], {
                mergeWithExisting: false,
              }),
            ),
          );
        const result = yield* answer;
        expect(yield* answer).toEqual(result);
        expect(logs).toEqual([
          [
            "decision inbox answer accepted",
            expect.objectContaining({
              path: "chat",
              threadId: "sibling",
              project: "operations",
              itemId: card.id,
              cardRevision: 4,
              specificsHash: null,
              stepUp: false,
            }),
          ],
        ]);
        expect(yield* Effect.flip(service.answer(request))).toMatchObject({
          _tag: "DecisionInboxItemClosedError",
        });
        yield* TestClock.setTime(Date.parse(result.undoUntil!) - 1);
        expect(sent).toHaveLength(0);
        yield* TestClock.adjust(1);
        expect(sent.map((message) => message.threadId)).toEqual(["sibling"]);
        expect(attempts).toEqual([sent[0], sent[0]]);
        expect(receipts).toEqual([]);
        expect(store.calls.filter((call) => call.path === "/person/SubmitDecision")).toHaveLength(
          2,
        );
        expect(yield* answer).toEqual(result);
        expect(sent).toHaveLength(1);
      }).pipe(Effect.provide(TestLayer)),
  );

  it.live("fails closed when T3CODE_DECISION_INBOX_URL is invalid or missing token", () =>
    Effect.gen(function* () {
      const missingToken = yield* DecisionInbox.make({
        readEnv: (name) =>
          name === "T3CODE_DECISION_INBOX_URL" ? "https://decision.example.test" : undefined,
      });
      expect(yield* Effect.flip(missingToken.list())).toMatchObject({
        _tag: "DecisionInboxUnavailableError",
        operation: "list",
        reason: "command_refused",
      });

      const invalidUrl = yield* DecisionInbox.make({
        readEnv: (name) =>
          name === "T3CODE_DECISION_INBOX_URL"
            ? "ftp://decision.example.test"
            : name === "T3CODE_DECISION_INBOX_TOKEN"
              ? "token"
              : undefined,
      });
      expect(yield* Effect.flip(invalidUrl.list())).toMatchObject({
        _tag: "DecisionInboxUnavailableError",
        operation: "list",
        reason: "command_refused",
      });

      const incompleteAccess = yield* DecisionInbox.make({
        readEnv: (name) =>
          name === "T3CODE_DECISION_INBOX_URL"
            ? "https://decision.example.test"
            : name === "T3CODE_DECISION_INBOX_TOKEN"
              ? "token"
              : name === "T3CODE_DECISION_INBOX_ACCESS_CLIENT_ID"
                ? "client-id-only"
                : undefined,
      });
      expect(yield* Effect.flip(incompleteAccess.list())).toMatchObject({
        _tag: "DecisionInboxUnavailableError",
        operation: "list",
        reason: "command_refused",
      });
    }).pipe(Effect.provide(TestLayer)),
  );

  it.live(
    "lists paginated views, submits multi-row guarded answers, undoes, snoozes, sleeps, and maps remote rejections",
    () =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const guardedSpecifics = "Wire $250 to Example Vendor";
        const store = yield* Effect.acquireRelease(
          Effect.promise(() =>
            startFakeDecisionStore([
              makeCard({
                id: "card-open-1",
                guard: { class: "money", specifics: guardedSpecifics },
                specificsHash: "remote-specifics-digest",
                rows: [
                  {
                    key: "choice",
                    label: "Track",
                    options: [
                      { value: "fast", label: "Fast" },
                      { value: "safe", label: "Safe" },
                    ],
                  },
                ],
              }),
              makeCard({ id: "card-open-2", title: "Second open card", bucket: "waiting" }),
              makeCard({
                id: "card-proposed",
                state: "proposed",
                title: "Draft hidden card",
              }),
              makeCard({
                id: "card-snoozed-1",
                state: "snoozed",
                title: "Snoozed card",
                snoozeReason: "later",
                snoozedUntil: nowMs + 60_000,
              }),
            ]),
          ),
          (handle) => Effect.promise(() => handle.close()),
        );

        const env: Record<string, string> = {
          T3CODE_DECISION_INBOX_URL: `${store.baseUrl}/`,
          T3CODE_DECISION_INBOX_TOKEN: BEARER_TOKEN,
        };
        const service = yield* DecisionInbox.make({ readEnv: (name) => env[name] });

        // Paginated ListInbox fetches open (2 pages) + snoozed, skipping proposed.
        const listed = yield* service.list();
        expect(listed.source).toBe("remote");
        expect(listed.items.map((item) => item.itemId).sort()).toEqual([
          "card-open-1",
          "card-open-2",
          "card-snoozed-1",
        ]);
        expect(listed.counts).toEqual({ now: 1, today: 1, later: 1, total: 3 });

        const card1 = listed.items.find((item) => item.itemId === "card-open-1")!;
        expect(card1.choices.map((c) => c.key)).toEqual(["choice", "row:choice"]);

        // Missing guard specificsHash fails before hitting SubmitDecision.
        expect(
          yield* Effect.flip(
            service.answer({
              itemId: "card-open-1",
              project: "operations",
              values: { choice: "ship", "row:choice": "safe" },
            }),
          ),
        ).toMatchObject({ _tag: "DecisionInboxGuardError", problem: "missing" });

        // Missing row choice fails as incomplete.
        expect(
          yield* Effect.flip(
            service.answer({
              itemId: "card-open-1",
              project: "operations",
              values: { choice: "ship" },
              specificsHash: hashDecisionSpecifics(guardedSpecifics)!,
            }),
          ),
        ).toMatchObject({ _tag: "DecisionInboxAnswerInvalidError", problem: "incomplete" });

        // Mismatched cardRevision fails as stale.
        expect(
          yield* Effect.flip(
            service.answer({
              itemId: "card-open-1",
              project: "operations",
              values: { choice: "ship", "row:choice": "safe" },
              specificsHash: hashDecisionSpecifics(guardedSpecifics)!,
              cardRevision: 99,
            }),
          ),
        ).toMatchObject({ _tag: "DecisionInboxStaleError", itemId: "card-open-1" });

        // Valid guarded multi-row answer forwards rows["choice"], remote contentDigest, cardRevision, and guardSeen.
        const answerResponse = yield* service.answer({
          itemId: "card-open-1",
          project: "operations",
          values: { choice: "ship", "row:choice": "safe" },
          note: "Looks good",
          specificsHash: hashDecisionSpecifics(guardedSpecifics)!,
          choicesHash: hashDecisionChoices(card1.choices),
          contentDigest: hashDecisionContent(card1),
          cardRevision: 4,
          submissionKey: "sub-key-1",
        });
        expect(answerResponse).toMatchObject({
          ok: true,
          itemId: "card-open-1",
          settlement: "recorded",
          submissionKey: "sub-key-1",
        });
        expect(answerResponse.undoUntil).toBeDefined();

        const submitCall = store.calls.findLast((c) => c.path === "/person/SubmitDecision");
        expect(submitCall?.body).toMatchObject({
          target: "card-open-1",
          input: {
            values: { choice: "ship" },
            rows: { choice: "safe" },
            note: "Looks good",
            contentDigest: "remote-digest-card-1",
            cardRevision: 4,
            guardSeen: "remote-specifics-digest",
            submissionKey: "sub-key-1",
            provenance: {
              _tag: "PersonTap",
              surface: "t3",
              receiptId: answerResponse.receiptId,
            },
          },
        });

        // Undo reopens the card; UndoTooLate maps cleanly through service and HTTP.
        const undone = yield* service.undo({
          itemId: "card-open-1",
          project: "operations",
          submissionKey: "sub-key-1",
        });
        expect(undone).toMatchObject({ ok: true, itemId: "card-open-1", status: "open" });

        store.setNextRejection("/person/UndoDecision", 422, { _tag: "UndoTooLate" });
        const operator = yield* acquireRoutes(service, [AuthOrchestrationOperateScope]);
        const undoLateHttp = yield* Effect.promise(() =>
          operator.handler(
            new Request("http://127.0.0.1/api/decision-inbox/undo", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                itemId: "card-open-1",
                project: "operations",
                submissionKey: "sub-key-1",
              }),
            }),
          ),
        );
        expect(undoLateHttp.status).toBe(400);
        expect(yield* Effect.promise(() => undoLateHttp.json())).toMatchObject({
          reason: "decision_undo_too_late",
        });

        // SnoozeDecision defaults to +24h when until is omitted.
        const deferred = yield* service.defer({
          itemId: "card-open-2",
          project: "operations",
        });
        expect(deferred).toMatchObject({ ok: true, itemId: "card-open-2", status: "deferred" });
        const snoozeCall = store.calls.findLast((c) => c.path === "/person/SnoozeDecision");
        expect(snoozeCall).toBeDefined();
        const snoozeBody = snoozeCall!.body as {
          readonly input: { readonly snoozedUntil: number };
        };
        expect(snoozeBody.input.snoozedUntil).toBeGreaterThan(nowMs + 80_000_000);

        // SleepForInvestigation records sideChatRef + wakeBy via HTTP endpoint.
        const wakeBy = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 3_600_000));
        const sleepHttp = yield* Effect.promise(() =>
          operator.handler(
            new Request("http://127.0.0.1/api/decision-inbox/sleep", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                itemId: "card-open-1",
                project: "operations",
                sideChatRef: { environmentId: "env-local", threadId: "thread-inv-1" },
                wakeBy,
              }),
            }),
          ),
        );
        expect(sleepHttp.status).toBe(200);
        expect(yield* Effect.promise(() => sleepHttp.json())).toMatchObject({
          ok: true,
          itemId: "card-open-1",
          status: "deferred",
          snoozedUntil: wakeBy,
        });

        // Remote typed rejection mapping on SubmitDecision.
        store.setNextRejection("/person/SubmitDecision", 409, { _tag: "ChoicesChanged" });
        expect(
          yield* Effect.flip(
            service.answer({
              itemId: "card-open-1",
              project: "operations",
              values: { choice: "ship", "row:choice": "safe" },
              specificsHash: hashDecisionSpecifics(guardedSpecifics)!,
            }),
          ),
        ).toMatchObject({ _tag: "DecisionInboxStaleError", itemId: "card-open-1" });

        store.setNextRejection("/person/SubmitDecision", 409, { _tag: "AlreadyClosed" });
        expect(
          yield* Effect.flip(
            service.answer({
              itemId: "card-open-1",
              project: "operations",
              values: { choice: "ship", "row:choice": "safe" },
              specificsHash: hashDecisionSpecifics(guardedSpecifics)!,
            }),
          ),
        ).toMatchObject({ _tag: "DecisionInboxItemClosedError", itemId: "card-open-1" });
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "batches remote changes, preserves a joining reader's return to A and publishes Later immediately",
    () =>
      Effect.gen(function* () {
        const ready = yield* Queue.make<(event: unknown) => void>();
        const env: Record<string, string> = {
          T3CODE_DECISION_INBOX_URL: "https://inbox.example.test",
          T3CODE_DECISION_INBOX_TOKEN: BEARER_TOKEN,
        };
        const card = makeCard({ openedAt: null });
        const service = yield* DecisionInbox.make({
          readEnv: (name) => env[name],
          remote: {
            fetch: async (url) =>
              Response.json(
                String(url).endsWith("/ws-ticket")
                  ? { ticket: "test" }
                  : String(url).endsWith("/SnoozeDecision")
                    ? { record: { ...card, state: "snoozed" } }
                    : { entries: [card] },
              ),
            WebSocket: class {
              readonly readyState = 1;
              send() {}
              close() {}
              addEventListener(type: string, listener: (event: unknown) => void) {
                if (type === "message") Queue.offerUnsafe(ready, listener);
              }
              removeEventListener() {}
            },
          },
        });
        const original = yield* service.subscribe().pipe(Stream.toQueue({ capacity: 16 }));
        const initial = yield* Queue.take(original);
        const receive = yield* Queue.take(ready);
        const change = (body: string) =>
          receive({
            data: encodeFrame({ _tag: "InboxChanged", record: { ...card, body } }),
          });
        yield* TestClock.adjust(250);
        change("intermediate");
        const joining = yield* service
          .subscribe({ knownDigest: initial.digest! })
          .pipe(Stream.toQueue({ capacity: 16 }));
        expect(yield* Queue.take(joining)).toMatchObject({
          items: [{ body: expect.stringContaining("intermediate") }],
        });
        change(card.body!);
        yield* TestClock.adjust(250);
        expect((yield* Queue.take(joining)).digest).toBe(initial.digest);
        expect(yield* Queue.clear(original)).toHaveLength(0);

        for (let i = 0; i < 20; i++) {
          change("revision " + i);
          yield* TestClock.adjust(10);
        }
        expect(yield* Queue.clear(original)).toHaveLength(0);
        yield* TestClock.adjust(50);
        expect((yield* Queue.take(original)).items[0]?.body).toContain("revision 19");
        change("pending");
        yield* service.defer({ itemId: card.id, project: card.ownerDesk });
        expect((yield* Queue.take(original)).items[0]?.status).toBe("deferred");
        yield* TestClock.adjust(250);
        expect(yield* Queue.clear(original)).toHaveLength(0);
      }).pipe(Effect.provide(TestLayer)),
  );

  it.live("streams live WebSocket SnapshotResync and InboxChanged frames through subscribe()", () =>
    Effect.gen(function* () {
      const store = yield* Effect.acquireRelease(
        Effect.promise(() => startFakeDecisionStore([makeCard({ id: "card-ws-1" })])),
        (handle) => Effect.promise(() => handle.close()),
      );
      const env: Record<string, string> = {
        T3CODE_DECISION_INBOX_URL: store.baseUrl,
        T3CODE_DECISION_INBOX_TOKEN: BEARER_TOKEN,
      };
      const service = yield* DecisionInbox.make({
        readEnv: (name) => env[name],
        remote: { pingIntervalMs: 30, backoffScheduleMs: [30, 60] },
      });

      const received: string[][] = [];
      const firstReady = yield* Deferred.make<void>();
      const secondReady = yield* Deferred.make<void>();
      const thirdReady = yield* Deferred.make<void>();

      const fiber = yield* service.subscribe().pipe(
        Stream.runForEach((snapshot) =>
          Effect.gen(function* () {
            const ids = snapshot.items.map((item) => item.itemId).sort();
            received.push(ids);
            if (ids.includes("card-ws-1") && ids.length === 1) {
              yield* Deferred.succeed(firstReady, undefined);
            }
            if (ids.includes("card-ws-2")) {
              yield* Deferred.succeed(secondReady, undefined);
            }
            if (ids.length === 0) {
              yield* Deferred.succeed(thirdReady, undefined);
            }
          }),
        ),
        Effect.forkScoped,
      );

      yield* Deferred.await(firstReady);
      // Await the first WebSocket ping so we know the live socket is established and heartbeating.
      yield* Effect.promise(() => store.pingReceived);
      expect(store.wsClientMessages).toContain("ping");

      // Push InboxChanged upsert and verify subscriber sees card-ws-2 immediately.
      store.pushWsFrame({
        _tag: "InboxChanged",
        cursor: "20",
        record: makeCard({ id: "card-ws-2", title: "Live WS card" }),
      });
      yield* Deferred.await(secondReady);

      // Push InboxChanged deletions and verify empty list propagates.
      store.pushWsFrame({ _tag: "InboxChanged", cursor: "21", deletedId: "card-ws-1" });
      store.pushWsFrame({ _tag: "InboxChanged", cursor: "22", deletedId: "card-ws-2" });
      yield* Deferred.await(thirdReady);

      yield* Fiber.interrupt(fiber);
      expect(received.some((ids) => ids.includes("card-ws-2"))).toBe(true);
      expect(received.at(-1)).toEqual([]);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.live("falls back to SSE /stream when WebSocket tickets fail twice", () =>
    Effect.gen(function* () {
      const store = yield* Effect.acquireRelease(
        Effect.promise(() => startFakeDecisionStore([makeCard({ id: "card-sse-1" })])),
        (handle) => Effect.promise(() => handle.close()),
      );
      store.setFailWsTickets(true);

      const env: Record<string, string> = {
        T3CODE_DECISION_INBOX_URL: store.baseUrl,
        T3CODE_DECISION_INBOX_TOKEN: BEARER_TOKEN,
      };
      const service = yield* DecisionInbox.make({
        readEnv: (name) => env[name],
        remote: { backoffScheduleMs: [20, 20] },
      });

      const sseCardReceived = yield* Deferred.make<void>();
      const fiber = yield* service.subscribe().pipe(
        Stream.runForEach((snapshot) =>
          snapshot.items.some((item) => item.itemId === "card-sse-live")
            ? Deferred.succeed(sseCardReceived, undefined).pipe(Effect.asVoid)
            : Effect.void,
        ),
        Effect.forkScoped,
      );

      yield* Effect.promise(() => store.sseConnected);
      expect(
        store.calls.filter((call) => call.path === "/ws-ticket").length,
      ).toBeGreaterThanOrEqual(2);
      expect(store.calls.some((call) => call.path.startsWith("/stream"))).toBe(true);

      store.pushSseFrame(
        {
          _tag: "InboxChanged",
          cursor: "99",
          record: makeCard({ id: "card-sse-live", title: "Arrived over SSE" }),
        },
        "99",
      );
      yield* Deferred.await(sseCardReceived);
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.live("delegates sleep to defer and rejects undo as unsupported on file backend", () =>
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const file = path.join(dir, "inbox.json");
      yield* fs.writeFileString(
        file,
        JSON.stringify({
          items: [
            {
              itemId: "local-1",
              project: "demo",
              kind: "decision",
              title: "Local item",
              why: "",
              body: "",
              choices: [
                {
                  key: "plan",
                  label: "Plan",
                  suggest: "go",
                  options: [{ id: "go", label: "Go", outcome: "" }],
                },
              ],
              refs: [],
              createdAt: "2026-06-01T10:00:00.000Z",
              urgency: "now",
            },
          ],
        }),
      );
      const service = yield* DecisionInbox.make({
        readEnv: (name) => (name === "T3CODE_DECISION_INBOX_FILE" ? file : undefined),
      });

      const wakeBy = DateTime.formatIso(DateTime.makeUnsafe(nowMs + 3_600_000));
      expect(
        yield* service.sleep({
          itemId: "local-1",
          project: "demo",
          sideChatRef: { environmentId: "env-local", threadId: "thread-1" },
          wakeBy,
        }),
      ).toMatchObject({
        ok: true,
        itemId: "local-1",
        status: "deferred",
        snoozedUntil: wakeBy,
      });

      const operator = yield* acquireRoutes(service, [AuthOrchestrationOperateScope]);
      const undoHttp = yield* Effect.promise(() =>
        operator.handler(
          new Request("http://127.0.0.1/api/decision-inbox/undo", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              itemId: "local-1",
              project: "demo",
              submissionKey: "sub-1",
            }),
          }),
        ),
      );
      expect(undoHttp.status).toBe(400);
      expect(yield* Effect.promise(() => undoHttp.json())).toMatchObject({
        reason: "decision_undo_unsupported",
      });
    }).pipe(Effect.provide(TestLayer)),
  );

  it.live("refreshes list() from ListInbox whenever no live WebSocket stream is synced", () =>
    Effect.gen(function* () {
      const store = yield* Effect.acquireRelease(
        Effect.promise(() => startFakeDecisionStore([makeCard({ id: "card-poll-1" })])),
        (handle) => Effect.promise(() => handle.close()),
      );
      const env: Record<string, string> = {
        T3CODE_DECISION_INBOX_URL: store.baseUrl,
        T3CODE_DECISION_INBOX_TOKEN: BEARER_TOKEN,
      };
      const service = yield* DecisionInbox.make({
        readEnv: (name) => env[name],
        remote: { pingIntervalMs: 30, backoffScheduleMs: [30, 60] },
      });

      expect((yield* service.list()).items.map((item) => item.itemId)).toEqual(["card-poll-1"]);

      // With zero subscribers connected, list() must pick up remote changes rather than serving a stale cache.
      store.records.set("card-poll-2", makeCard({ id: "card-poll-2", title: "Added while idle" }));
      expect((yield* service.list()).items.map((item) => item.itemId).sort()).toEqual([
        "card-poll-1",
        "card-poll-2",
      ]);

      // Once a live WS subscriber syncs, list() serves the live WS-maintained cache without hitting ListInbox.
      const synced = yield* Deferred.make<void>();
      const fiber = yield* service.subscribe().pipe(
        Stream.runForEach((snapshot) =>
          snapshot.items.length === 2
            ? Deferred.succeed(synced, undefined).pipe(Effect.asVoid)
            : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(synced);
      yield* Effect.promise(() => store.pingReceived);

      const listCallsBefore = store.calls.filter(
        (call) => call.path === "/person/ListInbox",
      ).length;
      expect((yield* service.list()).items.map((item) => item.itemId).sort()).toEqual([
        "card-poll-1",
        "card-poll-2",
      ]);
      expect(store.calls.filter((call) => call.path === "/person/ListInbox").length).toBe(
        listCallsBefore,
      );

      // After the last subscriber leaves, list() refreshes live again.
      yield* Fiber.interrupt(fiber);
      store.records.set("card-poll-3", makeCard({ id: "card-poll-3", title: "After disconnect" }));
      expect((yield* service.list()).items.map((item) => item.itemId).sort()).toEqual([
        "card-poll-1",
        "card-poll-2",
        "card-poll-3",
      ]);
    }).pipe(Effect.provide(TestLayer)),
  );
});
