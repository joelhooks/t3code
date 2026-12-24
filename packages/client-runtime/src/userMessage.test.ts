import { describe, expect, it } from "vite-plus/test";
import { GuestMessageId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import {
  resolveUserMessageFileCards,
  resolveUserMessagePresentation,
  formatReplyPreviewText,
  messageDeliveryLines,
} from "./userMessage.ts";
import { mSource } from "gt-i18n";
import { v2MessageRow } from "./state/orchestrationV2TestFixtures.ts";

describe("resolveUserMessageFileCards", () => {
  const file = {
    type: "file" as const,
    id: "report",
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 1024,
  };
  const record = {
    ...file,
    version: 1 as const,
    kind: "file" as const,
    contextId: ComposerContextId.make("report"),
    label: file.name,
    attachmentId: file.id,
  };
  const context = { version: 1 as const, records: [record] };
  const reference = "[report.pdf](t3-context://v1/file/report)";

  it("shows file cards for bare attachments and bound file references", () => {
    for (const text of ["", " \n", reference]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toEqual([file]);
    }
    expect(
      resolveUserMessageFileCards({
        text: `${reference}\n${reference}`,
        attachments: [file],
        context,
      }),
    ).toEqual([file]);
  });

  it("keeps words and unavailable or non-file references in the bubble", () => {
    for (const text of [
      `read ${reference}`,
      "[missing.pdf](t3-context://v1/file/missing)",
      "[report.pdf](t3-context://v1/mention/report)",
    ]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toBeNull();
    }
    expect(resolveUserMessageFileCards({ text: reference, attachments: [file] })).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [file],
        context: {
          version: 1,
          records: [
            {
              version: 1,
              kind: "file",
              contextId: record.contextId,
              label: file.name,
              payload: {},
            },
          ],
        },
      }),
    ).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [{ ...file, id: "other" }],
        context,
      }),
    ).toBeNull();
  });
});

describe("resolveUserMessagePresentation", () => {
  it("distinguishes agent deliveries from legacy server messages and addresses copies locally", () => {
    const message = {
      role: "user",
      createdBy: "agent",
      creationSource: "server",
      text: "Build finished",
    } as const;
    const thread = {
      threadId: ThreadId.make("review"),
      environmentId: EnvironmentId.make("local"),
    };
    const replyToMessageId = MessageId.make("build");
    expect(resolveUserMessagePresentation(message).attribution).toBe("t3code");
    expect(resolveUserMessagePresentation({ ...message, creationSource: "mcp" }).attribution).toBe(
      "agent",
    );
    for (const [wake, badge] of [
      ["now", null],
      ["next", "quiet"],
      ["never", "fyi"],
    ] as const) {
      const delivery = { wake, sender: { label: "Build" }, replyToMessageId, recipients: [thread] };
      expect(resolveUserMessagePresentation({ ...message, delivery }, thread)).toMatchObject({
        attribution: "agent",
        delivery: {
          ...delivery,
          senderLabel: "Build",
          isCopy: false,
          isQuiet: wake !== "now",
          badge,
        },
      });
    }
    const copy = { ...message, delivery: { wake: "never", cc: [thread] } } as const;
    expect(resolveUserMessagePresentation(copy, thread).delivery).toMatchObject({
      isCopy: true,
      badge: "cc",
    });
    expect(
      resolveUserMessagePresentation(copy, {
        ...thread,
        environmentId: EnvironmentId.make("other"),
      }).delivery?.badge,
    ).toBe("fyi");
    expect(
      resolveUserMessagePresentation(
        { ...message, delivery: { wake: "never", cc: [{ threadId: thread.threadId }] } },
        thread,
      ).delivery?.badge,
    ).toBe("cc");
    expect(resolveUserMessagePresentation(copy).delivery?.badge).toBe("cc");
    const addressed = resolveUserMessagePresentation(
      {
        ...message,
        delivery: {
          wake: "now",
          recipients: [thread],
          cc: [{ threadId: ThreadId.make("qa"), label: "QA" }],
          replyToMessageId,
        },
      },
      thread,
    ).delivery!;
    const lines = (loaded: boolean) =>
      messageDeliveryLines(
        addressed,
        mSource,
        thread.environmentId,
        () => ({ title: "Review" }),
        loaded ? [v2MessageRow("build", 1)] : [],
      );
    expect(lines(false)).toEqual(["To: Review", "CC: QA", "Reply to message"]);
    expect(lines(true)).toEqual(["To: Review", "CC: QA", "Reply to “build”"]);
  });

  it("shows a guest's own words and name, not the attributed text the agent reads", () => {
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: "Message from guest Sam, sent by the owner:\n\nWhy?",
        context: {
          guest: {
            guestMessageId: GuestMessageId.make("guest-message:one"),
            name: "Sam",
            text: "Why?",
          },
        },
      }),
    ).toEqual({ text: "Why?", attribution: "guest", scheduledTaskId: undefined, guestName: "Sam" });
  });

  it("exposes delivery reply context on user-authored messages while keeping attribution null", () => {
    const thread = {
      threadId: ThreadId.make("chat"),
      environmentId: EnvironmentId.make("local"),
    };
    const replyToMessageId = MessageId.make("msg-1");
    const presented = resolveUserMessagePresentation(
      {
        role: "user",
        createdBy: "user",
        creationSource: "mobile",
        text: "Sounds good!",
        delivery: { wake: "now", replyToMessageId },
      },
      thread,
    );

    expect(presented.attribution).toBeNull();
    expect(presented.text).toBe("Sounds good!");
    expect(presented.delivery).toMatchObject({
      wake: "now",
      replyToMessageId,
      isQuiet: false,
      isCopy: false,
      badge: null,
    });
    expect(
      messageDeliveryLines(presented.delivery!, mSource, thread.environmentId, () => null, [
        v2MessageRow("msg-1", 1),
      ]),
    ).toEqual(["Reply to “msg-1”"]);
    expect(
      messageDeliveryLines(presented.delivery!, mSource, thread.environmentId, () => null, []),
    ).toEqual(["Reply to message"]);
    expect(formatReplyPreviewText("  Check   [spec.md](t3-context://v1/file/spec)\n\tsoon  ")).toBe(
      "Check spec.md soon",
    );
  });
});
