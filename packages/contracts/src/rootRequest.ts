import * as Schema from "effect/Schema";

import { ThreadId, TurnItemId } from "./baseSchemas.ts";

const textEncoder = new TextEncoder();
const maxBytes = (limit: number) =>
  Schema.makeFilter((value: string) => textEncoder.encode(value).length <= limit, {
    expected: `at most ${limit} bytes of UTF-8`,
  });
// A filter, not `isPattern`: the MCP tool would advertise the pattern, and OpenAI refuses `\p`.
const noControlCharacters = Schema.makeFilter((value: string) => !/\p{Cc}/u.test(value), {
  expected: "one line of text, without control characters or line breaks",
});

export const ROOT_REQUEST_THREAD_MAX_BYTES = 120;

/** One command for the machine's root checker, which decides what it allows. */
export const RootCommand = Schema.Struct({
  program: Schema.NonEmptyString,
  args: Schema.Array(Schema.String).check(Schema.isMaxLength(32)),
  // Described before the checks: on a filter, the description never reaches agents.
  reason: Schema.String.annotate({
    description:
      "What this does and why, in plain words. The user reads it before approving. At most 200 bytes.",
  }).check(noControlCharacters, maxBytes(200)),
});
export type RootCommand = typeof RootCommand.Type;

/**
 * - `pending`: waits for a person. `approved`: signed and handed to the checker, which runs it.
 * - `done`: it ran. `declined`: a person said no. `refused`: the checker said no.
 * - `closed`: ended without an answer, so nothing ran.
 * - `unknown`: approved, but the checker's answer never came. The machine's log has it.
 */
export const RootRequestStatus = Schema.Literals([
  "pending",
  "approved",
  "done",
  "declined",
  "refused",
  "closed",
  "unknown",
]);
export type RootRequestStatus = typeof RootRequestStatus.Type;

export const RootRequestCard = Schema.Struct({
  ...RootCommand.fields,
  rootStatus: RootRequestStatus,
  /** The checker's bytes in base64, passed on unchanged and only while `pending`. */
  request: Schema.optional(Schema.String),
  exitCode: Schema.optional(Schema.Int),
  /** Why it ended, in the checker's words or T3 Code's. */
  why: Schema.optional(Schema.String),
});
export type RootRequestCard = typeof RootRequestCard.Type;

const base64 = (limit: number) =>
  Schema.String.check(Schema.isPattern(/^[A-Za-z0-9+/]+={0,2}$/), Schema.isMaxLength(limit));

export const RootRequestAnswerInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
  answer: Schema.Union([
    /** The phone's DER signature over the request, at most 80 bytes. */
    Schema.Struct({ type: Schema.Literal("approve"), signature: base64(108) }),
    Schema.Struct({ type: Schema.Literal("decline") }),
  ]),
});
export type RootRequestAnswerInput = typeof RootRequestAnswerInput.Type;

/** Who the checker says it is. Its fields are empty until a phone is set up. */
export const RootCheckerIdentity = Schema.Struct({
  machineId: Schema.String,
  machine: Schema.String,
  /** SHA-256 of the pinned key in hex. */
  fingerprint: Schema.String,
});
export type RootCheckerIdentity = typeof RootCheckerIdentity.Type;

/** Null while no checker is installed on this environment's machine. */
export const RootCheckerSetupResult = Schema.Struct({
  identity: Schema.NullOr(RootCheckerIdentity),
});
export type RootCheckerSetupResult = typeof RootCheckerSetupResult.Type;

export const RootCheckerSavePhoneKeyInput = Schema.Struct({
  /** The 65-byte uncompressed P-256 point. */
  publicKey: Schema.String.check(Schema.isPattern(/^B[A-Za-z0-9+/]{86}=$/)),
});
export type RootCheckerSavePhoneKeyInput = typeof RootCheckerSavePhoneKeyInput.Type;

/** What the app builds the setup command from. It checks both, since this server isn't trusted. */
export const RootCheckerSavePhoneKeyResult = Schema.Struct({
  hostname: Schema.String,
  keyFile: Schema.String,
});
export type RootCheckerSavePhoneKeyResult = typeof RootCheckerSavePhoneKeyResult.Type;

const ROOT_REQUEST_FAILURE_MESSAGES = {
  ended: "This request has already ended.",
  already_answered: "This request was already answered.",
  record_failed: "Could not record your answer. Try again.",
  not_installed: "The root checker is not installed on this machine.",
  unreachable: "The root checker did not answer.",
  save_failed: "Could not save the phone's key.",
} as const;

export class RootRequestError extends Schema.TaggedError<RootRequestError>()("RootRequestError", {
  reason: Schema.Literals(
    Object.keys(ROOT_REQUEST_FAILURE_MESSAGES) as Array<keyof typeof ROOT_REQUEST_FAILURE_MESSAGES>,
  ),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return ROOT_REQUEST_FAILURE_MESSAGES[this.reason];
  }
}
