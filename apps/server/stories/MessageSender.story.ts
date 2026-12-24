import { assert, describe, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";

import {
  type ClientSender,
  type MessageSender,
  senderOf,
  stampCommand,
} from "../src/orchestration-v2/messageSender.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import type { CommandBuilder } from "../testkit/story/ThreadCommands.ts";

const device = (name: string): ClientSender => ({
  sessionId: AuthSessionId.make(`session-${name}`),
  method: "dpop-access-token",
  subject: "one-time-token",
  deviceType: "mobile",
  proofKeyThumbprint: `thumbprint-${name}`,
});
const phone = device("phone");
const tablet = device("tablet");

/** The command as intake hands it on when it came in on `client`'s session. */
const from = (client: ClientSender, command: CommandBuilder): CommandBuilder => {
  const stamped = Effect.map((built: OrchestrationV2ServerCommand) =>
    built.type === "message.dispatch" ||
    built.type === "queued-run.edit" ||
    built.type === "runtime-request.respond"
      ? stampCommand(built, client)
      : built,
  );
  assert.isUndefined(command.peerId);
  return command.peerId === undefined
    ? { ...command, build: (ctx, threadId) => stamped(command.build(ctx, threadId)) }
    : command;
};

const sentByPhone: MessageSender = { version: 1, sentBy: phone };

const senders = (
  threadId: ReturnType<typeof Thread.ref>,
  expected: Record<string, MessageSender | undefined>,
) =>
  Story.projection(threadId, (p) => {
    for (const [text, sender] of Object.entries(expected)) {
      const found = p.messages.filter(
        (message) => message.role === "user" && message.text === text,
      );
      assert.lengthOf(found, 1, text);
      assert.deepEqual(senderOf(found[0]!), sender, text);
    }
  });

/** Who edited it, in order; an editor without a client session is null. */
const editors = (
  threadId: ReturnType<typeof Thread.ref>,
  text: string,
  expected: ReadonlyArray<string | null>,
) =>
  Story.projection(threadId, (p) => {
    const sender = senderOf(p.messages.find((message) => message.text === text)!);
    assert.deepEqual(
      sender?.edits?.map((edit) => edit.by?.sessionId ?? null),
      expected,
    );
    assert.deepEqual(sender?.sentBy, phone);
  });

describe("Spec: Message sender record", () => {
  const story = Story.make({ name: "message-sender" });

  it.effect("follows a message through the queue, a restart and its turn", () => {
    const t1 = Thread.ref("sender-queue");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(from(phone, Thread.send(t1, "first"))),
      Story.turnStarts(t1, "first"),
      Story.when(
        from(phone, Thread.queue(t1, "from the phone")),
        Thread.queue(t1, "from an agent", { createdBy: "agent", creationSource: "mcp" }),
      ),
      senders(t1, {
        first: sentByPhone,
        "from the phone": sentByPhone,
        "from an agent": undefined,
      }),
      Story.reconcile("startup", { abortInFlightCalls: true }),
      senders(t1, { first: sentByPhone, "from the phone": sentByPhone }),
      Story.when(Thread.resumeQueue(t1)),
      Story.turnStarts(t1, /^Continue where you left off/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /from the phone/),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, /from an agent/),
      Story.emit(Provider.turnCompleted(t1)),
      senders(t1, { "from the phone": sentByPhone, "from an agent": undefined }),
    );
  });

  it.effect("keeps the sender and lists each editor of a queued message", () => {
    const t1 = Thread.ref("sender-edit");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(from(phone, Thread.queue(t1, "draft"))),
      Story.when(from(tablet, Thread.editQueued(t1, 0, { text: "second draft" }))),
      Story.when(from(tablet, Thread.editQueued(t1, 0, { text: "third draft" }))),
      editors(t1, "third draft", [tablet.sessionId]),
      // An edit that came in on no client session must not pass for the tablet's.
      Story.when(Thread.editQueued(t1, 0, { text: "agent draft" })),
      Story.when(from(phone, Thread.editQueued(t1, 0, { text: "final" }))),
      editors(t1, "final", [tablet.sessionId, null, phone.sessionId]),
      Story.when(Thread.promoteQueued(t1, 0)),
      Story.call(Provider.steerTurn, { threadId: t1, text: "final" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.turnCompleted(t1)),
      editors(t1, "final", [tablet.sessionId, null, phone.sessionId]),
    );
  });

  it.effect("an edit alone does not make an unstamped message anyone's", () => {
    const t1 = Thread.ref("sender-edit-unstamped");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "from before the record")),
      Story.when(from(phone, Thread.editQueued(t1, 0, { text: "edited since" }))),
      Story.projection(t1, (p) => {
        const sender = senderOf(p.messages.find(({ text }) => text === "edited since")!);
        assert.isUndefined(sender?.sentBy);
        assert.deepEqual(
          sender?.edits?.map(({ by }) => by),
          [phone],
        );
      }),
    );
  });

  it.effect("a later typed edit does not hide one whose text nobody vouched for", () => {
    const t1 = Thread.ref("sender-edit-source");
    const edit = (text: string, typedByPerson?: boolean): CommandBuilder => {
      const command = from(phone, Thread.editQueued(t1, 0, { text }));
      assert.isUndefined(command.peerId);
      if (command.peerId !== undefined || typedByPerson === undefined) return command;
      return {
        ...command,
        build: (ctx, threadId) =>
          command
            .build(ctx, threadId)
            .pipe(
              Effect.map((built) =>
                built.type === "queued-run.edit" ? { ...built, typedByPerson } : built,
              ),
            ),
      };
    };
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(from(phone, Thread.queue(t1, "draft"))),
      Story.when(edit("typed", true)),
      Story.when(edit("typed again", true)),
      Story.when(edit("from a card or an older app")),
      Story.when(edit("the same again", false)),
      Story.when(edit("typed over it", true)),
      Story.projection(t1, (p) => {
        const message = p.messages.find(({ text }) => text === "typed over it")!;
        assert.deepEqual(
          senderOf(message)?.edits?.map(({ typedByPerson }) => typedByPerson ?? null),
          [true, null, true],
        );
      }),
    );
  });

  it.effect(
    "a marked message is no longer fully vouched for once an unmarked edit changes it",
    () => {
      const t1 = Thread.ref("sender-marked-then-edited");
      const command = from(phone, Thread.queue(t1, "typed on the phone"));
      assert.isUndefined(command.peerId);
      if (command.peerId !== undefined) return Effect.void;
      const marked: CommandBuilder = {
        ...command,
        build: (ctx, threadId) =>
          command
            .build(ctx, threadId)
            .pipe(
              Effect.map((built) =>
                built.type === "message.dispatch"
                  ? stampCommand({ ...built, typedByPerson: true }, phone)
                  : built,
              ),
            ),
      };
      const vouched = (text: string, expected: boolean) =>
        Story.projection(t1, (p) => {
          const sender = senderOf(p.messages.find((message) => message.text === text)!);
          const marks = [
            sender?.typedByPerson,
            ...(sender?.edits ?? []).map((e) => e.typedByPerson),
          ];
          assert.deepEqual(sender?.sentBy, phone);
          assert.equal(
            marks.every((mark) => mark === true),
            expected,
          );
        });
      return story(
        Story.runningTurn(t1, "first"),
        Story.when(marked),
        vouched("typed on the phone", true),
        Story.when(from(tablet, Thread.editQueued(t1, 0, { text: "changed elsewhere" }))),
        vouched("changed elsewhere", false),
      );
    },
  );

  it.effect("survives a steer the provider declined or never read", () => {
    const t1 = Thread.ref("sender-steer");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(from(phone, Thread.steer(t1, "declined"))),
      Story.call(Provider.steerTurn, { threadId: t1, text: "declined" }),
      Story.fail(Provider.steerTurn, Provider.steerDeclined()),
      senders(t1, { declined: sentByPhone }),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "declined"),
      Story.when(from(phone, Thread.steer(t1, "unread"))),
      Story.call(Provider.steerTurn, { threadId: t1, text: "unread" }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "unread"),
      senders(t1, { declined: sentByPhone, unread: sentByPhone }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("a fork holds no copy, and a rewound message keeps its own sender", () => {
    const t1 = Thread.ref("sender-fork-source");
    const fork = Thread.ref("sender-fork");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(from(phone, Thread.send(t1, "original"))),
      Story.turnStarts(t1, "original"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.fork(t1, fork)),
      Story.projection(fork, (p) => {
        assert.lengthOf(p.messages, 0);
        // The fork shows the source's row; nothing in it names the device.
        const shown = p.visibleTurnItems.find((row) => row.item.type === "user_message");
        assert.equal(shown?.sourceThreadId, t1);
        assert.isUndefined(senderOf(shown!.item));
      }),
      Story.when(from(tablet, Thread.send(t1, "edited and sent again"))),
      Story.turnStarts(t1, "edited and sent again"),
      Story.emit(Provider.turnCompleted(t1)),
      senders(t1, {
        original: sentByPhone,
        "edited and sent again": { version: 1, sentBy: tablet },
      }),
    );
  });
});
