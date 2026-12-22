import { describe, expect, it } from "vite-plus/test";

import { mintDecisionSideChatToken, verifyDecisionSideChatToken } from "./decisionSideChatToken.ts";

const VALID_SECRET = "a-very-strong-decision-side-chat-signing-secret-32+";
const NOW_MS = Date.parse("2026-06-01T12:00:00.000Z");

describe("decisionSideChatToken", () => {
  it("mints RFC 7515/7519 HS256 JWTs and verifies them with constant-time comparison", () => {
    const token = mintDecisionSideChatToken({
      secret: VALID_SECRET,
      decisionId: "dec-42",
      threadId: "thread-9",
      nowMs: NOW_MS,
    });
    const parts = token.split(".");
    expect(parts).toHaveLength(3);

    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    expect(header).toEqual({ alg: "HS256", typ: "JWT" });
    expect(payload).toEqual({
      decisionId: "dec-42",
      threadId: "thread-9",
      aud: "decision-side-chat",
      iat: Math.floor(NOW_MS / 1000),
      exp: Math.floor((NOW_MS + 300_000) / 1000),
    });

    expect(
      verifyDecisionSideChatToken({ token, secret: VALID_SECRET, nowMs: NOW_MS + 60_000 }),
    ).toEqual(payload);
    // Rejects wrong secret, tampered payload, expired token, and malformed segments.
    expect(
      verifyDecisionSideChatToken({
        token,
        secret: `${VALID_SECRET}-different`,
        nowMs: NOW_MS + 60_000,
      }),
    ).toBeNull();
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...payload, decisionId: "dec-other" }),
      "utf8",
    ).toString("base64url");
    expect(
      verifyDecisionSideChatToken({
        token: `${parts[0]}.${tamperedPayload}.${parts[2]}`,
        secret: VALID_SECRET,
        nowMs: NOW_MS,
      }),
    ).toBeNull();
    expect(
      verifyDecisionSideChatToken({ token, secret: VALID_SECRET, nowMs: NOW_MS + 300_000 }),
    ).toBeNull();
    expect(
      verifyDecisionSideChatToken({ token: "not-a-jwt", secret: VALID_SECRET, nowMs: NOW_MS }),
    ).toBeNull();
  });

  it("fails closed on short secrets, empty identifiers, or out-of-range lifetimes", () => {
    expect(() =>
      mintDecisionSideChatToken({
        secret: "too-short",
        decisionId: "dec-1",
        threadId: "thread-1",
        nowMs: NOW_MS,
      }),
    ).toThrow(/at least 32/u);
    expect(() =>
      mintDecisionSideChatToken({
        secret: " ".repeat(40),
        decisionId: "dec-1",
        threadId: "thread-1",
        nowMs: NOW_MS,
      }),
    ).toThrow(/at least 32/u);
    expect(() =>
      mintDecisionSideChatToken({
        secret: VALID_SECRET,
        decisionId: "   ",
        threadId: "thread-1",
        nowMs: NOW_MS,
      }),
    ).toThrow(/decisionId/u);
    expect(() =>
      mintDecisionSideChatToken({
        secret: VALID_SECRET,
        decisionId: "dec-1",
        threadId: "",
        nowMs: NOW_MS,
      }),
    ).toThrow(/threadId/u);
    expect(() =>
      mintDecisionSideChatToken({
        secret: VALID_SECRET,
        decisionId: "dec-1",
        threadId: "thread-1",
        nowMs: NOW_MS,
        lifeMs: 0,
      }),
    ).toThrow(/lifeMs/u);
    expect(() =>
      mintDecisionSideChatToken({
        secret: VALID_SECRET,
        decisionId: "dec-1",
        threadId: "thread-1",
        nowMs: NOW_MS,
        lifeMs: 86_400_001,
      }),
    ).toThrow(/lifeMs/u);
  });
});
