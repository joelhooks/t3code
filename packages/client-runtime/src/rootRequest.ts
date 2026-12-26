import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type {
  RootCheckerIdentity,
  RootCheckerSavePhoneKeyResult,
  RootRequestAnswerInput,
  RootRequestError,
} from "@t3tools/contracts/rootRequest";
import * as DateTime from "effect/DateTime";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { EnvironmentConnectionPhase } from "./connection/presentation.ts";

export type RootRequestItem = Extract<OrchestrationV2TurnItem, { readonly type: "root_request" }>;

const UNSEEN = /^[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}]$/u;
const EMOJI = /^\p{Extended_Pictographic}$/u;
const EMOJI_SELECTOR = "\uFE0F";

/**
 * The agent's words with every character spelled out that can't be seen or that turns the text
 * around it: "<U+202E>". The rule is `visiblePieces` in SudoRequest.swift, except that an emoji
 * keeps its selector here.
 */
export function rootRequestText(text: string): string {
  const chars = Array.from(text);
  return chars
    .map((char, index) => {
      const before = chars[index - 1];
      const hidden =
        char === " "
          ? before === undefined || before === " " || index === chars.length - 1
          : UNSEEN.test(char) &&
            !(char === EMOJI_SELECTOR && before !== undefined && EMOJI.test(before));
      return hidden
        ? `<U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`
        : char;
    })
    .join("");
}

/** The command on one line, quoted only where a space or an empty argument would mislead. */
export const rootRequestCommand = (item: Pick<RootRequestItem, "program" | "args">): string =>
  [item.program, ...item.args]
    .map((word) => {
      const text = rootRequestText(word);
      return /^[^\s'"]+$/.test(word) ? text : JSON.stringify(text);
    })
    .join(" ");

export type RootRequestDisplay =
  | { readonly kind: "pending" }
  /** Inherited by a fork: only the thread that asked can answer it. */
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | {
      readonly kind: "ended";
      readonly outcome: "running" | "ran" | "failed" | "not-run" | "unknown";
      readonly label: string;
      /** Why, in the machine's or the server's words. */
      readonly why?: string;
    };

export function rootRequestDisplay(
  item: Pick<RootRequestItem, "rootStatus" | "exitCode" | "why">,
  visibility: "local" | "inherited" | "synthetic",
  resolve: M = mSource,
): RootRequestDisplay {
  const why = item.why === undefined ? {} : { why: item.why };
  switch (item.rootStatus) {
    case "pending":
      return visibility === "local"
        ? { kind: "pending" }
        : { kind: "pending-elsewhere", label: resolve(msg("Waiting in the original thread")) };
    case "approved":
      return { kind: "ended", outcome: "running", label: resolve(msg("Approved, running")) };
    case "done":
      return {
        kind: "ended",
        outcome: item.exitCode === 0 ? "ran" : "failed",
        label:
          item.exitCode === undefined
            ? resolve(msg("Ran, but was stopped"))
            : resolve(msg`Ran with exit code ${{ code: item.exitCode }}`),
        ...why,
      };
    case "declined":
      return {
        kind: "ended",
        outcome: "not-run",
        label: resolve(msg("Declined. The same command is refused for the next 10 minutes.")),
      };
    case "refused":
      return {
        kind: "ended",
        outcome: "not-run",
        label: resolve(msg("Refused by the machine")),
        ...why,
      };
    case "closed":
      return {
        kind: "ended",
        outcome: "not-run",
        label: resolve(msg("Ended without an answer")),
        ...why,
      };
    case "unknown":
      return {
        kind: "ended",
        outcome: "unknown",
        // The server's `why` starts with "Approved, but".
        label: resolve(msg("It isn't known whether the command ran")),
        ...why,
      };
  }
}

/** When the agent asked. `formatTime` adds the date to a time that isn't today's. */
export const rootRequestAsked = (
  item: Pick<RootRequestItem, "startedAt">,
  formatTime: (iso: string) => string,
  resolve: M = mSource,
): string | null =>
  item.startedAt === null
    ? null
    : resolve(
        msg({
          context: "when an agent asked for a root command",
        })`Asked ${{ time: formatTime(DateTime.formatIso(item.startedAt)) }}`,
      );

/** The thread as the app last had it, shown because its machine can't be reached. */
export interface RootRequestSavedCopy {
  readonly at: string;
  readonly newestId: RootRequestItem["id"] | undefined;
}

/** What a copy can't show: the answer to an open request, and requests after the newest. */
export function rootRequestSavedCopyNote(
  copy: RootRequestSavedCopy | null,
  item: Pick<RootRequestItem, "id" | "rootStatus">,
  formatTime: (iso: string) => string,
  resolve: M = mSource,
): string | null {
  if (copy === null) return null;
  const time = formatTime(copy.at);
  if (item.rootStatus === "pending")
    return resolve(msg`Saved copy from ${{ time }}. This request may have been answered since.`);
  return item.id === copy.newestId
    ? resolve(msg`Saved copy from ${{ time }}. Newer requests may be missing.`)
    : null;
}

/** An approval this device sent. The request stays open until the machine says it arrived. */
export interface SentRootApproval {
  /** Null once the user said no after it: only a new touch may approve then. */
  readonly signature: string | null;
  /** `unrecorded`: the machine said that it passed nothing on, so it can be sent again. */
  readonly state: "sending" | "accepted" | "unanswered" | "unrecorded";
}

/**
 * T3 Code records an approval before it passes it on, so the command may have run although no reply
 * came. A saved copy can't show what followed an accepted one either.
 */
export function sentRootApprovalMessage(
  sent: SentRootApproval | null,
  copy: RootRequestSavedCopy | null,
  resolve: M = mSource,
): string | null {
  return sent?.state === "unanswered" || (sent?.state === "accepted" && copy !== null)
    ? resolve(msg("No reply from the machine. It isn't known whether the command ran."))
    : null;
}

/** Shown where this device can't give the touch. */
export const ROOT_REQUEST_ELSEWHERE = msg(
  "Approve it on the iPhone that is set up for this machine.",
);
/** Beside the button, since a no can't be taken back. */
export const ROOT_REQUEST_DECLINE_NOTE = msg(
  "After a no, agents can't ask for this command again for 10 minutes.",
);
export const ROOT_REQUEST_TITLE = msg("Approve this command?");

export const rootRequestAnswerInput = (
  item: Pick<RootRequestItem, "id" | "threadId">,
  answer: RootRequestAnswerInput["answer"],
): RootRequestAnswerInput => ({ threadId: item.threadId, turnItemId: item.id, answer });

const FAILURES: Partial<Record<RootRequestError["reason"], string>> = {
  ended: msg("This request has already ended."),
  already_answered: msg("This request was already answered."),
  record_failed: msg("Could not record your answer. Try again."),
  not_installed: msg("The root checker is not installed on this machine."),
  unreachable: msg("The root checker did not answer."),
  save_failed: msg("Could not save the phone's key."),
};

/**
 * An answer may have arrived although its reply got lost, so nothing here says it didn't. Without a
 * connection nobody knows the permissions, and that fails like a missing one, so pass the `phase` as
 * it is after the failure: the sheet can be open for minutes.
 */
export function rootRequestFailureMessage(
  failure: unknown,
  phase: EnvironmentConnectionPhase | undefined,
  resolve: M = mSource,
): string {
  return (
    knownRootRequestFailure(failure, phase, resolve) ??
    resolve(msg("No reply from the machine. Try again."))
  );
}

/** Null when nothing says what became of the answer. */
export function knownRootRequestFailure(
  failure: unknown,
  phase: EnvironmentConnectionPhase | undefined,
  resolve: M = mSource,
): string | null {
  if (typeof failure === "object" && failure !== null && "_tag" in failure) {
    if (failure._tag === "RootRequestError" && "reason" in failure) {
      const text = FAILURES[failure.reason as RootRequestError["reason"]];
      if (text !== undefined) return resolve(text);
    }
    if (failure._tag === "EnvironmentAuthorizationError" && phase === "connected")
      return resolve(msg("This connection does not have permission to handle root commands."));
  }
  return null;
}

/** What the phone's native piece answers instead of a signature (`Refusal` in SudoRequest.swift). */
const TOUCH_REFUSALS: Record<string, string | null> = {
  // Closed or left. The request still waits.
  cancelled: null,
  malformed: msg("This request isn't in the form the phone accepts, so it can't be approved."),
  "not-set-up": msg("This iPhone isn't set up to approve commands."),
  "unknown-machine": msg("This request comes from another machine than the one you confirmed."),
  expired: msg("This request is too old to approve."),
  "touch-unavailable": msg(
    "Touch ID isn't ready. Lock the iPhone, unlock it with the passcode and try again.",
  ),
  "fingers-changed": msg(
    "The fingerprints on this iPhone changed, so its key no longer works. Set it up again.",
  ),
  busy: msg("Another request is open on this iPhone."),
  failed: msg("The iPhone couldn't sign this request."),
};

/** Null when there is nothing to say. */
export function touchRefusalMessage(refusal: string, resolve: M = mSource): string | null {
  const text = TOUCH_REFUSALS[refusal];
  if (text === null) return null;
  return resolve(text ?? TOUCH_REFUSALS.failed!);
}

/** A new setup ends these; everything else is worth another try as it is. */
export const touchNeedsSetup = (refusal: string) =>
  refusal === "not-set-up" || refusal === "fingers-changed";

/** Hex in groups of four, as the machine prints it. */
export const groupedHex = (hex: string): string => hex.match(/.{1,4}/g)?.join(" ") ?? "";

export type RootSetupState =
  /** Nothing usable on the phone: a new key has to be made. */
  | "no-key"
  | "fingers-changed"
  | "key-gone"
  /** The key is made; the machine doesn't have it yet. */
  | "hand-over"
  /** There is a key, but this machine hasn't said whether it has it. */
  | "no-answer"
  /** The machine has this key. Its id has to be compared and confirmed. */
  | "confirm"
  | "ready"
  /** The machine was set up with this phone and now has somebody else's key. */
  | "other-key";

/**
 * `check` is the query as it stands: after a failure, and while there is no connection, its `data`
 * is still the answer before it. `connectionGone` is `connectionGoneAtom`.
 */
export function rootSetupState(
  phone: {
    readonly publicKey?: string;
    readonly fingerprint?: string;
    readonly fingersChanged: boolean;
    readonly machineId?: string;
  } | null,
  check: {
    readonly data: { readonly identity: RootCheckerIdentity | null } | null;
    readonly failure: unknown;
  },
  connectionGone: boolean,
): RootSetupState {
  if (phone === null) return "no-key";
  if (phone.fingersChanged) return "fingers-changed";
  if (phone.publicKey === undefined || phone.fingerprint === undefined) return "key-gone";
  // The phone knows one machine's id, but not which connection that machine is.
  const identity = check.failure === null && !connectionGone ? check.data?.identity : null;
  if (!identity) return "no-answer";
  const confirmed = phone.machineId !== undefined;
  if (identity.fingerprint !== phone.fingerprint)
    return confirmed && identity.fingerprint !== "" ? "other-key" : "hand-over";
  // The machine makes a new id with every setup, so an old confirmation can stop fitting.
  return phone.machineId === identity.machineId && confirmed ? "ready" : "confirm";
}

const SETUP_PROGRAM = "/usr/bin/sudo /usr/local/bin/rat-sudo";
export const ROOT_FORGET_COMMAND = `${SETUP_PROGRAM} forget`;

/**
 * The lines that put this phone's key on the machine. The person types a password into them, so
 * only plain characters may come from the server: a full path, and a host name that can't be an
 * address. ssh reads 3405803783 and 0xCB007107 as one, so a name starts with a letter and has no
 * dot. Null where a part isn't plain.
 */
export function rootSetupLines({ hostname, keyFile }: RootCheckerSavePhoneKeyResult) {
  if (!/^\/[A-Za-z0-9/._-]*$/.test(keyFile)) return null;
  const atMachine = `${SETUP_PROGRAM} enroll ${keyFile}`;
  const isPlainName = /^[A-Za-z][A-Za-z0-9-]*$/.test(hostname);
  return { atMachine, fromLaptop: isPlainName ? `ssh -t ${hostname} ${atMachine}` : null };
}
