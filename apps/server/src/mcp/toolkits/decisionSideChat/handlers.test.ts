// oxlint-disable effecttsgo/node-builtin-import -- integration tests run a real local Node HTTP server to verify HS256 JWTs
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import {
  formatComposerContextReference,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import { decisionFromToolItem } from "@t3tools/shared/toolOutput";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { describe } from "vite-plus/test";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { makeMessage, makeThread } from "../../../../testkit/PersistenceFixtures.ts";
import { emptyProjection } from "../../../orchestration-v2/ProjectionStore.ts";
import {
  approvalReplySender,
  editedSender,
  stampCommand,
  withClientSender,
} from "../../../orchestration-v2/messageSender.ts";
import * as DecisionInbox from "../../../decisionInbox.ts";
import { decisionItemKey } from "../../../decisionInboxSource.ts";
import type { RemoteCardRecord } from "../../../decisionInboxRemote.ts";
import { verifyDecisionSideChatToken } from "../../../decisionSideChatToken.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../../processRunner.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import { DecisionSideChatToolkit } from "./tools.ts";

const PERSON_TOKEN = "person-bearer-token";
const SIDE_CHAT_SECRET = "card-scoped-side-chat-signing-secret-at-least-32-chars";
const BOUND_THREAD_ID = ThreadId.make("thread:decision-side-chat-1");
const UNBOUND_THREAD_ID = ThreadId.make("thread:unrelated");

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "decision-side-chat-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "decision-side-chat-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const callTool = (
  tool: string,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope,
) =>
  Effect.flatMap(McpServer.McpServer, (server) =>
    server.callTool({ name: tool, arguments: args }),
  ).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const threadScope = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-local"),
  requestNamespace: `session:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `session:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"] as const),
});

const outsideClientScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("env-local"),
  requestNamespace: "client:outside",
  thread: undefined,
  client: { sessionId: "outside-1", label: "External CLI", access: "full-access" },
  issuedAt: 0,
  capabilities: new Set(["orchestration"] as const),
};

interface Submission {
  readonly values: Record<string, string>;
  readonly rows?: Record<string, string>;
  readonly note: string;
  readonly submissionKey: string;
  readonly provenance: NonNullable<NonNullable<RemoteCardRecord["answer"]>["provenance"]>;
}

interface SideChatStoreServer {
  card: RemoteCardRecord;
  capability: { status: number; body: unknown } | "disconnect";
  undoError?: string;
  loseReply?: boolean;
  beforeSubmit?: () => void;
  readonly submissions: Submission[];
  readonly undos: string[];
  readonly messages: OrchestrationV2ConversationMessage[];
  readonly baseUrl: string;
  readonly verifiedJwtClaims: Array<{
    readonly path: string;
    readonly decisionId: string;
    readonly threadId: string;
    readonly aud: string;
  }>;
  readonly close: () => Promise<void>;
}

async function startFakeSideChatStore(): Promise<SideChatStoreServer> {
  let card: RemoteCardRecord = {
    id: "dec-bound-1",
    ownerDesk: "billing",
    state: "snoozed",
    bucket: "urgent",
    need: "decision",
    reversible: { value: true },
    title: "Confirm vendor renewal terms?",
    why: "Contract renews next week.",
    openedAt: Date.parse("2026-06-01T10:00:00.000Z"),
    cardRevision: 2,
    contentDigest: "digest-dec-bound-1",
    snoozeReason: "investigating",
    sideChatRef: { environmentId: "env-local", threadId: BOUND_THREAD_ID },
    choices: [
      // oxlint-disable-next-line unicorn/no-thenable -- remote card choices name option outcomes `then`
      { value: "renew", label: "Renew", then: "Signs annual term." },
      // oxlint-disable-next-line unicorn/no-thenable -- remote card choices name option outcomes `then`
      { value: "cancel", label: "Cancel", then: "Ends contract." },
    ],
    notes: [],
  };

  let serverClockMs = Date.parse("2026-06-01T12:00:00.000Z");
  const nextTimestampMs = () => {
    serverClockMs += 1_000;
    return serverClockMs;
  };

  const verifiedJwtClaims: SideChatStoreServer["verifiedJwtClaims"] = [];

  const readJson = async (req: NodeHttp.IncomingMessage): Promise<unknown> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    return text.trim().length === 0 ? undefined : JSON.parse(text);
  };

  const server = NodeHttp.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const body = req.method === "POST" ? await readJson(req) : undefined;

    const reply = (data: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    if (token === PERSON_TOKEN) {
      if (url.pathname === "/person/capabilities" && req.method === "GET") {
        if (store.capability === "disconnect") return res.destroy();
        return reply(store.capability.body, store.capability.status);
      }
      if (url.pathname === "/person/GetDecision") {
        store.beforeSubmit?.();
        return reply(card);
      }
      if (url.pathname === "/person/SubmitDecision") {
        const { input, target } = body as { input: Submission; target: string };
        if (target !== card.id) return reply({ _tag: "NotFound" }, 404);
        store.submissions.push(input);
        const submittedAt = nextTimestampMs();
        const render = (values: Record<string, string>) =>
          Object.fromEntries(
            Object.entries(values).map(([key, value]) => [key, { value, label: value }]),
          );
        card = {
          ...card,
          state: "answered",
          answer: {
            ...input,
            submittedAt,
            executableAt: submittedAt + 60_000,
            values: render(input.values),
            rows: render(input.rows ?? {}),
          },
          receipts: [
            ...(card.receipts ?? []),
            { submissionKey: input.submissionKey, receiptId: input.provenance.receiptId },
          ],
        };
        if (store.loseReply) return res.destroy();
        return reply({ reply: { record: card } });
      }
      if (url.pathname === "/person/UndoDecision") {
        const { input } = body as { input: { submissionKey: string } };
        store.undos.push(input.submissionKey);
        if (store.undoError) return reply({ _tag: store.undoError }, 409);
        card = {
          ...card,
          state: "open",
          answer: null,
          cardRevision: (card.cardRevision ?? 0) + 1,
          receipts: (card.receipts ?? []).map((receipt) => ({
            ...receipt,
            undoneAt: nextTimestampMs(),
          })),
        };
        return reply({ reply: { record: card } });
      }
    }

    if (url.pathname === "/person/ListInbox") {
      if (token !== PERSON_TOKEN) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ _tag: "Unauthorized" }));
        return;
      }
      const view = (body as { readonly input?: { readonly view?: string } })?.input?.view;
      const entries =
        (view === "snoozed" && card.state === "snoozed") ||
        (view === "open" && card.state === "open")
          ? [card]
          : [];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ entries, cursor: null }));
      return;
    }

    if (url.pathname.startsWith("/side-chat/")) {
      const claims = verifyDecisionSideChatToken({ token, secret: SIDE_CHAT_SECRET });
      if (claims === null) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ _tag: "Unauthorized" }));
        return;
      }
      verifiedJwtClaims.push({
        path: url.pathname,
        decisionId: claims.decisionId,
        threadId: claims.threadId,
        aud: claims.aud,
      });

      if (url.pathname === "/side-chat/GetDecision") {
        const decisionId = (body as { readonly input?: { readonly decisionId?: string } })?.input
          ?.decisionId;
        if (decisionId !== claims.decisionId || decisionId !== card.id) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ _tag: "Unauthorized" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(card));
        return;
      }

      if (url.pathname === "/side-chat/AnnotateDecision") {
        const payload = body as {
          readonly target: string;
          readonly input: {
            readonly decisionId: string;
            readonly body: string;
            readonly wake?: boolean;
          };
        };
        if (
          payload.target !== claims.decisionId ||
          payload.input.decisionId !== claims.decisionId
        ) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ _tag: "Unauthorized" }));
          return;
        }
        const updatedAt = nextTimestampMs();
        card = {
          ...card,
          state: payload.input.wake ? "open" : card.state,
          notes: [
            ...(card.notes ?? []),
            {
              at: updatedAt,
              author: { _tag: "SideChatAgent", threadId: claims.threadId },
              body: payload.input.body,
            },
          ],
          updatedAt,
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ reply: { record: card } }));
        return;
      }

      if (url.pathname === "/side-chat/WakeDecision") {
        const payload = body as {
          readonly target: string;
          readonly input: { readonly decisionId: string; readonly summary?: string };
        };
        if (
          payload.target !== claims.decisionId ||
          payload.input.decisionId !== claims.decisionId
        ) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ _tag: "Unauthorized" }));
          return;
        }
        const updatedAt = nextTimestampMs();
        card = {
          ...card,
          state: "open",
          snoozeReason: null,
          notes: payload.input.summary
            ? [
                ...(card.notes ?? []),
                {
                  at: updatedAt,
                  author: { _tag: "SideChatAgent", threadId: claims.threadId },
                  body: payload.input.summary,
                },
              ]
            : (card.notes ?? []),
          updatedAt,
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ reply: { record: card } }));
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected TCP address");
  }
  const store: SideChatStoreServer = {
    get card() {
      return card;
    },
    set card(value) {
      card = value;
    },
    capability: { status: 200, body: { sideChatAnswers: true } },
    submissions: [],
    undos: [],
    messages: [],
    baseUrl: `http://127.0.0.1:${address.port}`,
    verifiedJwtClaims,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  return store;
}

const makeThreadsLayer = (store?: SideChatStoreServer) =>
  Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
      ThreadManagementService.ThreadManagementService.of({
        ...real,
        getThreadRecords: (id, fields, filter) => {
          if (!store) return real.getThreadRecords(id, fields, filter);
          const at = DateTime.makeUnsafe(START);
          return Effect.succeed({
            ...emptyProjection({
              occurredAt: at,
              payload: makeThread(id, at, {
                lineage: {
                  parentThreadId: UNBOUND_THREAD_ID,
                  rootThreadId: UNBOUND_THREAD_ID,
                  relationshipToParent: "fork",
                  sideChat: true,
                },
              }),
            }),
            messages: store.messages,
          });
        },
        getThreadShell: (id) =>
          Effect.succeed({
            ...McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "auto" }),
            worktreePath: import.meta.dirname,
          }),
      }),
    ),
  );

const decisionServer = (env: Record<string, string>, store?: SideChatStoreServer) => {
  const inbox = Layer.effect(
    DecisionInbox.DecisionInbox,
    DecisionInbox.make({ readEnv: (name) => env[name] }),
  ).pipe(
    Layer.provide(ProcessRunner.layer),
    Layer.provide(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
  );
  return Layer.merge(
    McpHttpServer.layerDecisionShowToolkit,
    McpHttpServer.layerDecisionSideChatToolkit,
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(inbox),
    Layer.provide(makeThreadsLayer(store)),
    Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ name: "decision-inbox" })),
  );
};

it.live(
  "offers decision_show only for configured sources, independently of side-chat credentials",
  () =>
    Effect.gen(function* () {
      const tools = Effect.map(McpServer.McpServer, (server) =>
        server.tools.map(({ tool }) => tool.name),
      );
      expect(yield* tools.pipe(Effect.provide(decisionServer({})))).toEqual([]);
      for (const env of [
        { T3CODE_DECISION_INBOX_COMMAND: "list-inbox" },
        {
          T3CODE_DECISION_INBOX_URL: "https://inbox.example",
          T3CODE_DECISION_INBOX_TOKEN: PERSON_TOKEN,
        },
      ]) {
        expect(yield* tools.pipe(Effect.provide(decisionServer(env)))).toEqual(["decision_show"]);
      }
    }),
);

it.live(
  "shows only a waiting decision reference and rejects stale, ambiguous or authored cards",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = yield* fs.makeTempFileScoped({ suffix: ".json" });
      const env: Record<string, string> = { T3CODE_DECISION_INBOX_FILE: file };
      const open = { project: "web", itemId: "deploy" };
      const later = { project: "app", itemId: "release" };
      yield* fs.writeFileString(
        file,
        JSON.stringify(
          [
            open,
            { ...later, status: "deferred" },
            { ...later, project: "web" },
            { project: "app", itemId: "done", status: "answered" },
            { project: "app", itemId: "closed", status: "resolved" },
          ].map((item) => ({ ...item, title: "Release?", body: "Private terms" })),
        ),
      );
      const scope = threadScope(UNBOUND_THREAD_ID);
      const show = (id: string) => callTool("decision_show", { id }, scope);
      yield* Effect.gen(function* () {
        for (const [id, ref] of [
          [open.itemId, open],
          [decisionItemKey(later), later],
        ] as const) {
          const result = yield* show(id);
          expect(result.isError).toBe(false);
          expect(
            decisionFromToolItem({
              toolName: "mcp__t3-code__decision_show",
              output: result.content,
            }),
          ).toEqual(ref);
          expect(result.structuredContent).toEqual({ ...ref, message: "Open the Inbox to answer" });
          expect(result.content).toEqual([
            { type: "text", text: JSON.stringify(result.structuredContent) },
          ]);
        }
        for (const key of ["title", "body", "guard", "choices", "environmentId"]) {
          const invalid = yield* Effect.flip(
            callTool("decision_show", { id: open.itemId, [key]: "extra" }, scope),
          );
          expect(invalid).toMatchObject({ _tag: "InvalidParams" });
        }
        expect(
          yield* Effect.flip(callTool("decision_show", { id: open.itemId }, outsideClientScope)),
        ).toMatchObject({ _tag: "InvalidParams" });
        for (const [id, reason] of [
          ["release", "ambiguous"],
          ["missing", "found"],
          ["done", "no longer"],
          ["closed", "no longer"],
        ] as const) {
          const result = yield* show(id);
          expect(result.isError).toBe(true);
          expect(result.structuredContent).toBeUndefined();
          expect(result.content).toMatchObject([
            { type: "text", text: expect.stringContaining(reason) },
          ]);
        }
        delete env.T3CODE_DECISION_INBOX_FILE;
        const stale = yield* show(open.itemId);
        expect(stale.isError).toBe(true);
        expect(stale.structuredContent).toBeUndefined();
        expect(stale.content[0]).toMatchObject({ text: expect.stringContaining("configured") });
      }).pipe(Effect.provide(decisionServer(env)));
    }).pipe(Effect.provide(NodeServices.layer)),
);

const START = Date.parse("2026-06-01T11:00:00.000Z");
const person = {
  sessionId: AuthSessionId.make("person"),
  method: "dpop-access-token",
  subject: "one-time-token",
  deviceType: "mobile",
  proofKeyThumbprint: "device-key",
} as const;

function human(text: string, id = "message", offset = 2, typed = true) {
  const receivedAt = DateTime.makeUnsafe(START + offset);
  const message = makeMessage(BOUND_THREAD_ID, MessageId.make(id), receivedAt, {
    role: "user",
    creationSource: "mobile",
    text,
  });
  return withClientSender(message, { ...person, receivedAt }, typed);
}

function opening(words = "renew", id = "opening") {
  const title = "Confirm vendor renewal terms?";
  const record = {
    version: 1,
    kind: "decision",
    label: title,
    contextId: toKindScopedComposerContextId("decision", "billing:dec-bound-1"),
    payload: {
      itemId: "dec-bound-1",
      project: "billing",
      title,
      prompt:
        "Help me think through this decision. Don't answer it or act on it for me.\n\n## " +
        title +
        "\n\nItem: dec-bound-1 (billing)\n\n:\n- Renew: Signs annual term.\n- Cancel: Ends contract.",
    },
  } as const;
  return {
    ...human(words + "\n\n" + formatComposerContextReference(record), id, 1, false),
    context: { version: 1, records: [record] },
  } satisfies OrchestrationV2ConversationMessage;
}

const storeFixture = Effect.acquireRelease(
  Effect.promise(() => startFakeSideChatStore()),
  (handle) => Effect.promise(() => handle.close()),
);
const chatServer = (store: SideChatStoreServer) =>
  decisionServer(
    {
      T3CODE_DECISION_INBOX_URL: store.baseUrl,
      T3CODE_DECISION_INBOX_TOKEN: PERSON_TOKEN,
      T3CODE_DECISION_INBOX_SIDE_CHAT_SECRET: SIDE_CHAT_SECRET,
    },
    store,
  );
const scope = threadScope(BOUND_THREAD_ID);
const read = () => callTool("decision_GetDecision_ask", {}, scope);
const answer = (changes: Record<string, unknown> = {}) =>
  callTool(
    "decision_AnswerDecision_send",
    {
      choice: "renew",
      delegated: false,
      contentDigest: "digest-dec-bound-1",
      messageId: "opening",
      ...changes,
    },
    scope,
  );
const undo = (messageId = "undo") => callTool("decision_UndoDecision_send", { messageId }, scope);

describe("decisionSideChat MCP toolkit", () => {
  it.live(
    "records only the opening words, shows the recorded card, and undoes with a newer request even when disabled",
    () =>
      Effect.gen(function* () {
        const store = yield* storeFixture;
        store.messages.push(opening("Renew for one year."));
        yield* Effect.gen(function* () {
          expect((yield* read()).structuredContent).toMatchObject({
            messageId: "opening",
            words: "Renew for one year.",
            contentDigest: store.card.contentDigest,
          });
          for (const key of ["note", "words", "threadId", "decisionId", "submissionKey"]) {
            expect(yield* Effect.flip(answer({ [key]: "extra" }))).toMatchObject({
              _tag: "InvalidParams",
            });
          }
          expect((yield* answer()).structuredContent).toEqual({ message: "Recorded: renew" });
          expect(store.submissions[0]).toMatchObject({
            values: { choice: "renew" },
            note: "Renew for one year.",
            cardRevision: 2,
            contentDigest: store.card.contentDigest,
            provenance: {
              _tag: "PersonTap",
              surface: "side-chat",
              t3MessageId: "opening",
              saidInChat: { threadId: BOUND_THREAD_ID, messageId: "opening", delegated: false },
            },
          });
          expect((yield* answer()).isError).toBe(true);
          expect(
            (yield* callTool("decision_show", { id: store.card.id }, scope)).structuredContent,
          ).toMatchObject({ itemId: store.card.id, status: "answered" });
          expect((yield* undo("opening")).isError).toBe(true);
          store.capability = { status: 200, body: { sideChatAnswers: false } };
          store.messages.push(human("undo that", "undo"));
          expect((yield* undo()).structuredContent).toEqual({ message: "Undone." });
          expect((yield* undo()).isError).toBe(true);
          expect(store.undos).toEqual([store.submissions[0]?.submissionKey]);
          store.messages.pop();
          store.capability = { status: 200, body: { sideChatAnswers: true } };
          expect((yield* answer()).isError).toBe(true);
        }).pipe(Effect.provide(chatServer(store)));
        expect((yield* answer().pipe(Effect.provide(chatServer(store)))).isError).toBe(true);
        expect(store.submissions).toHaveLength(1);
      }),
  );

  it.live("fails closed on each capability read and every unsafe, stale or incomplete card", () =>
    Effect.gen(function* () {
      const store = yield* storeFixture;
      store.messages.push(opening());
      const original = store.card;
      yield* Effect.gen(function* () {
        for (const capability of [
          { status: 200, body: { sideChatAnswers: false } },
          { status: 200, body: {} },
          { status: 404, body: { sideChatAnswers: true } },
          { status: 503, body: {} },
          { status: 200, body: { sideChatAnswers: "true" } },
          "disconnect",
        ] as const) {
          store.capability = capability;
          expect((yield* answer()).content[0]).toMatchObject({
            text: expect.stringContaining("decision_show"),
          });
        }
        store.capability = { status: 200, body: { sideChatAnswers: true } };
        const { need: _need, reversible: _reversible, ...withoutBoth } = original;
        for (const card of [
          { ...withoutBoth, reversible: { value: true } },
          { ...withoutBoth, need: "decision" },
          ...["approval", "hands", "unknown"].map((need) => ({ ...original, need })),
          { ...original, guard: { class: "money", specifics: "Charge a fee." } },
          { ...original, reversible: { value: false } },
          { ...original, state: "resolved" },
          { ...original, state: "answered" },
          { ...original, answer: { submissionKey: "another" } },
          { ...original, sideChatRef: { environmentId: "elsewhere", threadId: BOUND_THREAD_ID } },
          { ...original, sideChatRef: { environmentId: "env-local", threadId: UNBOUND_THREAD_ID } },
          { ...original, contentDigest: "changed" },
          { ...original, contentChangedAt: START + 2 },
          { ...original, title: "Changed" },
          { ...original, choices: [{ value: "renew", label: "Changed" }] },
          { ...original, choices: [] },
          {
            ...original,
            rows: [{ key: "region", label: "Region", options: [{ value: "west", label: "West" }] }],
          },
        ]) {
          store.card = card;
          expect((yield* answer()).isError).toBe(true);
        }
        store.card = original;
        for (const changes of [
          { choice: "invalid" },
          { rows: { extra: "invalid" } },
          { messageId: "missing" },
          { contentDigest: "old" },
        ]) {
          expect((yield* answer(changes)).isError).toBe(true);
        }
        expect(
          (yield* callTool(
            "decision_AnswerDecision_send",
            {
              messageId: "opening",
              contentDigest: original.contentDigest,
              delegated: false,
            },
            scope,
          )).isError,
        ).toBe(true);
        store.beforeSubmit = () => store.messages.push(human("No, wait"));
        expect((yield* answer()).isError).toBe(true);
        expect(store.submissions).toEqual([]);
      }).pipe(Effect.provide(chatServer(store)));
    }),
  );

  it.live(
    "never falls back past newer messages, imports, relays, prefilled text, unproven senders or edits",
    () =>
      Effect.gen(function* () {
        const store = yield* storeFixture;
        const reply = human("renew");
        const receivedAt = reply.createdAt;
        const { proofKeyThumbprint: _proof, ...unbound } = person;
        const edit = stampCommand(
          {
            type: "queued-run.edit",
            commandId: CommandId.make("edit"),
            threadId: BOUND_THREAD_ID,
            runId: RunId.make("edit"),
            text: "renew",
            typedByPerson: true,
          },
          { ...person, sessionId: AuthSessionId.make("another"), receivedAt },
        );
        yield* Effect.gen(function* () {
          for (const latest of [
            { ...reply, senderThreadId: UNBOUND_THREAD_ID },
            {
              ...reply,
              linkedSender: {
                environmentId: EnvironmentId.make("peer"),
                threadId: UNBOUND_THREAD_ID,
                title: "Relay",
              },
            },
            {
              ...reply,
              htmlCardAction: {
                cardRef: "12345678",
                attachmentId: "action",
                label: "renew",
                actionIndex: 1,
              },
            },
            { ...reply, ...approvalReplySender(reply) },
            { ...reply, ...editedSender(reply, edit, receivedAt) },
            { ...reply, createdBy: "agent", creationSource: "mcp" },
            human("prefilled", "message", 2, false),
            withClientSender(reply, { ...unbound, receivedAt }, true),
            withClientSender(reply, { ...person, deviceType: "bot", receivedAt }, true),
            makeMessage(BOUND_THREAD_ID, reply.id, receivedAt, { role: "user", text: "renew" }),
            { ...reply, threadId: UNBOUND_THREAD_ID },
          ] as const) {
            store.messages.splice(0, store.messages.length, opening(), latest);
            expect((yield* answer({ messageId: reply.id })).isError).toBe(true);
            if (latest.threadId === BOUND_THREAD_ID) {
              expect((yield* answer()).isError).toBe(true);
              expect((yield* read()).structuredContent).not.toHaveProperty("messageId");
            }
          }
          const first = opening();
          for (const messages of [
            [human("yes", "opening", 0), opening("renew", "attach")],
            [{ ...opening("yes"), threadId: UNBOUND_THREAD_ID }],
            [
              {
                ...first,
                ...withClientSender(first, {
                  ...person,
                  receivedAt: DateTime.makeUnsafe(START - 1),
                }),
              },
            ],
            [{ ...first, text: first.text + " extra" }],
            [opening("Help me think through this decision. Don't answer it or act on it for me.")],
            [opening("yes"), human("no, wait")],
            [opening(), human("no, wait")],
            [opening(), human("other", "same-time", 1)],
            [opening("why?")],
            [opening("x".repeat(4001))],
          ]) {
            store.messages.splice(0, store.messages.length, ...messages);
            expect((yield* answer()).isError).toBe(true);
          }
          store.messages.splice(0, store.messages.length, opening("x".repeat(3999)));
          expect((yield* answer({ delegated: true })).isError).toBe(true);
          expect(store.submissions).toEqual([]);
        }).pipe(Effect.provide(chatServer(store)));
      }),
  );

  it.live("refuses bare agreement across app languages, including emoji and punctuation", () =>
    Effect.gen(function* () {
      const store = yield* storeFixture;
      yield* Effect.gen(function* () {
        for (const words of "ok okay K kk yes yep yeah yup sure 👍 👍🏻 👍🏼 👍🏽 👍🏾 👍🏿 ja sí si oui はい うん 네 응 tak sim да 好 好的 是 是的 okej".split(
          " ",
        )) {
          store.messages[0] = opening("  " + words + "!!");
          expect((yield* answer()).isError, words).toBe(true);
        }
        expect(store.submissions).toEqual([]);
      }).pipe(Effect.provide(chatServer(store)));
    }),
  );

  it.live(
    "keeps a long message id in provenance and recovers a delegated row selection after a lost response and restart",
    () =>
      Effect.gen(function* () {
        const store = yield* storeFixture;
        const id = "message%3A" + "encoded%2F".repeat(20);
        store.messages.push(opening("Explain the options."), human("pick for me", id));
        store.card = {
          ...store.card,
          rows: [{ key: "region", label: "Region", options: [{ value: "west", label: "West" }] }],
        };
        const original = store.card;
        const request = { messageId: id, delegated: true, rows: { region: "west" } };
        store.loseReply = true;
        yield* Effect.gen(function* () {
          expect((yield* read()).structuredContent).toMatchObject({
            messageId: id,
            words: "pick for me",
          });
          expect((yield* answer({ messageId: id, delegated: true })).isError).toBe(true);
          expect((yield* answer(request)).isError).toBe(true);
          expect(store.submissions).toHaveLength(1);
          expect(store.submissions[0]).toMatchObject({
            submissionKey: expect.stringMatching(/^side-chat:[a-f0-9]{64}$/u),
            note: "pick for me\n\nThe side chat picked this.",
            rows: { region: "west" },
            values: { choice: "renew" },
            provenance: {
              surface: "side-chat",
              receiptId: expect.stringMatching(/^[A-Za-z0-9._:-]{1,128}$/u),
              saidInChat: { threadId: BOUND_THREAD_ID, messageId: id, delegated: true },
            },
          });
          expect((yield* answer(request)).structuredContent).toEqual({
            message: "Recorded: renew, region=west",
          });
        }).pipe(Effect.provide(chatServer(store)));
        yield* Effect.gen(function* () {
          expect((yield* answer({ ...request, delegated: false })).isError).toBe(true);
          expect((yield* answer({ ...request, choice: "cancel" })).isError).toBe(true);
          expect((yield* answer(request)).structuredContent).toEqual({
            message: "Recorded: renew, region=west",
          });
          expect(store.submissions).toHaveLength(1);
        }).pipe(Effect.provide(chatServer(store)));
        // A lost request before the service stored anything must also send identical provenance.
        store.card = original;
        store.loseReply = false;
        expect((yield* answer(request).pipe(Effect.provide(chatServer(store)))).isError).toBe(
          false,
        );
        expect(store.submissions[1]).toEqual(store.submissions[0]);
      }),
  );

  it.live(
    "checks ownership after restart, refuses unrelated undo failures and annotates only an expired undo",
    () =>
      Effect.gen(function* () {
        const store = yield* storeFixture;
        store.messages.push(opening());
        expect((yield* answer().pipe(Effect.provide(chatServer(store)))).isError).toBe(false);
        const answered = store.card;
        const provenance = answered.answer!.provenance!;
        const said = provenance.saidInChat!;
        store.capability = "disconnect";
        store.messages.push(human("Stop the renewal, please.", "undo"));
        yield* Effect.gen(function* () {
          expect((yield* read()).structuredContent).toMatchObject({ messageId: "undo" });
          for (const change of [
            { submissionKey: "wrong" },
            { provenance: { ...provenance, surface: "t3" } },
            { provenance: { ...provenance, saidInChat: { ...said, threadId: UNBOUND_THREAD_ID } } },
            { provenance: { ...provenance, saidInChat: { ...said, messageId: "other" } } },
          ]) {
            store.card = { ...answered, answer: { ...answered.answer, ...change } };
            expect((yield* undo()).isError).toBe(true);
          }
          store.card = answered;
          store.messages.push(human("no, wait", "later", 3));
          expect((yield* undo()).isError).toBe(true);
          store.messages.pop();
          expect(store.undos).toEqual([]);
          for (const error of ["AlreadyClosed", "SubmissionConflict"]) {
            store.undoError = error;
            expect((yield* undo()).isError).toBe(true);
            expect(store.card.notes).toEqual([]);
          }
          store.undoError = "UndoTooLate";
          expect((yield* undo()).structuredContent).toEqual({
            message: "Too late to undo. Your words were added to the card as a note.",
          });
          expect(store.card.notes).toMatchObject([{ body: "Stop the renewal, please." }]);
          expect(store.verifiedJwtClaims.at(-1)).toMatchObject({
            path: "/side-chat/AnnotateDecision",
            threadId: BOUND_THREAD_ID,
          });
        }).pipe(Effect.provide(chatServer(store)));
      }),
  );

  it("only exposes the five card-scoped tools", () => {
    const names = Object.keys(DecisionSideChatToolkit.tools).sort();
    expect(names).toEqual([
      "decision_AnnotateDecision_send",
      "decision_AnswerDecision_send",
      "decision_GetDecision_ask",
      "decision_UndoDecision_send",
      "decision_WakeDecision_send",
    ]);
  });

  it.live(
    "serves get, annotate, and wake with card-scoped HS256 JWTs and refuses unbound or mismatched calls",
    () =>
      Effect.gen(function* () {
        const store = yield* Effect.acquireRelease(
          Effect.promise(() => startFakeSideChatStore()),
          (handle) => Effect.promise(() => handle.close()),
        );
        const env: Record<string, string> = {
          T3CODE_DECISION_INBOX_URL: store.baseUrl,
          T3CODE_DECISION_INBOX_TOKEN: PERSON_TOKEN,
          T3CODE_DECISION_INBOX_SIDE_CHAT_SECRET: SIDE_CHAT_SECRET,
        };
        const serverLayer = decisionServer(env);

        yield* Effect.gen(function* () {
          const mcp = yield* McpServer.McpServer;
          expect(mcp.tools.map(({ tool }) => tool.name).sort()).toEqual([
            "decision_AnnotateDecision_send",
            "decision_AnswerDecision_send",
            "decision_GetDecision_ask",
            "decision_UndoDecision_send",
            "decision_WakeDecision_send",
            "decision_show",
          ]);
          const shown = yield* callTool(
            "decision_show",
            { id: "dec-bound-1" },
            threadScope(UNBOUND_THREAD_ID),
          );
          expect(shown.structuredContent).toEqual({
            project: "billing",
            itemId: "dec-bound-1",
            message: "Open the Inbox to answer",
          });

          // Read bound decision card.
          const readResult = yield* callTool(
            "decision_GetDecision_ask",
            {},
            threadScope(BOUND_THREAD_ID),
          );
          expect(readResult.isError).toBe(false);
          expect(readResult.structuredContent).toMatchObject({
            decision: {
              itemId: "dec-bound-1",
              title: "Confirm vendor renewal terms?",
              status: "deferred",
              snoozeReason: "investigating",
            },
          });

          // Annotate bound card without waking.
          const annotateResult = yield* callTool(
            "decision_AnnotateDecision_send",
            { body: "Confirmed 15% discount applies.", idempotencyKey: "note-1" },
            threadScope(BOUND_THREAD_ID),
          );
          expect(annotateResult.isError).toBe(false);
          expect(annotateResult.structuredContent).toMatchObject({
            ok: true,
            decisionId: "dec-bound-1",
            decision: {
              status: "deferred",
              notes: [{ author: "side_chat", body: "Confirmed 15% discount applies." }],
            },
          });

          // Wake bound card with a summary.
          const wakeResult = yield* callTool(
            "decision_WakeDecision_send",
            { summary: "Ready for your ruling.", idempotencyKey: "wake-1" },
            threadScope(BOUND_THREAD_ID),
          );
          expect(wakeResult.isError).toBe(false);
          expect(wakeResult.structuredContent).toMatchObject({
            ok: true,
            decisionId: "dec-bound-1",
            decision: { status: "open" },
          });

          // Unbound thread is refused before minting any JWT.
          const unboundResult = yield* callTool(
            "decision_GetDecision_ask",
            {},
            threadScope(UNBOUND_THREAD_ID),
          );
          expect(unboundResult.isError).toBe(true);
          expect(unboundResult.content[0]).toMatchObject({
            type: "text",
            text: expect.stringContaining("capability_denied"),
          });

          // Mismatched decisionId on bound thread is refused before minting any JWT.
          const mismatchResult = yield* callTool(
            "decision_AnnotateDecision_send",
            { decisionId: "dec-other-999", body: "Should never reach store." },
            threadScope(BOUND_THREAD_ID),
          );
          expect(mismatchResult.isError).toBe(true);
          expect(mismatchResult.content[0]).toMatchObject({
            type: "text",
            text: expect.stringContaining("capability_denied"),
          });

          // Outside clients (non-thread callers) are rejected at MCP boundary.
          const outsideResult = yield* Effect.flip(
            callTool("decision_GetDecision_ask", {}, outsideClientScope),
          );
          expect(outsideResult).toMatchObject({ _tag: "InvalidParams" });
        }).pipe(Effect.provide(serverLayer));

        // Verify all 3 side-chat requests carried valid card-scoped HS256 JWTs for dec-bound-1.
        expect(store.verifiedJwtClaims).toEqual([
          {
            path: "/side-chat/GetDecision",
            decisionId: "dec-bound-1",
            threadId: BOUND_THREAD_ID,
            aud: "decision-side-chat",
          },
          {
            path: "/side-chat/AnnotateDecision",
            decisionId: "dec-bound-1",
            threadId: BOUND_THREAD_ID,
            aud: "decision-side-chat",
          },
          {
            path: "/side-chat/WakeDecision",
            decisionId: "dec-bound-1",
            threadId: BOUND_THREAD_ID,
            aud: "decision-side-chat",
          },
        ]);
      }),
  );
});
