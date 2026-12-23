import { Linking } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { buildAppLinkingPrefixes } from "./appLinking";
import {
  registerInAppLinkHandler,
  tryOpenExternalUrl,
  tryOpenInAppLink,
  tryOpenWebLink,
} from "./openExternalUrl";
import { createInAppLinkHandler } from "./shortLinksLinking";

vi.mock("react-native", () => ({
  Linking: { openURL: vi.fn() },
}));

const openURL = vi.mocked(Linking.openURL);

beforeEach(() => {
  vi.clearAllMocks();
  registerInAppLinkHandler(null);
});

afterEach(() => {
  registerInAppLinkHandler(null);
  vi.restoreAllMocks();
});

describe("tryOpenExternalUrl", () => {
  it("keeps provider sign-in URLs unchanged and out of failure logs", async () => {
    const url =
      "https://accounts.google.com/o/oauth2/v2/auth?state=private-state&code_challenge=private-challenge&redirect_uri=http%3A%2F%2F127.0.0.1%3A43123%2F";
    openURL.mockRejectedValue(new Error(`Cannot open ${url}`));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(tryOpenExternalUrl(url, "provider-auth")).resolves.toBe(false);

    expect(openURL).toHaveBeenCalledWith(url);
    const diagnostics = JSON.stringify(consoleError.mock.calls);
    expect(diagnostics).toContain("accounts.google.com");
    expect(diagnostics).not.toContain("private-state");
    expect(diagnostics).not.toContain("private-challenge");
    expect(diagnostics).not.toContain("43123");
  });

  it("never intercepts provider-auth or secret-request URLs", async () => {
    openURL.mockResolvedValue(undefined);
    const handler = vi.fn(() => true);
    registerInAppLinkHandler(handler);

    await expect(
      tryOpenExternalUrl("https://links.example.com/inbox/env-1/item-1", "provider-auth"),
    ).resolves.toBe(true);
    await expect(
      tryOpenExternalUrl("https://links.example.com/inbox/env-1/item-1", "secret-request"),
    ).resolves.toBe(true);

    expect(handler).not.toHaveBeenCalled();
    expect(openURL).toHaveBeenCalledTimes(2);
  });
});

describe("tryOpenWebLink", () => {
  it("opens web, mail and phone links only when no in-app handler accepts them", async () => {
    openURL.mockResolvedValue(undefined);
    for (const url of ["https://example.com/a", "HTTP://example.com", "mailto:a@example.com"]) {
      await expect(tryOpenWebLink(url, "pull-request")).resolves.toBe(true);
    }
    for (const url of ["otherapp://open", "intent://x#Intent;end", "/owner/repo", ""]) {
      await expect(tryOpenWebLink(url, "pull-request")).resolves.toBe(false);
    }
    expect(openURL).toHaveBeenCalledTimes(3);
  });

  it("routes internal Universal Links, short links, and configured app schemes in-app without Linking.openURL", async () => {
    openURL.mockResolvedValue(undefined);
    const dispatched: Array<unknown> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      if (String(input).includes("/l/abc12345?format=json")) {
        return new Response(JSON.stringify({ target: "/inbox/env-1/item-from-short" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error("not found");
    });

    const handler = createInAppLinkHandler({
      prefixes: buildAppLinkingPrefixes({
        expoPrefix: "exp://127.0.0.1:8081/--/",
        hostedAppUrl: "https://app.t3.codes",
        universalLinkHost: "links.example.com",
      }),
      universalLinkHost: "links.example.com",
      isReady: () => true,
      getStateFromPath: (path) => ({ routes: [{ name: "Target", params: { path } }] }),
      getActionFromState: (state) => ({ type: "IN_APP", payload: state.routes[0]?.params }),
      dispatch: (action) => dispatched.push(action),
      fetchImpl,
    });
    registerInAppLinkHandler(handler);

    // Configured Universal Links: inbox, thread message, thread preview, short link
    await expect(
      tryOpenWebLink("https://links.example.com/inbox/env-1/item-1", "markdown-link"),
    ).resolves.toBe(true);
    await expect(
      tryOpenWebLink("https://links.example.com/threads/env-1/th-1?message=m-1", "pull-request"),
    ).resolves.toBe(true);
    await expect(
      tryOpenWebLink("https://links.example.com/threads/env-1/th-1?preview=att-1", "pull-request"),
    ).resolves.toBe(true);
    await expect(
      tryOpenWebLink("https://links.example.com/l/abc12345", "markdown-link"),
    ).resolves.toBe(true);
    // Custom app scheme accepted by tryOpenWebLink before http(s) check
    await expect(tryOpenWebLink("t3code://inbox/env-1/item-1", "pull-request")).resolves.toBe(true);
    expect(openURL).not.toHaveBeenCalled();
    expect(dispatched).toEqual([
      { type: "IN_APP", payload: { path: "/inbox/env-1/item-1" } },
      { type: "IN_APP", payload: { path: "/threads/env-1/th-1?message=m-1" } },
      { type: "IN_APP", payload: { path: "/threads/env-1/th-1?preview=att-1" } },
      { type: "IN_APP", payload: { path: "/inbox/env-1/item-from-short" } },
      { type: "IN_APP", payload: { path: "/inbox/env-1/item-1" } },
    ]);

    // Unresolved short link falls back cleanly to Linking.openURL (single fetch attempt)
    await expect(
      tryOpenWebLink("https://links.example.com/l/badcode1", "markdown-link"),
    ).resolves.toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(openURL).toHaveBeenCalledWith("https://links.example.com/l/badcode1");

    // Unrelated host and non-route path fall back to Linking.openURL
    await expect(
      tryOpenWebLink("https://example.com/inbox/env-1/item-1", "pull-request"),
    ).resolves.toBe(true);
    await expect(tryOpenWebLink("https://links.example.com/about", "pull-request")).resolves.toBe(
      true,
    );
    expect(openURL).toHaveBeenCalledWith("https://example.com/inbox/env-1/item-1");
    expect(openURL).toHaveBeenCalledWith("https://links.example.com/about");
    expect(openURL).toHaveBeenCalledTimes(3);

    // Unconfigured custom scheme is rejected without calling Linking.openURL
    await expect(tryOpenWebLink("otherapp://inbox/env-1/item-1", "pull-request")).resolves.toBe(
      false,
    );
    expect(openURL).toHaveBeenCalledTimes(3);

    // Direct helper reports whether a link was handled
    await expect(tryOpenInAppLink("t3code://inbox/env-1/item-2")).resolves.toBe(true);
    await expect(tryOpenInAppLink("https://example.com/inbox/env-1/item-2")).resolves.toBe(false);
  });
});
