import { describe, expect, it } from "@effect/vitest";
import {
  DecisionInboxUnavailableError,
  type DecisionInboxItem,
  type DecisionInboxListResponse,
} from "@t3tools/contracts/decisionInbox";
import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { vi } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";

import {
  computeDecisionChoicesHash,
  computeDecisionContentDigest,
  computeDecisionSpecificsHash,
  createDecisionInboxEnvironmentCommands,
  formatAskHomeDecisionPrompt,
  formatDecisionAnswerText,
  groupDecisionInboxItems,
  isUnsupportedDecisionInboxStreamCause,
  mergeDecisionInboxState,
  parseCachedDecisionInbox,
  resolveDecisionInboxLiveState,
  serializeCachedDecisionInbox,
} from "./decisionInbox.ts";
import { classifyDecisionInboxFailure, withDecisionStatus } from "./decisionInboxAnswer.ts";
import { hashDecisionChoices, hashDecisionContent } from "@t3tools/shared/decisionInbox";

const NOW_MS = Date.parse("2026-06-01T12:00:00.000Z");

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("inbox-environment"),
  label: "Inbox",
  httpBaseUrl: "https://inbox.example.test",
  wsBaseUrl: "wss://inbox.example.test",
});

const makeRuntime = Effect.fn("test.makeRuntime")(function* (
  respond: (method: string, path: string) => Effect.Effect<Response>,
) {
  const prepared: PreparedConnection = {
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    httpBaseUrl: TARGET.httpBaseUrl,
    socketUrl: TARGET.wsBaseUrl,
    httpAuthorization: null,
    target: TARGET,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>()),
    prepared: yield* SubscriptionRef.make(Option.some(prepared)),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  return Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        EnvironmentRegistry.EnvironmentRegistry.of({
          run,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
      ),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request, url) =>
          Effect.map(respond(request.method, url.pathname), (response) =>
            HttpClientResponse.fromWeb(request, response),
          ),
        ),
      ),
    ),
  );
});

function makeItem(overrides: Partial<DecisionInboxItem> = {}): DecisionInboxItem {
  return {
    itemId: "a",
    project: "demo",
    kind: "decision",
    title: "Ship the release?",
    why: "Two fixes wait on it.",
    body: "Tests pass.",
    choices: [
      {
        key: "plan",
        label: "Plan",
        suggest: "ship",
        options: [
          { id: "ship", label: "Ship it", outcome: "Goes out today." },
          { id: "hold", label: "Hold", outcome: "" },
        ],
      },
    ],
    refs: [],
    createdAt: "2026-06-01T10:00:00.000Z",
    urgency: "now",
    status: "open",
    ...overrides,
  };
}

describe("Decision inbox", () => {
  it("hashes specifics the same way with and without Web Crypto", async () => {
    const decomposed = "Pay Cafe\u0301 Ltd $40 ";
    const expected = "929e1d6dccc4680a3aebfd85102a2c3e8f97d0d9c4368b4ea3762c2f7235397e";
    expect(await computeDecisionSpecificsHash(decomposed)).toBe(expected);
    expect(await computeDecisionSpecificsHash("Pay \ud800")).toBeNull();
    expect(await computeDecisionSpecificsHash("Pay 😀")).toMatch(/^[0-9a-f]{64}$/u);

    vi.stubGlobal("crypto", {});
    try {
      expect(await computeDecisionSpecificsHash(decomposed)).toBe(expected);
      expect(await computeDecisionSpecificsHash("Pay \ud800")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("hashes choices the same way with and without Web Crypto", async () => {
    const choices = makeItem().choices;
    const expected = hashDecisionChoices(choices);
    expect(await computeDecisionChoicesHash(choices)).toBe(expected);

    vi.stubGlobal("crypto", {});
    try {
      expect(await computeDecisionChoicesHash(choices)).toBe(expected);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("hashes full decision content the same way with and without Web Crypto", async () => {
    const item = makeItem({
      guard: { class: "money", specifics: "Pay Cafe\u0301 Ltd $40" },
    });
    const expected = hashDecisionContent(item);
    expect(await computeDecisionContentDigest(item)).toBe(expected);

    vi.stubGlobal("crypto", {});
    try {
      expect(await computeDecisionContentDigest(item)).toBe(expected);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("writes an answer an agent can read", () => {
    const item = makeItem({
      title: "Ship\nthe release?",
      rows: {
        key: "targets",
        label: "Targets",
        items: [
          { v: "web", label: "Web", on: false },
          { v: "ios", label: "iOS", on: false },
        ],
      },
    });
    const heading = "### Q1. Ship the release?";
    expect(
      formatDecisionAnswerText(item, {
        values: { plan: "ship" },
        rows: { targets: ["web", "ios"] },
        note: " After lunch ",
      }),
    ).toBe(
      `${heading}\nAnswer: Ship it (your recommendation)\nAnswer: Targets: Web, iOS\nNote: After lunch\n[ref: a plan=ship]`,
    );
    expect(formatDecisionAnswerText(item, { values: {}, note: "Ask legal" })).toBe(
      `${heading}\nOther: Ask legal\n[ref: a]`,
    );
    expect(formatDecisionAnswerText(item, { values: {} })).toBe(`${heading}\nSkipped\n[ref: a]`);
  });

  it("groups waiting items by urgency, soonest due then oldest first", () => {
    const groups = groupDecisionInboxItems([
      makeItem({ itemId: "new" }),
      makeItem({ itemId: "old", createdAt: "2026-05-01T10:00:00.000Z" }),
      makeItem({ itemId: "due", dueBy: "2026-06-02T10:00:00.000Z" }),
      makeItem({ itemId: "today", urgency: "today" }),
      makeItem({ itemId: "deferred", status: "deferred" }),
      makeItem({ itemId: "answered", status: "answered" }),
      makeItem({ itemId: "resolved", status: "resolved" }),
    ]);
    const ids = (items: ReadonlyArray<DecisionInboxItem>) => items.map((item) => item.itemId);
    expect(ids(groups.now)).toEqual(["due", "old", "new"]);
    expect(ids(groups.today)).toEqual(["today"]);
    expect(ids(groups.later)).toEqual(["deferred"]);
  });

  it("carries guard specifics and irreversibility into the Home prompt", () => {
    const prompt = formatAskHomeDecisionPrompt(
      makeItem({
        body: "x".repeat(5_000),
        guard: { class: "money", specifics: "Pay $40\nto Example Ltd" },
        reversible: { value: false, why: "the charge is final" },
      }),
    );
    expect(prompt).toContain("## Ship the release?");
    expect(prompt).toContain("Item: a (demo)");
    expect(prompt).toContain("Reversible: no, the charge is final");
    expect(prompt).toContain("- Ship it (recommended): Goes out today.\n- Hold");
    expect(prompt).toContain("Exact money specifics:\nPay $40\nto Example Ltd");
    expect(prompt.length).toBeLessThan(2_600);
  });

  it("drops cached inboxes that are stale, corrupt, or no longer configured", () => {
    const response: DecisionInboxListResponse = {
      items: [makeItem()],
      counts: { now: 1, today: 0, later: 0, total: 1 },
      observedAt: null,
      source: "file",
    };
    const cached = serializeCachedDecisionInbox(response, NOW_MS);
    expect(parseCachedDecisionInbox(cached, NOW_MS + 60_000)).toEqual(response);
    expect(parseCachedDecisionInbox(cached, NOW_MS + 31 * 60_000)).toBeNull();
    expect(parseCachedDecisionInbox("{bad", NOW_MS)).toBeNull();
    expect(serializeCachedDecisionInbox({ ...response, source: null }, NOW_MS)).toBeNull();
  });

  it("never serializes guarded items or guard specifics to disk cache and recomputes counts", () => {
    const secretSpecifics = "Wire $12,500 to account 99887766";
    const unguarded = makeItem({ itemId: "open-1", urgency: "today" });
    const guarded = makeItem({
      itemId: "guarded-1",
      urgency: "now",
      guard: { class: "money", specifics: secretSpecifics },
    });
    const mixed: DecisionInboxListResponse = {
      items: [guarded, unguarded],
      counts: { now: 1, today: 1, later: 0, total: 2 },
      observedAt: "2026-06-01T12:00:00.000Z",
      source: "file",
    };
    const authoritative = { ...mixed, digest: "server-only" };
    expect(withDecisionStatus(authoritative, unguarded, "answered").digest).toBeUndefined();
    const serialized = serializeCachedDecisionInbox(authoritative, NOW_MS);
    expect(serialized).not.toContain("server-only");
    expect(serialized).not.toBeNull();
    expect(serialized).not.toContain(secretSpecifics);
    expect(serialized).not.toContain("guarded-1");
    expect(parseCachedDecisionInbox(serialized, NOW_MS + 1_000)).toEqual({
      items: [unguarded],
      counts: { now: 0, today: 1, later: 0, total: 1 },
      observedAt: "2026-06-01T12:00:00.000Z",
      source: "file",
    });

    const guardedOnly: DecisionInboxListResponse = {
      items: [guarded],
      counts: { now: 1, today: 0, later: 0, total: 1 },
      observedAt: "2026-06-01T12:00:00.000Z",
      source: "file",
    };
    const serializedGuardedOnly = serializeCachedDecisionInbox(guardedOnly, NOW_MS);
    expect(serializedGuardedOnly).not.toBeNull();
    expect(serializedGuardedOnly).not.toContain(secretSpecifics);
    expect(parseCachedDecisionInbox(serializedGuardedOnly, NOW_MS + 1_000)).toEqual({
      items: [],
      counts: { now: 0, today: 0, later: 0, total: 0 },
      observedAt: "2026-06-01T12:00:00.000Z",
      source: "file",
    });

    // Legacy disk cache containing a guarded item is also stripped on read.
    const legacyRaw = JSON.stringify({ cachedAt: NOW_MS, response: mixed });
    expect(parseCachedDecisionInbox(legacyRaw, NOW_MS + 1_000)).toEqual({
      items: [unguarded],
      counts: { now: 0, today: 1, later: 0, total: 1 },
      observedAt: "2026-06-01T12:00:00.000Z",
      source: "file",
    });
  });

  it.effect("sends a repeated answer once and keeps the server's refusal reason", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const release = yield* Deferred.make<void>();
      const runtime = yield* makeRuntime((method, path) => {
        requests.push(`${method} ${path}`);
        if (path.endsWith("/defer")) {
          return Effect.succeed(
            Response.json(
              {
                _tag: "EnvironmentRequestInvalidError",
                code: "invalid_request",
                reason: "decision_closed",
                traceId: "trace",
              },
              { status: 400 },
            ),
          );
        }
        return Effect.as(
          Deferred.await(release),
          Response.json({ ok: true, itemId: "a", recordedAt: "2026-06-01T12:00:00.000Z" }),
        );
      });
      const commands = createDecisionInboxEnvironmentCommands(runtime);
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const target = {
        environmentId: TARGET.environmentId,
        input: { itemId: "a", project: "demo", values: { plan: "ship" } },
      };

      const first = yield* Effect.forkChild(commands.answer.run(registry, target), {
        startImmediately: true,
      });
      const second = yield* Effect.forkChild(commands.answer.run(registry, target), {
        startImmediately: true,
      });
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(first)).toMatchObject({ ok: true });
      expect(yield* Fiber.join(second)).toMatchObject({ ok: true });
      expect(requests).toEqual(["POST /api/decision-inbox/answer"]);

      const refused = yield* Effect.flip(
        commands.defer.run(registry, {
          environmentId: TARGET.environmentId,
          input: { itemId: "a", project: "demo" },
        }),
      );
      expect(refused).toMatchObject({
        _tag: "EnvironmentRequestInvalidError",
        reason: "decision_closed",
      });
    }),
  );

  it.effect("sends undo and sleep commands to their decision-inbox HTTP endpoints", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const runtime = yield* makeRuntime((method, path) => {
        requests.push(`${method} ${path}`);
        if (path.endsWith("/undo")) {
          return Effect.succeed(
            Response.json({
              ok: true,
              itemId: "a",
              status: "open",
              recordedAt: "2026-06-01T12:01:00.000Z",
            }),
          );
        }
        return Effect.succeed(
          Response.json({
            ok: true,
            itemId: "a",
            status: "deferred",
            recordedAt: "2026-06-01T12:02:00.000Z",
            snoozedUntil: "2026-06-02T12:02:00.000Z",
          }),
        );
      });
      const commands = createDecisionInboxEnvironmentCommands(runtime);
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

      expect(
        yield* commands.undo.run(registry, {
          environmentId: TARGET.environmentId,
          input: { itemId: "a", project: "demo", submissionKey: "sub-1" },
        }),
      ).toEqual({
        ok: true,
        itemId: "a",
        status: "open",
        recordedAt: "2026-06-01T12:01:00.000Z",
      });
      expect(
        yield* commands.sleep.run(registry, {
          environmentId: TARGET.environmentId,
          input: {
            itemId: "a",
            project: "demo",
            sideChatRef: { environmentId: "env-1", threadId: "thread-1" },
            wakeBy: "2026-06-02T12:02:00.000Z",
          },
        }),
      ).toEqual({
        ok: true,
        itemId: "a",
        status: "deferred",
        recordedAt: "2026-06-01T12:02:00.000Z",
        snoozedUntil: "2026-06-02T12:02:00.000Z",
      });
      expect(requests).toEqual(["POST /api/decision-inbox/undo", "POST /api/decision-inbox/sleep"]);
    }),
  );

  it("prefers the live WS stream and falls back to HTTP polling when older servers reject decisionInbox.subscribe", () => {
    const cachedResponse: DecisionInboxListResponse = {
      items: [makeItem({ itemId: "cached" })],
      counts: { now: 1, today: 0, later: 0, total: 1 },
      observedAt: "2026-06-01T11:00:00.000Z",
      source: "file",
    };
    const polledResponse: DecisionInboxListResponse = {
      items: [makeItem({ itemId: "polled" })],
      counts: { now: 1, today: 0, later: 0, total: 1 },
      observedAt: "2026-06-01T11:30:00.000Z",
      source: "file",
    };
    const liveResponse: DecisionInboxListResponse = {
      items: [makeItem({ itemId: "live" })],
      counts: { now: 1, today: 0, later: 0, total: 1 },
      observedAt: "2026-06-01T12:00:00.000Z",
      source: "file",
    };

    // Pending stream shows cached items without starting an HTTP poll race.
    const pendingLive = resolveDecisionInboxLiveState(AsyncResult.initial());
    expect(pendingLive).toEqual({ status: "pending" });
    expect(
      mergeDecisionInboxState({
        live: pendingLive,
        polled: { value: null, error: null },
        cached: cachedResponse,
      }),
    ).toEqual({
      value: cachedResponse,
      error: null,
      liveLoaded: false,
      shouldPoll: false,
    });

    // Live WS stream takes precedence over polled/cached values and disables polling.
    const liveState = resolveDecisionInboxLiveState(AsyncResult.success(liveResponse));
    expect(liveState).toEqual({ status: "live", response: liveResponse });
    expect(
      mergeDecisionInboxState({
        live: liveState,
        polled: { value: polledResponse, error: new Error("stale poll error") },
        cached: cachedResponse,
      }),
    ).toEqual({
      value: liveResponse,
      error: null,
      liveLoaded: true,
      shouldPoll: false,
    });

    // Older servers reject unknown RPC methods with an "Unknown request tag" defect.
    const unsupportedCause = Cause.die("Unknown request tag: decisionInbox.subscribe");
    expect(isUnsupportedDecisionInboxStreamCause(unsupportedCause)).toBe(true);
    expect(
      isUnsupportedDecisionInboxStreamCause(
        Cause.die(new Error("Unknown request tag: decisionInbox.subscribe")),
      ),
    ).toBe(true);
    const unsupportedState = resolveDecisionInboxLiveState(AsyncResult.failure(unsupportedCause));
    expect(unsupportedState).toEqual({ status: "unsupported" });
    expect(
      mergeDecisionInboxState({
        live: unsupportedState,
        polled: { value: polledResponse, error: null },
        cached: cachedResponse,
      }),
    ).toEqual({
      value: polledResponse,
      error: null,
      liveLoaded: true,
      shouldPoll: true,
    });

    // Typed server errors surface as errors without enabling polling, preserving last good data.
    const unavailableError = new DecisionInboxUnavailableError({
      operation: "list",
      reason: "read_failed",
    });
    const unavailableCause = Cause.fail(unavailableError);
    expect(isUnsupportedDecisionInboxStreamCause(unavailableCause)).toBe(false);
    expect(classifyDecisionInboxFailure(unavailableError)).toBe("unavailable");
    expect(
      classifyDecisionInboxFailure(
        new EnvironmentAuthorizationError({
          message: "Missing scope",
          requiredScope: "orchestration:read",
        }),
      ),
    ).toBe("denied");
    const errorState = resolveDecisionInboxLiveState(
      AsyncResult.failure(unavailableCause, {
        previousSuccess: Option.some(AsyncResult.success(liveResponse)),
      }),
    );
    expect(errorState).toEqual({
      status: "error",
      error: unavailableError,
      previousResponse: liveResponse,
    });
    expect(
      mergeDecisionInboxState({
        live: errorState,
        polled: { value: polledResponse, error: null },
        cached: cachedResponse,
      }),
    ).toEqual({
      value: liveResponse,
      error: unavailableError,
      liveLoaded: true,
      shouldPoll: false,
    });
  });
});
