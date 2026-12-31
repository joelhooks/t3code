import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import {
  consumeThreadJump,
  threadJumpFromLocation,
  threadLinkLocation,
  readThreadDeepLinkSearch,
  resolveInAppWebDeepLink,
  timelineRowMatchesDeepLink,
  webDeepLinkNavigateOptions,
} from "./threadDeepLink";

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

describe("resolveInAppWebDeepLink", () => {
  const origins = ["https://app.example.com", "http://127.0.0.1:3773"];

  it("resolves same-origin and relative inbox/thread deep links to router targets", () => {
    const inboxItem = resolveInAppWebDeepLink(
      "https://app.example.com/inbox/env-1/item-7",
      origins,
    );
    expect(inboxItem).not.toBeNull();
    expect(webDeepLinkNavigateOptions(inboxItem!)).toEqual({
      to: "/inbox/$environmentId/$itemId",
      params: { environmentId: EnvironmentId.make("env-1"), itemId: "item-7" },
    });

    const inboxEnv = resolveInAppWebDeepLink("/inbox/env-1", origins);
    expect(inboxEnv).not.toBeNull();
    expect(webDeepLinkNavigateOptions(inboxEnv!)).toEqual({
      to: "/inbox/$environmentId",
      params: { environmentId: EnvironmentId.make("env-1") },
    });

    const threadMessage = resolveInAppWebDeepLink(
      "http://127.0.0.1:3773/threads/env-1/th-2?message=msg-9",
      origins,
    );
    expect(threadMessage).not.toBeNull();
    expect(webDeepLinkNavigateOptions(threadMessage!)).toMatchObject({
      to: "/$environmentId/$threadId",
      params: { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("th-2") },
      search: { message: MessageId.make("msg-9") },
    });

    const threadPreview = resolveInAppWebDeepLink(
      "https://app.example.com/threads/env-1/th-2?preview=att-3",
      origins,
    );
    expect(threadPreview).not.toBeNull();
    expect(webDeepLinkNavigateOptions(threadPreview!)).toMatchObject({
      to: "/$environmentId/$threadId",
      params: { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("th-2") },
      search: { preview: "att-3" },
    });
  });

  it("rejects unrelated origins, protocol-relative URLs, and non-route paths", () => {
    expect(resolveInAppWebDeepLink("https://other.example.com/inbox/env-1/item-7", origins)).toBe(
      null,
    );
    expect(resolveInAppWebDeepLink("https://app.example.com/about", origins)).toBeNull();
    expect(resolveInAppWebDeepLink("//app.example.com/inbox/env-1/item-7", origins)).toBeNull();
    expect(
      resolveInAppWebDeepLink("https://app.example.com/threads/env-1/th-2?foo=bar", origins),
    ).toBeNull();
  });
});

function threadRouter(path: string) {
  const root = createRootRoute();
  const thread = createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" });
  return createRouter({
    routeTree: root.addChildren([thread]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
}

it.each(["message", "preview"])(
  "only settles the latest ?%s activation, even before the first settles",
  async (kind) => {
    const ref = { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("th-2") };
    const router = threadRouter("/env-1/th-2");
    const link = webDeepLinkNavigateOptions(
      resolveInAppWebDeepLink(`/threads/env-1/th-2?${kind}=target`, [])!,
    );
    const current = () => threadJumpFromLocation(threadLinkLocation(router.state.location), ref);
    await router.navigate(link);
    const first = current()!;
    expect(first.kind).toBe(kind);
    expect(current()).toEqual(first);
    await router.navigate(link);
    const second = current()!;
    expect(second.key).not.toBe(first.key);
    await consumeThreadJump(router, first);
    expect(current()).toEqual(second);
    await consumeThreadJump(router, second);
    expect(current()).toBeNull();
    const reloaded = threadRouter(router.history.location.href);
    await reloaded.load();
    expect(threadLinkLocation(reloaded.state.location)).toBeNull();
    await router.navigate(link);
    expect(current()?.kind).toBe(kind);
    expect(current()?.key).not.toBe(second.key);
  },
);

it("consumes only jump parameters on a direct link and keeps the fragment", async () => {
  const router = threadRouter("/env-1/th-2?preview=chart&other=keep#note");
  await router.load();
  const location = threadLinkLocation(router.state.location);
  const ref = { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("th-2") };
  expect(
    threadJumpFromLocation(location, { ...ref, threadId: ThreadId.make("previous") }),
  ).toBeNull();
  await consumeThreadJump(router, threadJumpFromLocation(location, ref)!);
  expect(router.history.location.href).toBe("/env-1/th-2?other=keep#note");
});
