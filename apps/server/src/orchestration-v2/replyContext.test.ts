import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { EnvironmentId, MessageId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "./ProjectionStore.ts";
import { formatReplyContextBlock, withReplyContext } from "./replyContext.ts";

const THREAD_ID = ThreadId.make("thread:reply-context");
const NOW = DateTime.makeUnsafe("2026-12-01T12:00:00.000Z");

function makeMessage(
  id: string,
  role: "user" | "assistant",
  text: string,
  extra?: Partial<OrchestrationV2ConversationMessage>,
): OrchestrationV2ConversationMessage {
  return {
    id: MessageId.make(id),
    threadId: THREAD_ID,
    runId: null,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdBy: role === "assistant" ? "agent" : "user",
    creationSource: role === "assistant" ? "provider" : "web",
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  };
}

function makeStoreLayer(input: {
  readonly visibleIds: ReadonlySet<MessageId>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
}) {
  const byId = new Map(input.messages.map((message) => [message.id, message]));
  const store = {
    hasVisibleMessage: (_threadId: ThreadId, messageId: MessageId) =>
      Effect.succeed(input.visibleIds.has(messageId)),
    getMessagesById: (_threadId: ThreadId, ids: ReadonlyArray<MessageId>) =>
      Effect.succeed(
        new Map(
          ids.flatMap((id) => {
            const found = byId.get(id);
            return found ? [[id, found] as const] : [];
          }),
        ),
      ),
    getThread: () => Effect.succeed(null),
  } as unknown as ProjectionStore.ProjectionStoreV2Shape;
  return Layer.succeed(ProjectionStore.ProjectionStoreV2, store);
}

describe("replyContext", () => {
  it.effect(
    "prepends a bounded quoted-reply block for an earlier assistant message without mutating stored text",
    () =>
      Effect.gen(function* () {
        const assistant = makeMessage(
          "msg-assistant",
          "assistant",
          "  Use Effect.fn for service methods\n\tand keep handlers thin.  ",
        );
        const reply = makeMessage("msg-reply", "user", "Let's do that for turn start too.", {
          delivery: { wake: "now", replyToMessageId: assistant.id },
        });

        const prompt = yield* withReplyContext({
          threadId: THREAD_ID,
          message: reply,
          text: reply.text,
        }).pipe(
          Effect.provide(
            makeStoreLayer({ visibleIds: new Set([assistant.id]), messages: [assistant, reply] }),
          ),
        );

        expect(prompt).toBe(
          '[Replying to earlier assistant message: "Use Effect.fn for service methods and keep handlers thin."]\n\nLet\'s do that for turn start too.',
        );
        expect(reply.text).toBe("Let's do that for turn start too.");
      }),
  );

  it.effect(
    "prepends quoted-reply context for an earlier user message with context references cleaned",
    () =>
      Effect.gen(function* () {
        const user = makeMessage(
          "msg-user",
          "user",
          "Check [report.pdf](t3-context://v1/file/report) before shipping",
        );
        const reply = makeMessage("msg-reply", "user", "Actually skip section 2.", {
          delivery: { wake: "now", replyToMessageId: user.id },
        });

        const prompt = yield* withReplyContext({
          threadId: THREAD_ID,
          message: reply,
          text: reply.text,
        }).pipe(
          Effect.provide(
            makeStoreLayer({ visibleIds: new Set([user.id]), messages: [user, reply] }),
          ),
        );

        expect(prompt).toBe(
          '[Replying to earlier user message: "Check report.pdf before shipping"]\n\nActually skip section 2.',
        );
      }),
  );

  it("bounds long excerpts to 400 characters and neutralizes quoted slash commands", () => {
    const longTarget = makeMessage("msg-long", "assistant", "a".repeat(450));
    const block = formatReplyContextBlock(longTarget);
    expect(block).not.toBeNull();
    expect(block!).toMatch(/^\[Replying to earlier assistant message: "a{399}…"\]$/);

    const slashTarget = makeMessage("msg-slash", "assistant", "Try running /compact next");
    const slashBlock = formatReplyContextBlock(slashTarget);
    expect(slashBlock).toContain("/\u2060compact");
  });

  it.effect(
    "gracefully ignores missing, invisible, self-referential, slash-command, and response-context replies",
    () =>
      Effect.gen(function* () {
        const target = makeMessage("msg-target", "assistant", "Earlier answer");
        const missingReply = makeMessage("msg-missing", "user", "Follow-up", {
          delivery: { wake: "now", replyToMessageId: MessageId.make("msg-gone") },
        });
        const selfReply = makeMessage("msg-self", "user", "Self", {
          delivery: { wake: "now", replyToMessageId: MessageId.make("msg-self") },
        });
        const slashReply = makeMessage("msg-slash-reply", "user", "/compact", {
          delivery: { wake: "now", replyToMessageId: target.id },
        });
        const responseContextReply = makeMessage("msg-response-ctx", "user", "Follow-up", {
          delivery: { wake: "now", replyToMessageId: target.id },
          context: {
            version: 1,
            records: [
              {
                version: 1,
                kind: "response",
                contextId: ComposerContextId.make("resp-1"),
                label: "Earlier answer",
                itemId: TurnItemId.make("item-1"),
                citation: {
                  version: 1,
                  environmentId: EnvironmentId.make("env-1"),
                  threadId: THREAD_ID,
                  messageId: target.id,
                  text: "Earlier answer",
                  start: 0,
                  end: 14,
                  prefix: "",
                  suffix: "",
                },
              },
            ],
          },
        });
        const layer = makeStoreLayer({ visibleIds: new Set([target.id]), messages: [target] });

        for (const message of [missingReply, selfReply, slashReply, responseContextReply]) {
          const prompt = yield* withReplyContext({
            threadId: THREAD_ID,
            message,
            text: message.text,
          }).pipe(Effect.provide(layer));
          expect(prompt).toBe(message.text);
        }
      }),
  );
});
