// oxlint-disable effecttsgo/global-date, effecttsgo/global-timers -- The wall clock also counts while the app is suspended, and atoms wait outside an Effect runtime.
import type { EnvironmentId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { RootRequestAnswerInput } from "@t3tools/contracts/rootRequest";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { SupervisorConnectionState } from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { parseScopedThreadKey, scopedThreadKey } from "../environment/scoped.ts";
import {
  knownRootRequestFailure,
  type RootRequestSavedCopy,
  rootRequestFailureMessage,
  type SentRootApproval,
} from "../rootRequest.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./runtime.ts";
import type { EnvironmentThreadState } from "./threadState.ts";

/** How long the setup page may repeat a machine's last answer after its connection is gone. */
const ROOT_SETUP_TRUST_MS = 60_000;
/** As long as a query keeps its answer once nobody shows it. */
const KEEP_MS = 5 * 60_000;

/** `since` is when the connection was last known to work, or null while that is now. */
export interface ConnectionLoss {
  readonly connected: boolean;
  readonly since: number | null;
  /** Changes when a new connection opens or the old one answers after the app was away. */
  readonly proof: string;
  readonly leftAt: number | null;
}

/**
 * Attempts that fail don't move `since`. A phone freezes the app it leaves and finds the dead
 * connection only on the way back, so a loss that shows before the connection answered again counts
 * from `leftAt`. A loss nobody watched is as old as can be.
 */
export function nextConnectionLoss(
  previous: ConnectionLoss | null,
  now: Pick<ConnectionLoss, "connected" | "proof" | "leftAt"> & { readonly at: number },
): ConnectionLoss {
  const { at, ...next } = now;
  if (previous === null) return { ...next, since: now.connected ? null : 0 };
  const left = now.leftAt !== previous.leftAt ? now.leftAt : null;
  if (now.connected) {
    const proven = !previous.connected || now.proof !== previous.proof;
    return { ...next, since: left ?? (proven ? null : previous.since) };
  }
  return { ...next, since: previous.since ?? left ?? at };
}

interface RootAnswerInput {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly sentAtom: Atom.Writable<SentRootApproval | null>;
  readonly send: (
    answer: RootRequestAnswerInput["answer"],
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly phase: () => EnvironmentConnectionPhase | undefined;
  readonly resolve: M;
}

const reasonOf = (failure: unknown) =>
  typeof failure === "object" && failure !== null && "reason" in failure ? failure.reason : null;

/** Sends a signature, and keeps it only while sending it again makes sense. */
export async function approveRootRequest(
  input: RootAnswerInput & { readonly signature: string },
): Promise<string | null> {
  const { signature } = input;
  const set = (state: SentRootApproval["state"] | null) =>
    input.registry.set(input.sentAtom, state === null ? null : { signature, state });
  set("sending");
  const result = await input.send({ type: "approve", signature });
  if (result._tag === "Success") {
    set("accepted");
    return null;
  }
  const failure = squashAtomCommandFailure(result);
  const known = isAtomCommandInterrupted(result)
    ? null
    : knownRootRequestFailure(failure, input.phase(), input.resolve);
  if (known === null) set("unanswered");
  else set(reasonOf(failure) === "record_failed" ? "unrecorded" : null);
  return known;
}

/**
 * Says no, also after an approval that got no reply. The approval may have arrived first, so until
 * the machine accepts the no, the card still says that the command may have run. Returns what the
 * card has to say.
 */
export async function declineRootRequest(input: RootAnswerInput): Promise<string | null> {
  const { registry, sentAtom, resolve } = input;
  const approved = registry.get(sentAtom)?.state === "unanswered";
  registry.set(sentAtom, approved ? { signature: null, state: "unanswered" } : null);
  const result = await input.send({ type: "decline" });
  if (result._tag === "Success") {
    registry.set(sentAtom, null);
    return null;
  }
  if (isAtomCommandInterrupted(result)) return null;
  const failure = squashAtomCommandFailure(result);
  if (!approved) return rootRequestFailureMessage(failure, input.phase(), resolve);
  return reasonOf(failure) === "already_answered"
    ? resolve(msg("Your approval had already arrived. The command may have run."))
    : knownRootRequestFailure(failure, input.phase(), resolve);
}

const NO_COPY_ATOM = Atom.make<RootRequestSavedCopy | null>(null).pipe(
  Atom.withLabel("root-request:no-saved-copy"),
);

export function createRootRequestAtoms<E>(input: {
  readonly connectionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, E>>;
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  readonly threadStateAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadState>;
  /** When the app last went to the background. */
  readonly leftAtAtom?: Atom.Atom<number | null>;
}) {
  const lossAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ConnectionLoss => {
      const state = Option.getOrNull(
        AsyncResult.value(get(input.connectionStateAtom(environmentId))),
      );
      return nextConnectionLoss(Option.getOrNull(get.self<ConnectionLoss>()), {
        connected: state?.phase === "connected",
        proof: `${state?.generation}:${state?.confirmedResumes ?? 0}`,
        leftAt: input.leftAtAtom === undefined ? null : get(input.leftAtAtom),
        at: Date.now(),
      });
    }).pipe(
      // Watches on after the page closed, or it would time a loss from when the page opens again.
      Atom.setLazy(false),
      Atom.setIdleTTL(KEEP_MS),
      Atom.withLabel(`root-request:connection-loss:${environmentId}`),
    ),
  );
  const connectionGoneAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): boolean => {
      const loss = get(lossAtom(environmentId));
      if (loss.connected || loss.since === null) return false;
      const left = loss.since + ROOT_SETUP_TRUST_MS - Date.now();
      if (left <= 0) return true;
      const timer = setTimeout(() => get.setSelf(true), left);
      get.addFinalizer(() => clearTimeout(timer));
      return false;
    }).pipe(Atom.withLabel(`root-request:connection-gone:${environmentId}`)),
  );
  const savedCopyAtom = Atom.family((key: string) => {
    const ref = parseScopedThreadKey(key)!;
    return Atom.make((get): RootRequestSavedCopy | null => {
      const phase = get(input.connectionPhaseAtom(ref.environmentId));
      // The first attempt after a start mostly takes a moment.
      if (phase === "connected" || phase === "connecting") return null;
      const { status, data } = get(input.threadStateAtom(ref));
      if (status !== "cached" || Option.isNone(data)) return null;
      return {
        at: DateTime.formatIso(data.value.updatedAt),
        newestId: data.value.visibleTurnItems.findLast(({ item }) => item.type === "root_request")
          ?.item.id,
      };
    }).pipe(Atom.withLabel("root-request:saved-copy"));
  });
  /** In memory only: the signature is worth the command until the request ends. */
  const sentApprovalAtom = Atom.family((id: TurnItemId) =>
    Atom.make<SentRootApproval | null>(null).pipe(
      Atom.setIdleTTL(3 * KEEP_MS),
      Atom.withLabel(`root-request:sent-approval:${id}`),
    ),
  );
  return {
    connectionGoneAtom,
    /** An inherited item belongs to another thread, which this must not load. */
    savedCopyAtom: (
      ref: ScopedThreadRef,
      visibility: OrchestrationV2ProjectedTurnItem["visibility"],
    ) => (visibility === "local" ? savedCopyAtom(scopedThreadKey(ref)) : NO_COPY_ATOM),
    sentApprovalAtom,
  };
}
