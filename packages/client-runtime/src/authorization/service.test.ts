import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as Story from "../../testkit/story/Story.ts";

const { Auth } = Story;
const ticketPath = "/api/auth/websocket-ticket/rpc";

describe("cached Connect authorization", () => {
  const host = Story.Host.define("env-connect-cache", {
    label: "Older host",
    httpBaseUrl: "https://connect-cache.example.test",
    dpopEnabled: true,
  });
  const connected = (name: string) =>
    Story.make({ name, initialCloudAccount: { accountId: "account-1" }, hosts: [host] });
  const login = [
    Story.Relay.linkHost(host),
    Story.Client.registerRelay(host),
    Story.Client.awaitConnected(host, { minGeneration: 1 }),
    Auth.saveRelayToken(host, "original"),
    Auth.rememberCounts(host),
  ];
  const outage = Auth.setRelay(host, { connectFault: { kind: "unavailable", status: 504 } });
  const unavailable = Auth.authorize(host, {
    mode: "dpop",
    expectFailure: { tag: "ConnectionTransientError" },
  });

  it.effect.each([
    { answer: "answers 504", connectFault: { kind: "unavailable", status: 504 } },
    { answer: "times out", connectFault: { kind: "silent" } },
  ] as const)(
    "reuses the login after a ticket timeout when the relay $answer",
    ({ connectFault }) =>
      connected(`cached-ticket-timeout-${connectFault.kind}`)(
        ...login,
        Auth.setRelay(host, { connectFault }),
        Story.Host.configure(host, "stall the cached ticket", (server) => {
          server.setHttpHandler(ticketPath, () => Effect.never);
        }),
        Auth.startAttempt(host, { as: "slow", kind: "dpop" }),
        Story.settle(),
        Auth.expectCounts(host, { wsTicketFetchesDelta: 1, relayConnectsDelta: 0 }),
        // Both ticket requests get three seconds. The second starts two seconds after the first.
        Story.advance("5 seconds"),
        ...(connectFault.kind === "silent" ? [Story.advance("10 seconds")] : []),
        Auth.expectAttempt("slow", { failed: { tag: "ConnectionTransientError" } }),
        Auth.expectCounts(host, { wsTicketFetchesDelta: 2, relayConnectsDelta: 1 }),
        Auth.expectDpopCache(host, { relaySameAs: "original" }),
        Story.Host.configure(host, "resume tickets", (server) => {
          server.setHttpHandler(ticketPath, undefined);
        }),
        Auth.rememberCounts(host),
        Auth.startAttempt(host, { as: "retry", kind: "dpop" }),
        Story.settle(),
        Auth.expectCounts(host, { wsTicketFetchesDelta: 1 }),
        Auth.expectCounts(host, {
          relayConnectsDelta: 0,
          tokenExchangesDelta: 0,
        }),
        Auth.expectAttempt("retry", { sharedToken: { count: 1, saveAs: "retried" } }),
        Auth.expectDpopCache(host, { relaySameAs: "retried" }),
        Auth.expectDpopCache(host, { relaySameAs: "original" }),
      ),
  );

  it.effect("keeps the replacement if its first ticket fails in transit", () =>
    connected("connect-new-token-ticket-fault")(
      ...login,
      Auth.setHostFault(host, { wsTicket: { status: 503 } }),
      unavailable,
      Auth.authorize(host, { mode: "dpop-http", expectDifferentTokenFrom: "original" }),
      Auth.setHostFault(host, { wsTicket: null }),
      outage,
      Auth.authorize(host, { mode: "dpop" }),
      Auth.expectCounts(host, { relayConnectsDelta: 1, tokenExchangesDelta: 1 }),
    ),
  );

  it.effect("keeps an expired login for renewal only while an older host waits for the relay", () =>
    connected("connect-expired-old-host")(
      ...login,
      outage,
      Auth.setHostFault(host, {
        wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
      }),
      unavailable,
      Auth.expectDpopCache(host, { relaySameAs: "original" }),
      Story.Client.restart(),
      unavailable,
      Auth.expectCounts(host, { wsTicketFetchesDelta: 1, tokenExchangesDelta: 0 }),
      Auth.setRelay(host, { connectFault: null }),
      Auth.authorize(host, { mode: "dpop-http", expectDifferentTokenFrom: "original" }),
    ),
  );

  const revokedTicket = Auth.setHostFault(host, {
    wsTicket: { status: 401, credentialFailureReason: "session_revoked", once: true },
  });
  const supportsRenewal = Story.Host.configure(host, "support Connect renewal", (server) => {
    server.descriptor = {
      ...server.descriptor,
      capabilities: { ...server.descriptor.capabilities, connectSessionRenewal: true },
    };
  });

  it.effect(
    "reconnects an open app after relinking with a fresh relay login in the same attempt",
    () =>
      connected("connect-relinked")(
        ...login,
        Story.do("unlink the machine", (state) => state.relay.unlinkHost(host.environmentId)),
        Story.Relay.linkHost(host),
        revokedTicket,
        Story.Host.dropSockets(host),
        Story.Client.awaitPhase(host, "backoff"),
        Story.advance("2 seconds"),
        Story.Client.awaitConnected(host, { minGeneration: 2 }),
        Auth.authorize(host, { mode: "dpop-http", expectDifferentTokenFrom: "original" }),
        Auth.expectCounts(host, {
          wsTicketFetchesDelta: 2,
          relayConnectsDelta: 1,
          tokenExchangesDelta: 1,
        }),
      ),
  );

  it.effect(
    "waits for the relay after revocation and reconnects without renewing the revoked login",
    () =>
      connected("connect-revoked-ticket")(
        ...login,
        supportsRenewal,
        revokedTicket,
        outage,
        Story.Host.dropSockets(host),
        Story.Client.awaitPhase(host, "backoff"),
        Story.advance("2 seconds"),
        Story.Client.awaitPhase(
          host,
          "backoff",
          (state) => state.lastFailure?._tag === "ConnectionTransientError",
        ),
        Auth.expectDpopCache(host, { relayAbsent: true }),
        Auth.expectCounts(host, {
          wsTicketFetchesDelta: 1,
          tokenExchangesDelta: 0,
          relayConnectsDelta: 1,
        }),
        Auth.setRelay(host, { connectFault: null }),
        Story.advance("4 seconds"),
        Story.Client.awaitConnected(host, { minGeneration: 2 }),
        Auth.authorize(host, { mode: "dpop-http", expectDifferentTokenFrom: "original" }),
        Auth.expectCounts(host, {
          wsTicketFetchesDelta: 2,
          tokenExchangesDelta: 1,
          relayConnectsDelta: 2,
        }),
      ),
  );

  it.effect(
    "requires host approval when the relay replaces a revoked login on an untrusted device",
    () =>
      connected("connect-revoked-approval")(
        ...login,
        revokedTicket,
        Story.Connection.setOAuthTokenBehavior(host, {
          kind: "approval-pending",
          traceId: "trace-approval",
        }),
        Auth.authorize(host, {
          mode: "dpop",
          expectFailure: { tag: "ConnectionTransientError", reason: "approval-pending" },
        }),
        Auth.expectDpopCache(host, { relayAbsent: true }),
        Auth.expectCounts(host, {
          wsTicketFetchesDelta: 1,
          relayConnectsDelta: 1,
          tokenExchangesDelta: 1,
        }),
      ),
  );

  it.effect("bounds the relay retry when the host revokes the replacement too", () =>
    connected("connect-repeated-revocation")(
      ...login,
      Auth.setHostFault(host, {
        wsTicket: { status: 401, credentialFailureReason: "session_revoked" },
      }),
      Auth.authorize(host, {
        mode: "dpop",
        expectFailure: { tag: "ConnectionTransientError", failureCause: "session_revoked" },
      }),
      Auth.expectDpopCache(host, { relayAbsent: true }),
      Auth.expectCounts(host, {
        wsTicketFetchesDelta: 2,
        relayConnectsDelta: 1,
        tokenExchangesDelta: 1,
      }),
    ),
  );

  it.effect("never uses a revoked HTTP login for host renewal when the relay is down", () =>
    connected("connect-revoked-http")(
      ...login,
      supportsRenewal,
      outage,
      Story.HttpAuth.respond(host, "shell", {
        kind: "reject-once-then-ok",
        rejection: {
          _tag: "EnvironmentAuthInvalidError",
          code: "auth_invalid",
          reason: "invalid_credential",
          credentialFailureReason: "session_revoked",
          traceId: "trace-revoked",
        },
      }),
      Story.HttpAuth.fetch(host, "shell", { auth: "current-prepared" }),
      Story.HttpAuth.expectFailure({
        _tag: "RemoteEnvironmentAuthFetchError",
        cause: { _tag: "ConnectionTransientError" },
      }),
      Story.HttpAuth.expectLastCall({ requestCount: 1, relayConnects: 1, tokenExchanges: 0 }),
      Auth.expectDpopCache(host, { relayAbsent: true }),
    ),
  );

  it.effect.each([
    { status: 401, kind: "unauthorized" },
    { status: 403, kind: "tunnel_not_enabled" },
  ] as const)("forgets the login when a route refresh receives a relay $status", ({ kind }) =>
    connected(`connect-refused-${kind}`)(
      ...login,
      Auth.setHostFault(host, { wsTicket: { status: 503, once: true } }),
      Auth.setRelay(host, { connectFault: { kind } }),
      Auth.authorize(host, { mode: "dpop", expectFailure: { tag: "ConnectionBlockedError" } }),
      Auth.expectDpopCache(host, { relayAbsent: true }),
      outage,
      unavailable,
      Auth.expectCounts(host, { wsTicketFetchesDelta: 1, tokenExchangesDelta: 0 }),
    ),
  );

  it.effect("never tickets with an expired login and shares one renewal across callers", () =>
    connected("connect-expired-ticket")(
      ...login,
      Auth.setRelayDpop(host, { expiresInMs: -1 }),
      Auth.setRelay(host, { gate: "hold" }),
      Auth.startAttempt(host, { as: "renew", kind: "dpop", count: 3 }),
      Story.settle(),
      Auth.expectCounts(host, { wsTicketFetchesDelta: 0 }),
      Auth.setRelay(host, { gate: "release" }),
      Auth.expectAttempt("renew", { sharedToken: { count: 3 } }),
      Auth.expectCounts(host, { relayConnectsDelta: 1, tokenExchangesDelta: 1 }),
    ),
  );

  it.effect("clears a retained login on sign-out before another account connects", () =>
    connected("connect-cache-sign-out")(
      ...login,
      Auth.setHostFault(host, { wsTicket: { status: 503, once: true } }),
      outage,
      unavailable,
      Auth.expectDpopCache(host, { relaySameAs: "original" }),
      Story.Relay.signOut(),
      Auth.expectDpopCache(host, { relayAbsent: true }),
      Story.Relay.signIn("account-2"),
      unavailable,
      Auth.expectCounts(host, { wsTicketFetchesDelta: 1, tokenExchangesDelta: 0 }),
    ),
  );
});
