// oxlint-disable effecttsgo/node-builtin-import -- integration tests run a real local Node HTTP server to verify HS256 JWTs
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { decisionFromToolItem } from "@t3tools/shared/toolOutput";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { describe } from "vite-plus/test";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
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

interface SideChatStoreServer {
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
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    verifiedJwtClaims,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const makeThreadsLayer = () =>
  Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
      ThreadManagementService.ThreadManagementService.of({
        ...real,
        getThreadShell: (id) =>
          Effect.succeed({
            ...McpToolAccessTestkit.liveThreadShell(id, { runtimeMode: "auto" }),
            worktreePath: import.meta.dirname,
          }),
      }),
    ),
  );

const decisionServer = (env: Record<string, string>) => {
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
    Layer.provide(makeThreadsLayer()),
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

describe("decisionSideChat MCP toolkit", () => {
  it("never exposes any ruling, submit, answer, or undo tool", () => {
    const names = Object.keys(DecisionSideChatToolkit.tools).sort();
    expect(names).toEqual([
      "decision_AnnotateDecision_send",
      "decision_GetDecision_ask",
      "decision_WakeDecision_send",
    ]);
    for (const name of names) {
      expect(name.toLowerCase()).not.toMatch(/submit|answer|rule|ruling|undo/u);
    }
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
            "decision_GetDecision_ask",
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
