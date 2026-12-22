import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { readThreadDeepLinkSearch, timelineRowMatchesDeepLink } from "./threadDeepLink";

describe("readThreadDeepLinkSearch", () => {
  it("parses message, preview, and inbox view query params", () => {
    expect(readThreadDeepLinkSearch("")).toEqual({
      messageId: null,
      previewAttachmentId: null,
      openInbox: false,
      inboxItemId: null,
    });
    expect(readThreadDeepLinkSearch("?message=msg-42")).toEqual({
      messageId: MessageId.make("msg-42"),
      previewAttachmentId: null,
      openInbox: false,
      inboxItemId: null,
    });
    expect(readThreadDeepLinkSearch("?preview=att-render-1")).toEqual({
      messageId: null,
      previewAttachmentId: "att-render-1",
      openInbox: false,
      inboxItemId: null,
    });
    expect(readThreadDeepLinkSearch("?view=inbox&item=dec-7")).toEqual({
      messageId: null,
      previewAttachmentId: null,
      openInbox: true,
      inboxItemId: "dec-7",
    });
  });

  it("matches message and html-render rows for deep-link requests", () => {
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-1");
    const messageRequest = {
      kind: "message" as const,
      key: "loc-1",
      environmentId,
      threadId,
      messageId: MessageId.make("msg-1"),
    };
    const previewRequest = {
      kind: "preview" as const,
      key: "loc-2",
      environmentId,
      threadId,
      attachmentId: "att-1",
    };

    expect(
      timelineRowMatchesDeepLink(
        {
          kind: "message",
          id: "row-1",
          message: { id: MessageId.make("msg-1") },
        } as never,
        messageRequest,
      ),
    ).toBe(true);
    expect(
      timelineRowMatchesDeepLink(
        {
          kind: "html-render",
          id: "row-2",
          htmlRender: { attachmentId: "att-1", title: "Chart", height: 320 },
        } as never,
        previewRequest,
      ),
    ).toBe(true);
    expect(
      timelineRowMatchesDeepLink(
        {
          kind: "html-render",
          id: "row-3",
          htmlRender: { attachmentId: "att-other", title: "Other", height: 320 },
        } as never,
        previewRequest,
      ),
    ).toBe(false);
  });
});
