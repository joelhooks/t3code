import {
  DecisionInboxListResponse,
  type DecisionInboxAnswerRequest,
  type DecisionInboxChoice,
  type DecisionInboxDeferRequest,
  type DecisionInboxItem,
  type DecisionInboxSleepRequest,
  type DecisionInboxUndoRequest,
  type DecisionInboxUrgency,
} from "@t3tools/contracts/decisionInbox";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as HttpClient from "effect/http/HttpClient";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import {
  compareWaitingDecisions,
  decisionChoicesBytes,
  decisionContentBytes,
  decisionInboxBucket,
  decisionSpecificsBytes,
  hashDecisionChoices,
  hashDecisionContent,
  hashDecisionSpecifics,
  type DecisionContentDigestInput,
} from "@t3tools/shared/decisionInbox";
import { truncate } from "@t3tools/shared/String";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Hex from "effect/encoding/Hex";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { executeConnectedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";
import { createEnvironmentCommand, squashAtomCommandFailure } from "../state/runtime.ts";

export { formatDecisionAnswerText } from "@t3tools/shared/decisionInbox";

// The server gives a configured command 15 seconds per run, and a mutation reads the inbox first.
const LIST_REQUEST_TIMEOUT_MS = 20_000;
const MUTATION_REQUEST_TIMEOUT_MS = 35_000;
const CACHE_MAX_AGE_MS = 30 * 60_000;
const PROMPT_BODY_MAX_CHARS = 2_000;
const SIDE_CHAT_TITLE_MAX_CHARS = 60;

export function formatDecisionSideChatTitle(item: Pick<DecisionInboxItem, "title">): string {
  const normalized = item.title.replace(/\s+/gu, " ").trim();
  // oxlint-disable-next-line t3code/no-untranslated-copy -- stored on the server as the thread title, shared by every viewer
  if (normalized.length === 0) return "Decision";
  return normalized.length <= SIDE_CHAT_TITLE_MAX_CHARS
    ? normalized
    : truncate(normalized, SIDE_CHAT_TITLE_MAX_CHARS - 3);
}

export async function computeDecisionSpecificsHash(specifics: string): Promise<string | null> {
  const bytes = decisionSpecificsBytes(specifics);
  if (bytes === null) return null;
  // React Native and pages served over plain HTTP have no `crypto.subtle`.
  const subtle = globalThis.crypto?.subtle as SubtleCrypto | undefined;
  if (subtle === undefined) return hashDecisionSpecifics(specifics);
  return Hex.encode(new Uint8Array(await subtle.digest("SHA-256", bytes)));
}

export async function computeDecisionChoicesHash(
  choices: ReadonlyArray<DecisionInboxChoice>,
): Promise<string> {
  const bytes = decisionChoicesBytes(choices);
  // React Native and pages served over plain HTTP have no `crypto.subtle`.
  const subtle = globalThis.crypto?.subtle as SubtleCrypto | undefined;
  if (subtle === undefined) return hashDecisionChoices(choices);
  return Hex.encode(new Uint8Array(await subtle.digest("SHA-256", bytes)));
}

export async function computeDecisionContentDigest(
  item: DecisionContentDigestInput,
): Promise<string> {
  const bytes = decisionContentBytes(item);
  // React Native and pages served over plain HTTP have no `crypto.subtle`.
  const subtle = globalThis.crypto?.subtle as SubtleCrypto | undefined;
  if (subtle === undefined) return hashDecisionContent(item);
  return Hex.encode(new Uint8Array(await subtle.digest("SHA-256", bytes)));
}

/** Waiting items, soonest due then oldest first. Deferred items sit in `later`; closed ones drop out. */
export function groupDecisionInboxItems(
  items: ReadonlyArray<DecisionInboxItem>,
): Record<DecisionInboxUrgency, DecisionInboxItem[]> {
  const groups: Record<DecisionInboxUrgency, DecisionInboxItem[]> = {
    now: [],
    today: [],
    later: [],
  };
  for (const item of items) {
    const bucket = decisionInboxBucket(item);
    if (bucket !== null) groups[bucket].push(item);
  }
  groups.now.sort(compareWaitingDecisions);
  groups.today.sort(compareWaitingDecisions);
  groups.later.sort(compareWaitingDecisions);
  return groups;
}

function reversibleFact(reversible: DecisionInboxItem["reversible"]): string[] {
  if (reversible === undefined) return [];
  const why = reversible.why ? `, ${reversible.why}` : "";
  return [`Reversible: ${reversible.value ? "yes" : "no"}${why}`];
}

export function formatAskHomeDecisionPrompt(item: DecisionInboxItem): string {
  const desk = item.desk?.trim();
  const statusSummary = item.statusSummary?.trim();
  const facts = [
    `Item: ${item.itemId} (${item.project})`,
    ...(desk ? [`Desk: ${desk}`] : []),
    `Kind: ${item.kind}, ${item.urgency}${item.dueBy ? `, due ${item.dueBy}` : ""}`,
    ...(statusSummary ? [`Status: ${statusSummary}`] : []),
    ...(item.why ? [`Why: ${item.why}`] : []),
    ...(item.stakes ? [`Stakes: ${item.stakes}`] : []),
    ...reversibleFact(item.reversible),
    ...(item.assumes?.length ? [`Assumes: ${item.assumes.join("; ")}`] : []),
    ...(item.refs.length > 0 ? [`Refs: ${item.refs.join(", ")}`] : []),
  ];
  const factRows =
    item.facts && item.facts.length > 0
      ? [`Facts:\n${item.facts.map((fact) => `- ${fact.k}: ${fact.v}`).join("\n")}`]
      : [];
  const choices = item.choices.map((choice) => {
    const options = choice.options.map((option) => {
      const recommended = option.id === choice.suggest ? " (recommended)" : "";
      return `- ${option.label}${recommended}${option.outcome ? `: ${option.outcome}` : ""}`;
    });
    return [`${choice.label}:`, ...options].join("\n");
  });
  const rows = item.rows
    ? [`${item.rows.label}:\n${item.rows.items.map((row) => `- ${row.label}`).join("\n")}`]
    : [];
  return [
    "Help me think through this decision. Don't answer it or act on it for me.",
    `## ${item.title.replace(/\s+/gu, " ").trim()}`,
    facts.join("\n"),
    ...factRows,
    ...(item.body.trim() ? [truncate(item.body, PROMPT_BODY_MAX_CHARS)] : []),
    ...choices,
    ...rows,
    ...(item.guard ? [`Exact ${item.guard.class} specifics:\n${item.guard.specifics}`] : []),
  ].join("\n\n");
}

const CachedDecisionInbox = Schema.fromJsonString(
  Schema.Struct({ cachedAt: Schema.Number, response: DecisionInboxListResponse }),
);
const decodeCachedDecisionInbox = Schema.decodeUnknownSync(CachedDecisionInbox);
const encodeCachedDecisionInbox = Schema.encodeSync(CachedDecisionInbox);

export function withDecisionItems(
  response: DecisionInboxListResponse,
  items: ReadonlyArray<DecisionInboxItem>,
): DecisionInboxListResponse {
  const groups = groupDecisionInboxItems(items);
  const now = groups.now.length;
  const today = groups.today.length;
  const later = groups.later.length;
  return {
    source: response.source,
    observedAt: response.observedAt,
    ...(response.seed === undefined ? {} : { seed: response.seed }),
    items,
    counts: { now, today, later, total: now + today + later },
  };
}

function stripGuardedDecisionItems(response: DecisionInboxListResponse): DecisionInboxListResponse {
  return withDecisionItems(
    response,
    response.items.filter((item) => item.guard === undefined),
  );
}

export function parseCachedDecisionInbox(
  raw: string | null | undefined,
  nowMs: number,
): DecisionInboxListResponse | null {
  if (!raw) return null;
  try {
    const { cachedAt, response } = decodeCachedDecisionInbox(raw);
    return cachedAt > nowMs || nowMs - cachedAt > CACHE_MAX_AGE_MS
      ? null
      : stripGuardedDecisionItems(response);
  } catch {
    return null;
  }
}

/** Null when the environment has no inbox, so callers drop what they stored. Never caches guarded items. */
export function serializeCachedDecisionInbox(
  response: DecisionInboxListResponse,
  nowMs: number,
): string | null {
  if (response.source === null) return null;
  return encodeCachedDecisionInbox({
    cachedAt: nowMs,
    response: stripGuardedDecisionItems(response),
  });
}

/** Older servers without `decisionInbox.subscribe` reject the RPC with an unknown-tag defect. */
export function isUnsupportedDecisionInboxStreamCause(cause: Cause.Cause<unknown>): boolean {
  return cause.reasons.some((reason) => {
    if (!Cause.isDieReason(reason)) return false;
    const defect = reason.defect;
    const message = Predicate.hasProperty(defect, "message") ? defect.message : defect;
    return typeof message === "string" && message.startsWith("Unknown request tag");
  });
}

export type DecisionInboxLiveState =
  | { readonly status: "pending" }
  | { readonly status: "live"; readonly response: DecisionInboxListResponse }
  | { readonly status: "unsupported" }
  | {
      readonly status: "error";
      readonly error: unknown;
      readonly previousResponse: DecisionInboxListResponse | null;
    };

export function resolveDecisionInboxLiveState(
  result: AsyncResult.AsyncResult<DecisionInboxListResponse, unknown>,
): DecisionInboxLiveState {
  if (AsyncResult.isSuccess(result)) {
    return { status: "live", response: result.value };
  }
  if (AsyncResult.isFailure(result)) {
    if (isUnsupportedDecisionInboxStreamCause(result.cause)) {
      return { status: "unsupported" };
    }
    return {
      status: "error",
      error: squashAtomCommandFailure(result),
      previousResponse: Option.getOrNull(result.previousSuccess)?.value ?? null,
    };
  }
  return { status: "pending" };
}

export function mergeDecisionInboxState(input: {
  readonly live: DecisionInboxLiveState;
  readonly polled: { readonly value: DecisionInboxListResponse | null; readonly error: unknown };
  readonly cached: DecisionInboxListResponse | null;
}): {
  readonly value: DecisionInboxListResponse | null;
  readonly error: unknown;
  readonly liveLoaded: boolean;
  readonly shouldPoll: boolean;
} {
  switch (input.live.status) {
    case "live":
      return {
        value: input.live.response,
        error: null,
        liveLoaded: true,
        shouldPoll: false,
      };
    case "unsupported": {
      const liveLoaded = input.polled.value !== null || input.polled.error !== null;
      return {
        value: input.polled.value ?? input.cached,
        error: input.polled.error,
        liveLoaded,
        shouldPoll: true,
      };
    }
    case "error":
      return {
        value: input.live.previousResponse ?? input.polled.value ?? input.cached,
        error: input.live.error,
        liveLoaded: true,
        shouldPoll: false,
      };
    case "pending": {
      const liveLoaded = input.polled.value !== null || input.polled.error !== null;
      return {
        value: input.polled.value ?? input.cached,
        error: input.polled.error,
        liveLoaded,
        shouldPoll: false,
      };
    }
  }
}

const oncePerRequest = {
  mode: "singleFlight" as const,
  key: (target: { readonly environmentId: EnvironmentId; readonly input: unknown }) =>
    JSON.stringify([target.environmentId, target.input]),
};

export function createDecisionInboxEnvironmentCommands<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  return {
    list: createEnvironmentCommand(runtime, {
      label: "environment-data:server:decision-inbox:list",
      execute: () =>
        executeConnectedEnvironmentHttpRequest({
          group: "decisionInbox",
          method: "GET",
          url: (urls) => urls.list(),
          timeoutMs: LIST_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) => client.list({ headers }),
        }),
    }),
    answer: createEnvironmentCommand(runtime, {
      label: "environment-data:server:decision-inbox:answer",
      concurrency: oncePerRequest,
      execute: (payload: DecisionInboxAnswerRequest) =>
        executeConnectedEnvironmentHttpRequest({
          group: "decisionInbox",
          method: "POST",
          url: (urls) => urls.answer(),
          timeoutMs: MUTATION_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) => client.answer({ headers, payload }),
        }),
    }),
    defer: createEnvironmentCommand(runtime, {
      label: "environment-data:server:decision-inbox:defer",
      concurrency: oncePerRequest,
      execute: (payload: DecisionInboxDeferRequest) =>
        executeConnectedEnvironmentHttpRequest({
          group: "decisionInbox",
          method: "POST",
          url: (urls) => urls.defer(),
          timeoutMs: MUTATION_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) => client.defer({ headers, payload }),
        }),
    }),
    undo: createEnvironmentCommand(runtime, {
      label: "environment-data:server:decision-inbox:undo",
      concurrency: oncePerRequest,
      execute: (payload: DecisionInboxUndoRequest) =>
        executeConnectedEnvironmentHttpRequest({
          group: "decisionInbox",
          method: "POST",
          url: (urls) => urls.undo(),
          timeoutMs: MUTATION_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) => client.undo({ headers, payload }),
        }),
    }),
    sleep: createEnvironmentCommand(runtime, {
      label: "environment-data:server:decision-inbox:sleep",
      concurrency: oncePerRequest,
      execute: (payload: DecisionInboxSleepRequest) =>
        executeConnectedEnvironmentHttpRequest({
          group: "decisionInbox",
          method: "POST",
          url: (urls) => urls.sleep(),
          timeoutMs: MUTATION_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) => client.sleep({ headers, payload }),
        }),
    }),
  };
}
