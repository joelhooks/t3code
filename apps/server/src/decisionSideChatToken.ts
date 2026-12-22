// oxlint-disable-next-line effecttsgo/node-builtin-import -- HS256 JWT minting/verification uses Node's built-in HMAC and constant-time comparison
import * as NodeCrypto from "node:crypto";

import * as DateTime from "effect/DateTime";

const DECISION_SIDE_CHAT_TOKEN_AUDIENCE = "decision-side-chat";
const DEFAULT_SIDE_CHAT_TOKEN_LIFE_MS = 300_000;
const MAX_SIDE_CHAT_TOKEN_LIFE_MS = 86_400_000;
const MIN_DECISION_SIDE_CHAT_SECRET_LENGTH = 32;

export interface DecisionSideChatTokenClaims {
  readonly decisionId: string;
  readonly threadId: string;
  readonly aud: typeof DECISION_SIDE_CHAT_TOKEN_AUDIENCE;
  readonly iat: number;
  readonly exp: number;
}

export interface MintDecisionSideChatTokenInput {
  readonly secret: string;
  readonly decisionId: string;
  readonly threadId: string;
  readonly nowMs?: number;
  readonly lifeMs?: number;
}

export interface VerifyDecisionSideChatTokenInput {
  readonly token: string;
  readonly secret: string;
  readonly nowMs?: number;
}

const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/u;

function encodeBase64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeBase64UrlJson(segment: string): unknown {
  if (!BASE64URL_SEGMENT.test(segment)) return null;
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function signHs256(signingInput: string, secret: string): Buffer {
  return NodeCrypto.createHmac("sha256", Buffer.from(secret, "utf8"))
    .update(signingInput, "utf8")
    .digest();
}

export function isValidDecisionSideChatSecret(secret: string | undefined): secret is string {
  return typeof secret === "string" && secret.trim().length >= MIN_DECISION_SIDE_CHAT_SECRET_LENGTH;
}

export function mintDecisionSideChatToken(input: MintDecisionSideChatTokenInput): string {
  if (!isValidDecisionSideChatSecret(input.secret)) {
    throw new Error(
      `Decision side-chat signing secret must be at least ${MIN_DECISION_SIDE_CHAT_SECRET_LENGTH} non-whitespace characters.`,
    );
  }
  const decisionId = input.decisionId.trim();
  const threadId = input.threadId.trim();
  if (decisionId.length === 0) {
    throw new Error("Decision side-chat token requires a non-empty decisionId.");
  }
  if (threadId.length === 0) {
    throw new Error("Decision side-chat token requires a non-empty threadId.");
  }
  const nowMs = input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
  const lifeMs = input.lifeMs ?? DEFAULT_SIDE_CHAT_TOKEN_LIFE_MS;
  if (!Number.isFinite(nowMs)) {
    throw new Error("Decision side-chat token requires a finite nowMs.");
  }
  if (!Number.isFinite(lifeMs) || lifeMs <= 0 || lifeMs > MAX_SIDE_CHAT_TOKEN_LIFE_MS) {
    throw new Error(
      `Decision side-chat token lifeMs must be greater than 0 and at most ${MAX_SIDE_CHAT_TOKEN_LIFE_MS}.`,
    );
  }
  const iat = Math.floor(nowMs / 1000);
  const exp = Math.floor((nowMs + lifeMs) / 1000);
  if (exp <= iat) {
    throw new Error("Decision side-chat token exp must be strictly greater than iat.");
  }
  const headerB64 = encodeBase64UrlJson({ alg: "HS256", typ: "JWT" });
  const payloadB64 = encodeBase64UrlJson({
    decisionId,
    threadId,
    aud: DECISION_SIDE_CHAT_TOKEN_AUDIENCE,
    iat,
    exp,
  } satisfies DecisionSideChatTokenClaims);
  const signingInput = `${headerB64}.${payloadB64}`;
  const signatureB64 = signHs256(signingInput, input.secret).toString("base64url");
  return `${signingInput}.${signatureB64}`;
}

export function verifyDecisionSideChatToken(
  input: VerifyDecisionSideChatTokenInput,
): DecisionSideChatTokenClaims | null {
  if (!isValidDecisionSideChatSecret(input.secret)) return null;
  const parts = input.token.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, signatureB64] = parts;
  if (
    headerB64 === undefined ||
    payloadB64 === undefined ||
    signatureB64 === undefined ||
    !BASE64URL_SEGMENT.test(headerB64) ||
    !BASE64URL_SEGMENT.test(payloadB64) ||
    !BASE64URL_SEGMENT.test(signatureB64)
  ) {
    return null;
  }

  const providedSig = Buffer.from(signatureB64, "base64url");
  const expectedSig = signHs256(`${headerB64}.${payloadB64}`, input.secret);
  if (
    providedSig.length !== expectedSig.length ||
    !NodeCrypto.timingSafeEqual(providedSig, expectedSig)
  ) {
    return null;
  }

  const header = decodeBase64UrlJson(headerB64);
  if (
    typeof header !== "object" ||
    header === null ||
    !("alg" in header) ||
    header.alg !== "HS256" ||
    ("typ" in header && header.typ !== undefined && header.typ !== "JWT")
  ) {
    return null;
  }

  const payload = decodeBase64UrlJson(payloadB64);
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Record<string, unknown>;
  if (
    typeof record.decisionId !== "string" ||
    record.decisionId.trim().length === 0 ||
    typeof record.threadId !== "string" ||
    record.threadId.trim().length === 0 ||
    record.aud !== DECISION_SIDE_CHAT_TOKEN_AUDIENCE ||
    typeof record.iat !== "number" ||
    !Number.isInteger(record.iat) ||
    typeof record.exp !== "number" ||
    !Number.isInteger(record.exp) ||
    record.exp <= record.iat
  ) {
    return null;
  }

  const nowMs = input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
  if (!Number.isFinite(nowMs)) return null;
  const nowSec = Math.floor(nowMs / 1000);
  if (nowSec >= record.exp) return null;

  return {
    decisionId: record.decisionId,
    threadId: record.threadId,
    aud: DECISION_SIDE_CHAT_TOKEN_AUDIENCE,
    iat: record.iat,
    exp: record.exp,
  };
}
