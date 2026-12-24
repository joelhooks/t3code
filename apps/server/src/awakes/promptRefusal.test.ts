import { expect, it } from "@effect/vitest";
import { MspError } from "@muse-code/sdk";
import {
  MessageId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CursorAgentSdkRunnerError } from "@t3tools/provider-cursor/server/CursorAgentSdk";
import { OpenCodeRuntimeError } from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as CodexErrors from "effect-codex-app-server/errors";

import * as AwakesStore from "./AwakesStore.ts";
import { isPromptRefused } from "./promptRefusal.ts";
import * as WakePrompts from "./WakePrompts.ts";

const driver = ProviderDriverKind.make("codex");
const codexReply = CodexErrors.CodexAppServerRequestError.fromProtocolError(
  { code: -32000, message: "No." },
  "turn/start",
  "1",
);
const muse = (payload: unknown) =>
  new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail: "Muse failed", payload });
const cursor = (error: Error) =>
  new CursorAgentSdkRunnerError({ method: "run.start", cause: error });
const openCode = (reason?: object) =>
  new OpenCodeRuntimeError({
    operation: "session.promptAsync",
    detail: "Request failed.",
    cause: new Error("Request failed.", { cause: reason }),
  });

it.each([
  ["Codex replies with an error", codexReply, true],
  [
    "Codex starts it with a reply T3 Code cannot read",
    new CodexErrors.CodexAppServerRequestError({
      code: -32602,
      errorMessage: "Invalid payload",
      operation: "decode-payload",
    }),
    false,
  ],
  ["Codex never replies", { _tag: "CodexAppServerUnresponsiveError", method: "turn/start" }, false],
  ["Codex dies", new CodexErrors.CodexAppServerProcessExitedError({ code: 1 }), false],
  [
    "Muse replies with an error",
    muse(new MspError({ code: -32000, message: "No.", data: { kind: "internal" } })),
    true,
  ],
  ["Muse never replies", muse({ _tag: "TimeoutError" }), false],
  ["Cursor is at its limit", cursor(Object.assign(new Error(), { status: 429 })), true],
  [
    "Cursor cannot be reached",
    cursor(Object.assign(new Error(), { name: "NetworkError", status: 503 })),
    false,
  ],
  ["Cursor's worker exits", cursor(new Error("Cursor SDK worker exited unexpectedly.")), false],
  ["OpenCode rejects the request", openCode({ status: 400 }), true],
  ["OpenCode's server fails", openCode({ status: 500 }), false],
  ["OpenCode's server times out", openCode({ status: 408 }), false],
  ["OpenCode cannot be reached", openCode({ code: "ECONNREFUSED" }), true],
  ["OpenCode's connection drops", openCode({ code: "ECONNRESET" }), false],
  ["OpenCode 2 has no such session", { _tag: "SessionNotFoundError" }, true],
  ["OpenCode 2 fails some other way", { _tag: "ServiceUnavailableError" }, false],
  ["nobody says why", undefined, false],
])("when %s", (_name, cause, refused) => {
  const failure = new ProviderAdapter.ProviderAdapterTurnStartError({
    driver,
    threadId: ThreadId.make("thread:1"),
    providerThreadId: ProviderThreadId.make("provider-thread:1"),
    runId: RunId.make("run:1"),
    cause,
  });
  expect(isPromptRefused(failure)).toBe(refused);
});

/** Keeps prompts in memory, on a disk that fills up once one is on its way. */
const fullStore = (saved: Array<AwakesStore.WakePrompt["state"]>) =>
  Layer.succeed(
    AwakesStore.AwakesStore,
    AwakesStore.AwakesStore.of({
      load: Effect.succeed([]),
      save: () => Effect.void,
      remove: () => Effect.void,
      loadAlerts: Effect.succeed([]),
      saveAlert: () => Effect.void,
      removeAlert: () => Effect.void,
      loadPrompts: () => Effect.succeed([]),
      savePrompt: ({ state }) =>
        Effect.suspend(() => {
          if (state === "unsent" && saved.includes("sending")) {
            return Effect.fail(
              new AwakesStore.AwakesStoreError({ operation: "save", cause: "Disk full" }),
            );
          }
          saved.push(state);
          return Effect.void;
        }),
      removePrompt: () => Effect.void,
      prunePrompts: () => Effect.void,
    }),
  );

it.effect("a refusal that cannot be saved never turns into a delivery", () => {
  const saved: Array<AwakesStore.WakePrompt["state"]> = [];
  return Effect.gen(function* () {
    const prompt = (yield* WakePrompts.WakePrompts).follow({
      message: { messageId: MessageId.make("message:awakes:watch:1") },
      attemptId: RunAttemptId.make("attempt:1"),
      run: { id: RunId.make("run:1"), threadId: ThreadId.make("thread:1") },
      providerThread: { id: ProviderThreadId.make("provider-thread:1") },
      session: { driver },
    });
    yield* prompt.track(
      Effect.gen(function* () {
        yield* prompt.hooks.onPromptOffer ?? Effect.void;
        yield* prompt.hooks.onPromptRefused ?? Effect.void;
      }),
    );
    // On its way, which waits for a person.
    expect(saved).toEqual(["unsent", "sending"]);
  }).pipe(Effect.provide(WakePrompts.layerWithoutStore.pipe(Layer.provide(fullStore(saved)))));
});
