import type {
  DecisionInboxItem,
  EnvironmentId,
  OrchestrationMessageContext,
  ThreadId,
  UnknownContextRecord,
} from "@t3tools/contracts";
import {
  formatComposerContextReference,
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";

import { formatAskHomeDecisionPrompt } from "./decisionInbox.ts";
import { decisionItemKey } from "./decisionInboxAnswer.ts";

export const DECISION_CONTEXT_KIND = "decision";

export interface DecisionSideChatLink {
  readonly environmentId: EnvironmentId;
  readonly decisionKey: string;
  readonly threadId: ThreadId;
  readonly item: DecisionInboxItem;
  readonly contextInjected: boolean;
  readonly createdAt: string;
}

export interface DecisionSideChatShellStatus {
  readonly archivedAt: string | null;
  readonly deletedAt?: string | null | undefined;
}

function decisionSideChatStorageKey(environmentId: EnvironmentId, decisionKey: string): string {
  return `${environmentId}:${decisionKey}`;
}

export function decisionSideChatKeyForItem(
  environmentId: EnvironmentId,
  item: Pick<DecisionInboxItem, "project" | "itemId">,
): string {
  return decisionSideChatStorageKey(environmentId, decisionItemKey(item));
}

export function isDecisionSideChatShellLive(
  shell: DecisionSideChatShellStatus | null | undefined,
): boolean {
  return shell != null && shell.archivedAt === null && shell.deletedAt == null;
}

export function findDecisionSideChatForThread(
  links: Readonly<Record<string, DecisionSideChatLink>>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): DecisionSideChatLink | null {
  for (const link of Object.values(links)) {
    if (link.environmentId === environmentId && link.threadId === threadId) {
      return link;
    }
  }
  return null;
}

export function reconcileDecisionSideChatLinks(
  links: Readonly<Record<string, DecisionSideChatLink>>,
  readShell: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => DecisionSideChatShellStatus | null | undefined,
): Readonly<Record<string, DecisionSideChatLink>> {
  let changed = false;
  const next: Record<string, DecisionSideChatLink> = {};
  for (const [key, link] of Object.entries(links)) {
    if (isDecisionSideChatShellLive(readShell(link.environmentId, link.threadId))) {
      next[key] = link;
    } else {
      changed = true;
    }
  }
  return changed ? next : links;
}

export function setDecisionSideChatLinkInMap(
  links: Readonly<Record<string, DecisionSideChatLink>>,
  link: DecisionSideChatLink,
): Readonly<Record<string, DecisionSideChatLink>> {
  const key = decisionSideChatStorageKey(link.environmentId, link.decisionKey);
  const next: Record<string, DecisionSideChatLink> = {};
  for (const [existingKey, existing] of Object.entries(links)) {
    // Keep a 1:1 link per thread and per (environment, decision).
    if (
      existingKey === key ||
      (existing.environmentId === link.environmentId && existing.threadId === link.threadId)
    ) {
      continue;
    }
    next[existingKey] = existing;
  }
  next[key] = link;
  return next;
}

export function removeDecisionSideChatLinkFromMap(
  links: Readonly<Record<string, DecisionSideChatLink>>,
  environmentId: EnvironmentId,
  decisionKey: string,
): Readonly<Record<string, DecisionSideChatLink>> {
  const key = decisionSideChatStorageKey(environmentId, decisionKey);
  if (!(key in links)) return links;
  const { [key]: _removed, ...rest } = links;
  return rest;
}

export function removeDecisionSideChatByThreadFromMap(
  links: Readonly<Record<string, DecisionSideChatLink>>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): Readonly<Record<string, DecisionSideChatLink>> {
  let changed = false;
  const next: Record<string, DecisionSideChatLink> = {};
  for (const [key, link] of Object.entries(links)) {
    if (link.environmentId === environmentId && link.threadId === threadId) {
      changed = true;
      continue;
    }
    next[key] = link;
  }
  return changed ? next : links;
}

export function updateDecisionSideChatContextInjectedInMap(
  links: Readonly<Record<string, DecisionSideChatLink>>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  contextInjected: boolean,
): Readonly<Record<string, DecisionSideChatLink>> {
  let changed = false;
  const next: Record<string, DecisionSideChatLink> = {};
  for (const [key, link] of Object.entries(links)) {
    if (
      link.environmentId === environmentId &&
      link.threadId === threadId &&
      link.contextInjected !== contextInjected
    ) {
      next[key] = { ...link, contextInjected };
      changed = true;
    } else {
      next[key] = link;
    }
  }
  return changed ? next : links;
}

export function shouldAttachDecisionSideChatContext(input: {
  readonly link: DecisionSideChatLink | null;
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
  readonly hasStarted: boolean;
}): boolean {
  if (input.link === null || input.link.contextInjected || input.hasStarted) return false;
  return !isSlashCommand({ text: input.text, attachments: input.attachments ?? [] });
}

function decisionContextRecord(item: DecisionInboxItem): UnknownContextRecord {
  const desk = item.desk?.trim();
  const label = sanitizeComposerContextLabel(item.title, DECISION_CONTEXT_KIND);
  return {
    version: 1,
    kind: DECISION_CONTEXT_KIND,
    contextId: toKindScopedComposerContextId(
      DECISION_CONTEXT_KIND,
      `${item.project}:${item.itemId}`,
    ),
    label,
    payload: {
      itemId: item.itemId,
      project: item.project,
      title: item.title,
      ...(desk ? { desk } : {}),
      prompt: formatAskHomeDecisionPrompt(item),
    },
  };
}

/**
 * Attaches the decision's structured context as a wire-compatible `UnknownContextRecord` so any
 * server projects it into `<t3-context>` for the provider while clients keep the user bubble clean.
 */
export function buildDecisionSideChatMessagePayload(input: {
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly item: DecisionInboxItem;
}): {
  readonly text: string;
  readonly context: OrchestrationMessageContext;
} {
  const record = decisionContextRecord(input.item);
  const reference = formatComposerContextReference({
    kind: record.kind,
    contextId: record.contextId,
    label: record.label,
  });
  const existingRecords = (input.context?.records ?? []).filter(
    (candidate) => candidate.contextId !== record.contextId,
  );
  const context: OrchestrationMessageContext = {
    ...(input.context ?? { version: 1 as const }),
    version: 1,
    records: [...existingRecords, record],
  };
  const trimmed = input.text.trimEnd();
  const text = trimmed.length > 0 ? `${trimmed}\n\n${reference}` : reference;
  return { text, context };
}
