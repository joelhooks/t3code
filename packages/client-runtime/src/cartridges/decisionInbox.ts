import {
  DecisionInboxListResponse,
  type DecisionInboxAnswerRequest,
  type DecisionInboxDeferRequest,
  type DecisionInboxItem,
  type DecisionInboxUrgency,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  decisionInboxBucket,
  decisionSpecificsBytes,
  hashDecisionSpecifics,
} from "@t3tools/shared/decisionInbox";
import { truncate } from "@t3tools/shared/String";
import * as Schema from "effect/Schema";
import * as Hex from "effect/encoding/Hex";
import type { HttpClient } from "effect/http";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { executeConnectedEnvironmentHttpRequest } from "../state/environmentHttpAuth.ts";
import { createEnvironmentCommand } from "../state/runtime.ts";

export { formatDecisionAnswerText } from "@t3tools/shared/decisionInbox";

// The server gives a configured command 15 seconds per run, and a mutation reads the inbox first.
const LIST_REQUEST_TIMEOUT_MS = 20_000;
const MUTATION_REQUEST_TIMEOUT_MS = 35_000;
const CACHE_MAX_AGE_MS = 30 * 60_000;
const PROMPT_BODY_MAX_CHARS = 2_000;

export async function computeDecisionSpecificsHash(specifics: string): Promise<string | null> {
  const bytes = decisionSpecificsBytes(specifics);
  if (bytes === null) return null;
  // React Native and pages served over plain HTTP have no `crypto.subtle`.
  const subtle = globalThis.crypto?.subtle as SubtleCrypto | undefined;
  if (subtle === undefined) return hashDecisionSpecifics(specifics);
  return Hex.encode(new Uint8Array(await subtle.digest("SHA-256", bytes)));
}

function timeOr(iso: string | undefined, fallback: number): number {
  const time = iso === undefined ? Number.NaN : Date.parse(iso);
  return Number.isFinite(time) ? time : fallback;
}

function compareWaiting(left: DecisionInboxItem, right: DecisionInboxItem): number {
  const leftDue = timeOr(left.dueBy, Number.MAX_SAFE_INTEGER);
  const rightDue = timeOr(right.dueBy, Number.MAX_SAFE_INTEGER);
  return leftDue - rightDue || timeOr(left.createdAt, 0) - timeOr(right.createdAt, 0);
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
  groups.now.sort(compareWaiting);
  groups.today.sort(compareWaiting);
  groups.later.sort(compareWaiting);
  return groups;
}

function reversibleFact(reversible: DecisionInboxItem["reversible"]): string[] {
  if (reversible === undefined) return [];
  const why = reversible.why ? `, ${reversible.why}` : "";
  return [`Reversible: ${reversible.value ? "yes" : "no"}${why}`];
}

export function formatAskHomeDecisionPrompt(item: DecisionInboxItem): string {
  const facts = [
    `Item: ${item.itemId} (${item.project})`,
    `Kind: ${item.kind}, ${item.urgency}${item.dueBy ? `, due ${item.dueBy}` : ""}`,
    ...(item.why ? [`Why: ${item.why}`] : []),
    ...(item.stakes ? [`Stakes: ${item.stakes}`] : []),
    ...reversibleFact(item.reversible),
    ...(item.assumes?.length ? [`Assumes: ${item.assumes.join("; ")}`] : []),
    ...(item.refs.length > 0 ? [`Refs: ${item.refs.join(", ")}`] : []),
  ];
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

export function parseCachedDecisionInbox(
  raw: string | null | undefined,
  nowMs: number,
): DecisionInboxListResponse | null {
  if (!raw) return null;
  try {
    const { cachedAt, response } = decodeCachedDecisionInbox(raw);
    return nowMs - cachedAt > CACHE_MAX_AGE_MS ? null : response;
  } catch {
    return null;
  }
}

/** Null when the environment has no inbox, so callers drop what they stored. */
export function serializeCachedDecisionInbox(
  response: DecisionInboxListResponse,
  nowMs: number,
): string | null {
  if (response.source === null) return null;
  return encodeCachedDecisionInbox({ cachedAt: nowMs, response });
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
  };
}
