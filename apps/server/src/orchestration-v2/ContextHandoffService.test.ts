import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ContextTransferId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import keySamples from "../sourceControl/keySamples.json" with { type: "json" };
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  makeThread,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import { ProjectionStoreThreadNotFoundError } from "./ProjectionStore.ts";

const PARENT = ThreadId.make("thread:parent");

const layerTest = ContextHandoffService.layer.pipe(
  Layer.provide(IdAllocator.layer),
  Layer.provideMerge(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(NodeCrypto.layerSecureRandom),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-" })),
  Layer.provideMerge(NodeServices.layer),
);

function importedItem(
  input:
    | {
        readonly role: "user";
        readonly id: string;
        readonly text: string;
        readonly ordinal: number;
      }
    | {
        readonly role: "assistant";
        readonly id: string;
        readonly text: string;
        readonly ordinal: number;
      },
): OrchestrationV2TurnItem {
  const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const base = {
    id: TurnItemId.make(`turn-item:${input.id}`),
    threadId: ThreadId.make("thread:legacy-context"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    messageId: MessageId.make(`message:${input.id}`),
    text: input.text,
  };
  return input.role === "user"
    ? {
        ...base,
        createdBy: "user",
        creationSource: "server",
        type: "user_message",
        inputIntent: "turn_start",
        attachments: [],
      }
    : {
        ...base,
        type: "assistant_message",
        streaming: false,
      };
}

it.layer(layerTest)("ContextHandoffService legacy import", (it) => {
  it.effect("prepares imported history for the first native v2 turn", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({ role: "user", id: "one", text: "What did we decide?", ordinal: 1 }),
          importedItem({
            role: "assistant",
            id: "two",
            text: "We decided to keep the migration lightweight.",
            ordinal: 2,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.equal(handoff.strategy, "manual_context");
      assert.deepStrictEqual(handoff.fromProviderThreadIds, []);
      assert.include(handoff.summaryText, "What did we decide?");
      assert.include(handoff.summaryText, "keep the migration lightweight");
    }),
  );

  it.effect("drops older turns once a newer turn is truncated", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({ role: "user", id: "older", text: "OLDER_TURN", ordinal: 1 }),
          importedItem({
            role: "assistant",
            id: "truncated",
            text: `${"x".repeat(35_000)} final words`,
            ordinal: 2,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.include(handoff.summaryText, "Assistant:\n... final words");
      assert.notInclude(handoff.summaryText, "OLDER_TURN");
    }),
  );
});

it.layer(layerTest)("ContextHandoffService token cap", (it) => {
  it.effect("keeps a long answer and its Reply link within the token cap", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const replyText = "Detailed plan.\n".repeat(1_400);
      const answer = importedItem({
        role: "assistant",
        id: "long-reply",
        text: replyText,
        ordinal: 2,
      });
      const reply = importedItem({
        role: "user",
        id: "reply",
        text: "[Plan](t3-context://v1/response/plan) Use that.",
        ordinal: 3,
      });
      if (reply.type !== "user_message") return assert.fail("Expected a user message");
      const response = {
        version: 1,
        kind: "response",
        contextId: ComposerContextId.make("plan"),
        label: "Plan",
        itemId: answer.id,
        citation: {
          version: 1,
          environmentId: EnvironmentId.make("local"),
          threadId: answer.threadId,
          messageId: MessageId.make("message:long-reply"),
          text: "Detailed plan.",
          start: 0,
          end: 14,
          prefix: "",
          suffix: "",
        },
      } as const;
      const removed = { ...response, contextId: ComposerContextId.make("removed") };
      const items = [
        importedItem({ role: "user", id: "request", text: "Write a plan", ordinal: 1 }),
        answer,
        { ...reply, context: { version: 1, records: [response, removed] } as const },
      ];
      const handoff = yield* service.prepareProviderHandoff({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:handoff"),
        transferId: null,
        fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
        toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
        fromProviderInstanceId: ProviderInstanceId.make("codex"),
        toProviderInstanceId: ProviderInstanceId.make("claude"),
        coveredRunOrdinals: { from: 1, to: 1 },
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
        strategy: "full_thread_summary",
        items,
      });
      const mergeBack = yield* service.prepareForkDelta({
        sourceThreadId: ThreadId.make("thread:legacy-context"),
        targetThreadId: ThreadId.make("thread:parent"),
        targetRunId: RunId.make("run:merge-back"),
        transferId: null,
        fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
        toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
        fromProviderInstanceId: ProviderInstanceId.make("codex"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        coveredRunOrdinals: { from: 1, to: 1 },
        deltaItems: items,
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });
      const expected = [
        "Write a plan",
        replyText,
        reply.text +
          '\n[Reply plan: t3_thread_read({"threadId":"thread:legacy-context","environmentId":"local","itemId":"turn-item:long-reply"})]',
      ];
      assert.deepEqual(
        handoff.history?.messages.map((message) => message.text),
        expected,
      );
      assert.deepEqual(
        mergeBack.history?.messages.map((message) => message.text),
        expected,
      );
      assert.equal(handoff.history?.omittedItems, 0);
    }),
  );

  it.effect(
    "preserves attached Thread context sources across provider handoff and fork delta",
    () =>
      Effect.gen(function* () {
        const service = yield* ContextHandoffService.ContextHandoffServiceV2;
        const attachedThreadId = ThreadId.make(
          "mcp:launch:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        );
        const contextId = ComposerContextId.make(
          "thread_mcp-launch-0123456789abcdef0123456789abcd-1a2b3c4d5e6f7890",
        );
        const followUp = importedItem({
          role: "user",
          id: "attached-thread",
          text: `Coordinate with [Example attached thread](t3-context://v1/thread/${contextId}).`,
          ordinal: 1,
        });
        if (followUp.type !== "user_message") return assert.fail("Expected a user message");
        const attached = {
          version: 1,
          kind: "thread",
          contextId,
          label: "Example attached thread",
          environmentId: EnvironmentId.make("env-remote"),
          threadId: attachedThreadId,
          title: "Example attached thread",
        } as const;
        const unreferenced = {
          ...attached,
          contextId: ComposerContextId.make("thread_removed"),
          threadId: ThreadId.make("thread:removed"),
        } as const;
        const items = [
          {
            ...followUp,
            context: { version: 1, records: [attached, attached, unreferenced] } as const,
          },
        ];
        const handoff = yield* service.prepareProviderHandoff({
          threadId: ThreadId.make("thread:legacy-context"),
          targetRunId: RunId.make("run:handoff-thread-context"),
          transferId: null,
          fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
          toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
          fromProviderInstanceId: ProviderInstanceId.make("codex"),
          toProviderInstanceId: ProviderInstanceId.make("antigravity"),
          coveredRunOrdinals: { from: 1, to: 1 },
          createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
          strategy: "full_thread_summary",
          items,
        });
        const mergeBack = yield* service.prepareForkDelta({
          sourceThreadId: ThreadId.make("thread:legacy-context"),
          targetThreadId: ThreadId.make("thread:parent"),
          targetRunId: RunId.make("run:merge-back-thread-context"),
          transferId: null,
          fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
          toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
          fromProviderInstanceId: ProviderInstanceId.make("codex"),
          toProviderInstanceId: ProviderInstanceId.make("codex"),
          coveredRunOrdinals: { from: 1, to: 1 },
          deltaItems: items,
          createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
        });
        const expected = [
          followUp.text +
            `\n[Thread ${contextId}: t3_thread_read({"threadId":"${attachedThreadId}","environmentId":"env-remote"})]`,
        ];
        assert.deepEqual(
          handoff.history?.messages.map((message) => message.text),
          expected,
        );
        assert.deepEqual(
          mergeBack.history?.messages.map((message) => message.text),
          expected,
        );
        assert.include(handoff.summaryText, expected[0]!);
      }),
  );

  it.effect("carries comments and excerpts the user attached, apart from the message text", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const element = {
        pageUrl: "http://localhost:5173/cart",
        pageTitle: "Cart",
        tagName: "button",
        selector: "#checkout",
        htmlPreview: "<button id='checkout'>Pay</button>",
        componentName: "CheckoutButton",
        source: null,
        styles: "color: rgb(1, 2, 3);",
      };
      const records = [
        {
          version: 1,
          kind: "review-comment",
          contextId: ComposerContextId.make("comment"),
          label: "cart.ts L4",
          sectionId: "section",
          sectionTitle: "Working tree",
          filePath: "src/cart.ts",
          startIndex: 4,
          endIndex: 4,
          rangeLabel: "L4",
          text: "Please rename this to grandTotal73",
          diff: `+const total = 1;\n${"+x\n".repeat(4_000)}`,
        },
        {
          version: 1,
          kind: "preview-annotation",
          contextId: ComposerContextId.make("annotation"),
          label: "Cart",
          annotationId: "annotation",
          pageUrl: element.pageUrl,
          pageTitle: element.pageTitle,
          comment: "Make this button wider",
          targetSummary: "button#checkout",
          styleChanges: ["width: 240px"],
          elements: [element],
        },
        {
          version: 1,
          kind: "element",
          contextId: ComposerContextId.make("picked"),
          label: "button",
          ...element,
        },
        {
          version: 1,
          kind: "terminal",
          contextId: ComposerContextId.make("terminal"),
          label: "zsh 1-2",
          terminalId: "terminal",
          terminalLabel: "zsh",
          lineStart: 1,
          lineEnd: 2,
          text: "$ vp test\nFAIL cart.test.ts",
        },
        {
          version: 1,
          kind: "terminal",
          contextId: ComposerContextId.make("removed"),
          label: "zsh 9",
          terminalId: "terminal",
          terminalLabel: "zsh",
          lineStart: 9,
          lineEnd: 9,
          text: "removed from the message",
        },
      ] as const;
      const commented = importedItem({
        role: "user",
        id: "commented",
        text: "Fix [cart.ts L4](t3-context://v1/review-comment/comment) [Cart](t3-context://v1/preview-annotation/annotation) [button](t3-context://v1/element/picked) [zsh 1-2](t3-context://v1/terminal/terminal)",
        ordinal: 1,
      });
      if (commented.type !== "user_message") return assert.fail("Expected a user message");
      const items = [{ ...commented, context: { version: 1, records } as const }];
      const createdAt = DateTime.makeUnsafe("2026-01-02T00:00:00.000Z");
      const route = {
        targetRunId: RunId.make("run:handoff-comments"),
        transferId: null,
        fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
        toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
        fromProviderInstanceId: ProviderInstanceId.make("claude"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        coveredRunOrdinals: { from: 1, to: 1 },
        createdAt,
      };
      const handoffs = [
        yield* service.prepareProviderHandoff({
          ...route,
          threadId: commented.threadId,
          strategy: "full_thread_summary",
          items,
        }),
        yield* service.prepareForkDelta({
          ...route,
          sourceThreadId: commented.threadId,
          targetThreadId: ThreadId.make("thread:parent"),
          deltaItems: items,
        }),
        yield* service.prepareLegacyImport({ ...route, threadId: commented.threadId, items }),
      ];
      for (const handoff of handoffs) {
        const message = handoff.history?.messages[0];
        assert.equal(message?.text, commented.text);
        assert.equal(
          message?.attachedComments,
          [
            "[Review comment comment]",
            "file: src/cart.ts",
            "range: L4 (4-4)",
            "section: Working tree",
            "comment:",
            "  Please rename this to grandTotal73",
            "[Preview annotation annotation]",
            "page: Cart",
            "url: http://localhost:5173/cart",
            "comment: Make this button wider",
            "targets: button#checkout",
            "requested visual changes:",
            "- width: 240px",
            "element 1:",
            "  url: http://localhost:5173/cart",
            "  tag: button",
            "  title: Cart",
            "  selector: #checkout",
            "  component: CheckoutButton",
            "[Element picked]",
            "url: http://localhost:5173/cart",
            "tag: button",
            "title: Cart",
            "selector: #checkout",
            "component: CheckoutButton",
          ].join("\n"),
        );
        const excerpts = message?.attachedExcerpts ?? "";
        assert.include(excerpts, "[Review comment comment diff]\n+const total = 1;\n+x");
        // The diff takes the whole allowance, so the later captures are left out, not the message.
        assert.isTrue(excerpts.endsWith("\n[truncated]"));
        assert.isBelow(excerpts.length, 8_100);
        assert.notInclude(excerpts, "FAIL cart.test.ts");
        assert.notInclude(`${message?.attachedComments}${excerpts}`, "removed from the message");
      }
      assert.include(handoffs[0]!.summaryText, "Please rename this to grandTotal73");
      assert.deepEqual(
        ContextHandoffService.attachedContext(
          { ...commented, context: { version: 1, records: records.slice(3) } },
          8_000,
        ),
        { attachedExcerpts: "[Terminal terminal zsh lines 1-2]\n$ vp test\nFAIL cart.test.ts" },
      );
    }),
  );
});

it.effect("caps the side chat context block without summarizing discarded parent history", () =>
  Effect.gen(function* () {
    const parentThreadId = ThreadId.make("thread:side-chat-parent");
    let summarizedItems = 0;
    const parentItems = Array.from({ length: 60 }, (_, index) => ({
      ...importedItem({
        role: index % 2 === 0 ? "user" : "assistant",
        id: `parent-${index}`,
        text: `item-${index} ${"x".repeat(228)}😀${"x".repeat(70)}`,
        ordinal: index,
      }),
      get text() {
        summarizedItems++;
        return `item-${index} ${"x".repeat(228)}😀${"x".repeat(70)}`;
      },
    }));
    const service = yield* ContextHandoffService.ContextHandoffServiceV2;
    const handoff = yield* service.prepareSideChatContext({
      hasDecisionCard: true,
      parentThreadId,
      threadId: ThreadId.make("thread:side-chat"),
      targetRunId: RunId.make("run:side-chat"),
      transferId: ContextTransferId.make("transfer:side-chat"),
      toProviderThreadId: ProviderThreadId.make("provider-thread:side-chat"),
      fromProviderInstanceId: ProviderInstanceId.make("codex"),
      toProviderInstanceId: ProviderInstanceId.make("codex"),
      coveredRunOrdinals: { from: 1, to: 1 },
      parentItems,
      createdAt: DateTime.makeUnsafe(0),
    });
    const context = handoff.summaryText;
    assert.include(context, "decision_GetDecision_ask");
    assert.include(context, "decision_CloseDecision_send");
    assert.include(
      context,
      "Nothing was recorded. This guarded card needs confirmation in the Inbox.",
    );
    assert.include(context, "This can't be undone, so please confirm it on the card.");
    assert.include(context, "Only when reversible is missing");
    assert.include(context, "Which option do you mean?");
    assert.include(context, "Use tools as needed");
    assert.notInclude(context, "Got it:");
    assert.isBelow(summarizedItems, parentItems.length);

    assert.include(context, "- Earlier items truncated.");
    assert.notInclude(context, "item-0 ");
    assert.include(context, "- Assistant: item-59 ");
    assert.isAtMost(context.length, 8_000);
    assert.isTrue(context.isWellFormed());
    assert.isTrue(
      context.endsWith(
        `Use t3_thread_read on thread ${parentThreadId} to see the main thread's live state.`,
      ),
    );

    const framingOnly = ContextHandoffService.makeSideChatContext({
      parentThreadId,
      digest: [],
    });
    assert.isTrue(framingOnly.startsWith("You are in a side chat beside the main thread."));
    assert.notInclude(framingOnly, "Main thread activity");
    assert.notInclude(framingOnly, "decision_GetDecision_ask");
    assert.notInclude(framingOnly, "decision_CloseDecision_send");

    const multiFilePatch = ContextHandoffService.makeSideChatContext({
      parentThreadId,
      digest: [
        {
          id: TurnItemId.make("turn-item:patch"),
          threadId: parentThreadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 60,
          status: "completed",
          title: null,
          startedAt: null,
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(0),
          type: "file_change",
          fileName: "src/a.ts",
          changes: [
            { operation: "update", path: "src/a.ts" },
            { operation: "add", path: "src/b.ts" },
            { operation: "update", path: "src/new.ts", oldPath: "src/old.ts" },
          ],
        },
      ],
    });
    assert.include(multiFilePatch, "- File change: src/a.ts, src/b.ts, src/new.ts");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("inherited history stops at a missing fork ancestor", () =>
  Effect.gen(function* () {
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const threadId = ThreadId.make("thread:fork-of-missing");
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:fork-of-missing"),
      title: "Fork of a missing thread",
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: {
        type: "run",
        threadId: ThreadId.make("thread:missing-ancestor"),
        runId: RunId.make("run:missing-ancestor"),
      },
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      deletedAt: null,
    };
    const items = yield* ContextHandoffService.readInheritedHandoffItems(
      {
        getBoundedHandoffItems: () => Effect.succeed([]),
        getForkSourceRunIds: () => Effect.succeed([]),
        getThreadRecords: (missing) =>
          Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: missing })),
      },
      thread,
    );
    assert.deepEqual(items, []);
  }),
);

const clearNow = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const clearAncestorId = ThreadId.make("thread:ancestor-before-clear");
const clearSourceId = ThreadId.make("thread:source-with-clear");
const clearAncestorRunId = RunId.make("run:ancestor-1");

function clearRun(id: RunId, threadId: ThreadId, ordinal: number, freshContext?: boolean) {
  return {
    id,
    threadId,
    ordinal,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    providerThreadId: ProviderThreadId.make(`pt:${id}`),
    userMessageId: MessageId.make(`msg:${id}`),
    rootNodeId: null as never,
    activeAttemptId: null,
    status: "completed" as const,
    queuePosition: null,
    requestedAt: clearNow,
    startedAt: clearNow,
    completedAt: clearNow,
    checkpointId: null,
    contextHandoffId: null,
    ...(freshContext ? { freshContext: true } : {}),
  };
}

function clearUserItem(
  id: string,
  threadId: ThreadId,
  runId: RunId,
  text: string,
  ordinal: number,
  scheduledTaskId?: string,
) {
  return {
    ...importedItem({ role: "user", id, text, ordinal }),
    threadId,
    runId,
    ...(scheduledTaskId === undefined ? {} : { scheduledTaskId }),
  } as OrchestrationV2TurnItem;
}

function clearThread(
  id: ThreadId,
  forkedFrom: OrchestrationV2AppThread["forkedFrom"],
): OrchestrationV2AppThread {
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: ProjectId.make("project:clear-fork"),
    title: id,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: clearAncestorId },
    forkedFrom,
    createdAt: clearNow,
    updatedAt: clearNow,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    deletedAt: null,
  };
}

/** Portable fork history of a source forked from an ancestor, through its last run. */
const readClearFork = Effect.fn(function* (
  sourceRuns: ReadonlyArray<ReturnType<typeof clearRun>>,
  sourceItems: ReadonlyArray<OrchestrationV2TurnItem>,
) {
  const sourceThread = clearThread(clearSourceId, {
    type: "run",
    threadId: clearAncestorId,
    runId: clearAncestorRunId,
  });
  const fork = clearThread(ThreadId.make("thread:clear-fork"), {
    type: "run",
    threadId: clearSourceId,
    runId: sourceRuns.at(-1)!.id,
  });
  const store = {
    getForkSourceRunIds: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === clearSourceId ? [clearAncestorRunId] : sourceRuns.map((run) => run.id),
      ),
    getBoundedHandoffItems: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === clearAncestorId
          ? [clearUserItem("anc", clearAncestorId, clearAncestorRunId, "ancestor history", 1)]
          : sourceItems,
      ),
    getThreadRecords: (threadId: ThreadId) =>
      Effect.succeed(
        (threadId === clearAncestorId
          ? {
              thread: clearThread(clearAncestorId, null),
              runs: [clearRun(clearAncestorRunId, clearAncestorId, 1)],
              attempts: [],
            }
          : {
              thread: sourceThread,
              runs: sourceRuns,
              attempts: [],
            }) as never,
      ),
  };
  const { items } = yield* ContextHandoffService.readForkHistoryItems(
    store as never,
    sourceRuns.at(-1)!,
    fork,
  );
  return items.map((item) => ("type" in item && item.type === "user_message" ? item.text : ""));
});

it.effect("portable fork history stops at /clear (freshContext) and drops ancestor history", () =>
  Effect.gen(function* () {
    const before = RunId.make("run:source-1");
    const clear = RunId.make("run:source-2-clear");
    const texts = yield* readClearFork(
      [clearRun(before, clearSourceId, 1), clearRun(clear, clearSourceId, 2, true)],
      [
        clearUserItem("old", clearSourceId, before, "before clear", 1),
        clearUserItem("new", clearSourceId, clear, "after clear", 2),
      ],
    );
    assert.deepEqual(texts, ["after clear"]);
  }),
);

type UserItem = Extract<OrchestrationV2TurnItem, { type: "user_message" }>;

/** One finished turn per entry: the prompt, then the assistant's answer. */
function switchedThread(input: {
  readonly threadId: string;
  readonly turns: ReadonlyArray<{
    readonly prompt: string;
    readonly from: Partial<UserItem>;
    readonly status?: "completed" | "interrupted" | "cancelled";
    readonly answer?: string;
    /** The scheduled job whose private session ran it. Its first turn opened that session. */
    readonly job?: string;
  }>;
}) {
  const threadId = ThreadId.make(input.threadId);
  const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const runs = input.turns.map(({ status = "completed", job }, index) => ({
    id: RunId.make(`run:${index + 1}`),
    threadId,
    ordinal: index + 1,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "example" },
    providerThreadId: ProviderThreadId.make(`provider-thread:${job ?? "source"}`),
    ...(job === undefined || input.turns.findIndex((turn) => turn.job === job) !== index
      ? {}
      : { freshContext: true }),
    userMessageId: MessageId.make(`message:u${index + 1}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: now,
    startedAt: status === "cancelled" ? null : now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
  }));
  const items = input.turns.flatMap((turn, index) => {
    const runId = runs[index]!.id;
    const prompt = importedItem({
      role: "user",
      id: `u${index + 1}`,
      text: turn.prompt,
      ordinal: index * 2,
    });
    return [
      { ...prompt, threadId, runId, ...turn.from } as OrchestrationV2TurnItem,
      ...(turn.answer === undefined
        ? []
        : [
            {
              ...importedItem({
                role: "assistant",
                id: `a${index + 1}`,
                text: turn.answer,
                ordinal: index * 2 + 1,
              }),
              threadId,
              runId,
            },
          ]),
    ];
  });
  return {
    threadId,
    targetRunId: RunId.make("run:switch"),
    transferId: null,
    fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
    toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
    fromProviderInstanceId: ProviderInstanceId.make("codex"),
    toProviderInstanceId: ProviderInstanceId.make("claude"),
    coveredRunOrdinals: { from: 1, to: runs.length },
    strategy: "delta_since_target_last_seen" as const,
    runs,
    items,
    createdAt: now,
  };
}

const typed = { createdBy: "user", creationSource: "mobile" } as const;
const mail = {
  createdBy: "agent",
  creationSource: "mcp",
  senderThreadId: ThreadId.make("thread:elsewhere"),
} as const;

it.layer(layerTest)("ContextHandoffService long gaps", (it) => {
  it.effect("keeps every request and decision when other agents' mail fills the gap", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const noise = Array.from({ length: 150 }, (_, index) => ({
        prompt: `status ${index} ${"m".repeat(2_000)}`,
        from: mail,
        answer: `noted ${index} ${"a".repeat(1_000)}`,
      }));
      const handoff = yield* service.prepareProviderHandoff(
        switchedThread({
          threadId: "thread:gap",
          turns: [
            { prompt: "build the importer", from: typed, answer: "Started." },
            ...noise,
            { prompt: "the archive stays read-only", from: typed, answer: "Understood." },
            {
              prompt: "Send the draft: yes",
              from: { createdBy: "user", creationSource: "html_card" },
              answer: "Sent.",
            },
            // Stored before answers said who gave them.
            {
              prompt: "Delete the old exports?\nYes",
              from: {
                createdBy: "user",
                creationSource: "server",
                messageId: MessageId.make("async-answer:old-exports"),
              },
              answer: "Deleted.",
            },
            { prompt: "ship it", from: typed, status: "interrupted" },
            { prompt: "forget this one", from: typed, status: "cancelled" },
            {
              prompt: `${"log ".repeat(20_000)}the last sentence matters`,
              from: typed,
              answer: "Read.",
            },
            ...noise,
          ],
        }),
      );
      const text = handoff.summaryText;
      assert.isAtMost(Buffer.byteLength(text), 128_000);
      assert.include(text, "the archive stays read-only");
      // Its answer stands beside it, ahead of 150 newer answers to other agents.
      assert.include(text, "Understood.");
      assert.include(text, "the last sentence matters");
      assert.match(
        text,
        /user decided, for that action at that time only; turn finished\][^[]*\[[^[]*Send the draft/u,
      );
      assert.match(
        text,
        /; answer to a question; who gave it was not recorded; turn finished\]\nDelete the old exports/u,
      );
      assert.match(text, /user; turn stopped\]\nship it/u);
      assert.notInclude(text, "forget this one");
      assert.match(text, /LEFT OUT: .*messages from other agents/u);
      assert.match(text, /it permits nothing now[^\n]*a fresh answer to that question\.$/u);
      // The five are the user's own; the line says "your messages", which the answer may not be.
      assert.deepInclude(handoff.carried, { requests: 5, requestsOmitted: 0 });
    }),
  );

  it.effect("puts a job's turn that somebody wrote in with the requests, its others last", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const scheduled = {
        createdBy: "user",
        creationSource: "server",
        scheduledTaskId: ScheduledTaskId.make("task:daily"),
      } as const;
      const { summaryText } = yield* service.prepareProviderHandoff(
        switchedThread({
          threadId: "thread:job",
          turns: [
            { prompt: "build the importer", from: typed, answer: "Started." },
            { prompt: "the key expires soon", from: mail, answer: "Key noted." },
            { prompt: "daily job", from: scheduled, answer: "Job report.", job: "job" },
            { prompt: "skip the archive", from: typed, answer: "Archive skipped.", job: "job" },
            ...Array.from({ length: 100 }, (_, index) => ({
              prompt: "daily job",
              from: scheduled,
              answer: `report ${index} ${"a".repeat(3_000)}`,
              job: `job-${index}`,
            })),
            { prompt: "thanks", from: typed, answer: "Any time." },
          ],
        }),
      );
      assert.match(summaryText, /; user; [^\n]*\]\nskip the archive/u);
      assert.include(summaryText, "Archive skipped.");
      // Older than every report of a job, and still ahead of them.
      assert.include(summaryText, "Key noted.");
      assert.include(summaryText, "report 99 ");
      assert.notInclude(summaryText, "report 0 ");
    }),
  );

  it.effect.each([
    { relation: "subagent", person: false, director: true },
    { relation: "subagent", person: true, director: true },
    // Another agent started it, and nobody typed there: its first sender directs it.
    { relation: null, person: false, director: true },
    { relation: null, person: true, director: false },
  ] as const)(
    "ranks the sending agent for relation=$relation, person=$person without calling it the user",
    ({ relation, person, director }) =>
      Effect.gen(function* () {
        const service = yield* ContextHandoffService.ContextHandoffServiceV2;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const id = ThreadId.make(`thread:directed:${relation}:${person}`);
        const input = switchedThread({
          threadId: id,
          turns: [
            { prompt: "never touch the schema", from: { ...mail, senderThreadId: PARENT } },
            ...(person ? [{ prompt: "looks good", from: typed }] : []),
            ...Array.from({ length: 100 }, () => ({ prompt: "m".repeat(3_000), from: mail })),
          ],
        });
        yield* store.apply(
          threadCreatedEvent(
            `event:${id}`,
            makeThread(id, input.createdAt, {
              lineage: {
                parentThreadId: relation === null ? null : PARENT,
                relationshipToParent: relation,
                rootThreadId: relation === null ? id : PARENT,
              },
            }),
          ),
        );
        yield* Effect.forEach(input.items, (item, index) =>
          store.apply(turnItemUpdatedEvent(`event:${id}:${index}`, item)),
        );
        const { summaryText, carried } = yield* service.prepareProviderHandoff(input);
        assert.equal(summaryText.includes("never touch the schema"), director);
        assert.equal(
          summaryText.includes("the agent directing this thread, not the user; turn finished]"),
          director,
        );
        assert.equal(carried?.fromAgent === true, director && !person);
      }),
  );

  it.effect("names the runs a session missed, and does not call a guest's words the user's", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const input = switchedThread({
        threadId: "thread:missed",
        turns: Array.from({ length: 9 }, (_, index) => ({
          prompt: `request ${index + 1}`,
          from: typed,
          answer: `answer ${index + 1}`,
        })),
      });
      const missed = new Set([input.runs[4]!.id, input.runs[7]!.id, input.runs[8]!.id]);
      const guest = importedItem({ role: "user", id: "guest", text: "let me in", ordinal: 0 });
      const { summaryText, history } = yield* service.prepareProviderHandoff({
        ...input,
        coveredRunOrdinals: { from: 5, to: 9 },
        items: [
          {
            ...guest,
            context: {
              version: 1,
              records: [],
              guest: { guestMessageId: "g", name: "Sam", text: "let me in", shareId: "s" },
            },
          } as unknown as OrchestrationV2TurnItem,
          ...input.items.filter((item) => item.runId !== null && missed.has(item.runId)),
        ],
      });
      assert.match(summaryText, /runs 5, 8-9, [^\n]* went on without you/u);
      assert.equal(history?.messages[0]?.sender, "other");
    }),
  );

  it.effect("takes known kinds of secrets out and leaves the rest of the message", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const value = ["a1B2c3D4", "e5F6g7H8"].join("");
      const keys = [
        ...keySamples.finds.map((sample) => sample.parts.join("")),
        `Bearer ${value}`,
        `https://sam:${value}@example.com/feed`,
        `password: ${value}`,
        `token = ${value}`,
        `{"api_key": "${value}"}`,
        `-----BEGIN PRIVATE KEY-----\n${value}\n-----END PRIVATE KEY-----`,
        // Its first line is lost.
        `${value}+/=\n${value}\n-----END RSA PRIVATE KEY-----`,
      ];
      const plain = "The password page needs a token field, says the secret santa team.";
      // Long enough that history is cut, with a key across the middle of one message.
      const long = `${"x ".repeat(1_990)}password: ${value}${value} ${"y ".repeat(40_000)}`;
      const input = switchedThread({
        threadId: "thread:typed-secrets",
        turns: [
          ...keys.map((key) => ({
            prompt: `before ${key} after`,
            from: typed,
            answer: `It is ${key}`,
          })),
          { prompt: plain, from: typed },
          { prompt: long, from: typed },
        ],
      });
      const {
        messageId: _messageId,
        text: _text,
        ...base
      } = importedItem({
        role: "assistant",
        id: "cut",
        text: "",
        ordinal: 900,
      }) as Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>;
      const { summaryText, history } = yield* service.prepareProviderHandoff({
        ...input,
        items: [
          ...input.items,
          {
            ...base,
            type: "command_execution",
            input: "cat notes",
            output: `password: ${value} ${"z".repeat(1_980)} done`,
            exitCode: 0,
          },
        ],
      });
      for (const key of keys) assert.notInclude(summaryText, key);
      assert.notInclude(summaryText, value.slice(0, 8));
      assert.notInclude(summaryText, value.slice(-8));
      assert.notInclude(summaryText, "sk-");
      assert.include(summaryText, plain);
      const [first] = history?.messages ?? [];
      assert.match(
        first!.text,
        /^before \[secret removed; ask for it again if you need it\] after$/u,
      );
      // The chat itself is not touched.
      assert.include(JSON.stringify(input.items), value);
    }),
  );

  it.effect("takes secrets out of what a person attached, also where an excerpt is cut", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const { secretsDir } = yield* ServerConfig.ServerConfig;
      const value = ["a1B2c3D4", "e5F6g7H8"].join("");
      const base = { version: 1, label: "attached" } as const;
      const element = {
        pageUrl: `https://sam:${value}@example.com/`,
        pageTitle: null,
        tagName: "input",
        selector: null,
        htmlPreview: `<form><input name="password" value="kept"><pre>password: ${value}</pre></form>`,
        componentName: null,
        source: null,
        styles: `background: url(https://sam:${value}@example.com/a.png)`,
      };
      const terminal = (contextId: string, text: string) =>
        ({
          ...base,
          kind: "terminal",
          contextId: ComposerContextId.make(contextId),
          terminalId: "terminal",
          terminalLabel: "zsh",
          lineStart: 1,
          lineEnd: 2,
          text,
        }) as const;
      const records = [
        {
          ...base,
          kind: "review-comment",
          contextId: ComposerContextId.make("comment"),
          sectionId: "section",
          sectionTitle: "Working tree",
          filePath: "src/login.ts",
          startIndex: 1,
          endIndex: 1,
          rangeLabel: "L1",
          text: `Use this one: password: ${value}`,
          diff: `+const token = "${value}";`,
        },
        { ...base, kind: "element", contextId: ComposerContextId.make("picked"), ...element },
        terminal("printed", `$ printenv\nAPI_TOKEN=${value}`),
        terminal("card", `$ cat ${secretsDir}/files/example\nexample-value-1234`),
      ] as const;
      const item = importedItem({
        role: "user",
        id: "attached-secrets",
        text: records.map((r) => `[x](t3-context://v1/${r.kind}/${r.contextId})`).join(" "),
        ordinal: 1,
      });
      if (item.type !== "user_message") return assert.fail("Expected a user message");
      const attached = { ...item, context: { version: 1, records } as const };
      const input = switchedThread({ threadId: "thread:attached-secrets", turns: [] });
      const { history } = yield* service.prepareProviderHandoff({ ...input, items: [attached] });
      const message = history?.messages[0];
      const handed = JSON.stringify(message);
      assert.notInclude(handed, value.slice(0, 8));
      assert.notInclude(handed, value.slice(-8));
      assert.notInclude(handed, "example-value-1234");
      assert.include(message?.attachedComments, "Use this one: password: [secret removed");
      assert.include(message?.attachedExcerpts, "$ printenv\n[secret removed");
      assert.include(message?.attachedExcerpts, '<input name="password" value="kept">');

      // Every place the cut can fall, from before the key to behind it.
      const lead = "x".repeat(200);
      const long = { ...attached, text: "[x](t3-context://v1/terminal/long)" };
      for (let cut = lead.length - 2; cut < lead.length + value.length + 14; cut += 1) {
        const context = {
          version: 1,
          records: [terminal("long", `${lead} password: ${value} ${"y".repeat(400)}`)],
        } as const;
        const { attachedExcerpts } = ContextHandoffService.attachedContext(
          { ...long, context },
          cut,
        )!;
        assert.include(attachedExcerpts, lead.slice(0, 100));
        assert.notInclude(attachedExcerpts, value.slice(0, 3), `cut at ${cut}`);
      }
      // The chat itself is not touched.
      assert.include(JSON.stringify(attached), value);
    }),
  );

  it.effect("a long excerpt costs no message its place or its length", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const input = switchedThread({
        threadId: "thread:long-excerpts",
        turns: Array.from({ length: 30 }, (_, index) => ({
          prompt: `[x](t3-context://v1/terminal/log) request ${index} ${"word ".repeat(300)}`,
          from: typed,
          answer: `answer ${index}`,
        })),
      });
      const attached = input.items.map((item) =>
        item.type === "user_message"
          ? {
              ...item,
              context: {
                version: 1,
                records: [
                  {
                    version: 1,
                    kind: "terminal",
                    contextId: ComposerContextId.make("log"),
                    label: "log",
                    terminalId: "terminal",
                    terminalLabel: "zsh",
                    lineStart: 1,
                    lineEnd: 900,
                    text: "log line\n".repeat(900),
                  },
                ],
              } as const,
            }
          : item,
      );
      const plain = yield* service.prepareProviderHandoff(input);
      const heavy = yield* service.prepareProviderHandoff({ ...input, items: attached });
      const requests = (handoff: typeof plain) =>
        handoff.history?.messages.flatMap(({ role, text }) => (role === "user" ? [text] : []));
      assert.lengthOf(requests(plain)!, 30);
      assert.deepEqual(requests(heavy), requests(plain));
      assert.isTrue(heavy.history?.messages.some((m) => m.attachedExcerpts !== undefined));
      assert.isAtMost(heavy.summaryText.length, 128_000);
    }),
  );

  it.effect("never hands over secret cards or what was read from their files", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const { secretsDir } = yield* ServerConfig.ServerConfig;
      const input = switchedThread({
        threadId: "thread:secret",
        turns: [{ prompt: "sign in", from: typed, answer: "Signed in." }],
      });
      const {
        messageId: _messageId,
        text: _text,
        ...base
      } = importedItem({
        role: "assistant",
        id: "secret",
        text: "",
        ordinal: 5,
      }) as Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>;
      const handoff = yield* service.prepareProviderHandoff({
        ...input,
        items: [
          ...input.items,
          {
            ...base,
            type: "secret_request",
            label: "Example login PIN",
            reason: "To sign in",
            delivery: "file",
            secretStatus: "saved",
          } as unknown as OrchestrationV2TurnItem,
          {
            ...base,
            id: TurnItemId.make("turn-item:cat"),
            type: "command_execution",
            input: `cat ${secretsDir}/files/example`,
            output: "example-value-1234",
            exitCode: 0,
          },
        ],
      });
      assert.include(handoff.summaryText, "sign in");
      assert.notInclude(handoff.summaryText, "Example login PIN");
      assert.notInclude(handoff.summaryText, "example-value-1234");
      assert.notInclude(handoff.summaryText, secretsDir);
    }),
  );
});
