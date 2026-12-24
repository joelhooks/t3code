import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  buildInboxDeepLink,
  buildThreadMessageDeepLink,
  buildThreadPreviewDeepLink,
  formatDeepLinkTarget,
  normalizeUniversalLinkHost,
  parseDeepLinkTarget,
} from "./deepLinks.ts";

describe("normalizeUniversalLinkHost", () => {
  it("normalizes valid DNS hostnames and rejects schemes, paths, and ports", () => {
    expect(normalizeUniversalLinkHost("APP.Example.COM")).toBe("app.example.com");
    expect(normalizeUniversalLinkHost("  links.example.org  ")).toBe("links.example.org");
    expect(normalizeUniversalLinkHost("")).toBeNull();
    expect(normalizeUniversalLinkHost(undefined)).toBeNull();
    expect(normalizeUniversalLinkHost("localhost")).toBeNull();
    expect(normalizeUniversalLinkHost("https://app.example.com")).toBeNull();
    expect(normalizeUniversalLinkHost("app.example.com/inbox")).toBeNull();
    expect(normalizeUniversalLinkHost("app.example.com:8443")).toBeNull();
  });
});

describe("deep link builders and parser", () => {
  it("builds and round-trips inbox deep links across relative, custom-scheme, and universal-link bases", () => {
    const env = EnvironmentId.make("env/1");
    const itemId = "dec:42/urgent";

    expect(buildInboxDeepLink({ environmentId: env })).toBe("/inbox/env%2F1");
    expect(buildInboxDeepLink({ environmentId: env, itemId })).toBe(
      "/inbox/env%2F1/dec%3A42%2Furgent",
    );
    expect(buildInboxDeepLink({ environmentId: env, itemId }, { base: "t3code" })).toBe(
      "t3code://inbox/env%2F1/dec%3A42%2Furgent",
    );
    expect(buildInboxDeepLink({ environmentId: env, itemId }, { base: "customapp://" })).toBe(
      "customapp://inbox/env%2F1/dec%3A42%2Furgent",
    );
    expect(buildInboxDeepLink({ environmentId: env, itemId }, { base: "app.example.com" })).toBe(
      "https://app.example.com/inbox/env%2F1/dec%3A42%2Furgent",
    );
    expect(
      buildInboxDeepLink({ environmentId: env, itemId }, { base: "https://app.example.com/" }),
    ).toBe("https://app.example.com/inbox/env%2F1/dec%3A42%2Furgent");

    for (const url of [
      "/inbox/env%2F1/dec%3A42%2Furgent",
      "t3code://inbox/env%2F1/dec%3A42%2Furgent",
      "customapp://inbox/env%2F1/dec%3A42%2Furgent",
      "https://app.example.com/inbox/env%2F1/dec%3A42%2Furgent",
      "exp://127.0.0.1:8081/--/inbox/env%2F1/dec%3A42%2Furgent",
    ]) {
      expect(parseDeepLinkTarget(url)).toEqual({
        kind: "inbox",
        environmentId: env,
        itemId,
      });
    }

    expect(parseDeepLinkTarget("/inbox/env%2F1")).toEqual({
      kind: "inbox",
      environmentId: env,
    });
  });

  it("builds and round-trips thread message deep links", () => {
    const env = EnvironmentId.make("env-1");
    const thread = ThreadId.make("thread-9");
    const message = MessageId.make("msg-77");

    const relative = buildThreadMessageDeepLink({
      environmentId: env,
      threadId: thread,
      messageId: message,
    });
    expect(relative).toBe("/threads/env-1/thread-9?message=msg-77");
    expect(
      buildThreadMessageDeepLink(
        { environmentId: env, threadId: thread, messageId: message },
        { base: "https://app.example.com" },
      ),
    ).toBe("https://app.example.com/threads/env-1/thread-9?message=msg-77");

    for (const url of [
      relative,
      `t3code://${relative.slice(1)}`,
      `https://app.example.com${relative}`,
    ]) {
      expect(parseDeepLinkTarget(url)).toEqual({
        kind: "thread-message",
        environmentId: env,
        threadId: thread,
        messageId: message,
      });
    }
  });

  it("builds and round-trips thread preview deep links", () => {
    const env = EnvironmentId.make("env-1");
    const thread = ThreadId.make("thread-9");
    const attachmentId = "att-render-123";

    const relative = buildThreadPreviewDeepLink({
      environmentId: env,
      threadId: thread,
      attachmentId,
    });
    expect(relative).toBe("/threads/env-1/thread-9?preview=att-render-123");

    for (const url of [
      relative,
      `t3code-preview://${relative.slice(1)}`,
      `https://app.example.com${relative}`,
    ]) {
      expect(parseDeepLinkTarget(url)).toEqual({
        kind: "thread-preview",
        environmentId: env,
        threadId: thread,
        attachmentId,
      });
    }
  });

  it("preserves legacy /threads/:env/:thread and ?view=inbox links", () => {
    const parsed = parseDeepLinkTarget("/threads/env-1/home-1?view=inbox", { strictQuery: true });
    expect(parsed).toEqual({
      kind: "thread",
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("home-1"),
      view: "inbox",
    });
    expect(formatDeepLinkTarget(parsed!)).toBe("/threads/env-1/home-1?view=inbox");
  });

  it("enforces allowedUniversalHosts and strictQuery when requested", () => {
    expect(
      parseDeepLinkTarget("https://app.example.com/inbox/env-1/item-1", {
        allowedUniversalHosts: ["app.example.com"],
      }),
    ).toEqual({
      kind: "inbox",
      environmentId: EnvironmentId.make("env-1"),
      itemId: "item-1",
    });

    expect(
      parseDeepLinkTarget("https://untrusted.example.net/inbox/env-1/item-1", {
        allowedUniversalHosts: ["app.example.com"],
      }),
    ).toBeNull();

    expect(parseDeepLinkTarget("/threads/env-1/thread-1?x=1", { strictQuery: true })).toBeNull();
    expect(
      parseDeepLinkTarget("/threads/env-1/thread-1?view=other", { strictQuery: true }),
    ).toBeNull();
    expect(parseDeepLinkTarget("/inbox/env-1/item-1?extra=1", { strictQuery: true })).toBeNull();
    expect(parseDeepLinkTarget("//example.com/inbox/env-1")).toBeNull();
    expect(parseDeepLinkTarget("/settings")).toBeNull();
    expect(parseDeepLinkTarget("/inbox/env-1/item-1/extra")).toBeNull();
  });
});
