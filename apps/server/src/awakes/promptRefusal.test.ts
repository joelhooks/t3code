import { expect, it } from "@effect/vitest";
import { MspError } from "@muse-code/sdk";
import { RunId, ProviderThreadId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CursorAgentSdkRunnerError } from "@t3tools/provider-cursor/server/CursorAgentSdk";
import { OpenCodeRuntimeError } from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as CodexErrors from "effect-codex-app-server/errors";

import { isPromptRefused } from "./promptRefusal.ts";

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
  ["OpenCode replies with an error", openCode({ status: 500 }), true],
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
