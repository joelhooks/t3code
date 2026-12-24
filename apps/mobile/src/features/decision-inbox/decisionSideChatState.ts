import {
  decisionItemKey,
  findDecisionSideChatForThread,
  resolveDecisionSideChatLink,
  updateDecisionSideChatContextInjectedInMap,
  type DecisionSideChatLink,
  type DecisionSideChatRecord,
} from "@t3tools/client-runtime/cartridges";
import type { DecisionInboxItem } from "@t3tools/contracts/decisionInbox";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../state/atom-registry";

/** Active decision-card side chats keyed by `(environmentId, decisionItemKey)`. */
export const decisionSideChatsAtom = Atom.make<Readonly<Record<string, DecisionSideChatRecord>>>(
  {},
).pipe(Atom.keepAlive, Atom.withLabel("mobile:decision-inbox-side-chats"));

export const liveDecisionItemsByEnvironment = new Map<
  EnvironmentId,
  ReadonlyArray<DecisionInboxItem>
>();

export function findLiveDecisionItemForKey(
  environmentId: EnvironmentId,
  decisionKey: string,
): DecisionInboxItem | null {
  const items = liveDecisionItemsByEnvironment.get(environmentId);
  if (items === undefined) return null;
  return items.find((item) => decisionItemKey(item) === decisionKey) ?? null;
}

export function markDecisionSideChatContextInjected(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  contextInjected: boolean,
): void {
  const current = appAtomRegistry.get(decisionSideChatsAtom);
  const next = updateDecisionSideChatContextInjectedInMap(
    current,
    environmentId,
    threadId,
    contextInjected,
  );
  if (next !== current) appAtomRegistry.set(decisionSideChatsAtom, next);
}

/** Reads an already-hydrated decision side-chat link without pulling Expo persistence into Node tests. */
export function getLoadedDecisionSideChatByThread(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): DecisionSideChatLink | null {
  const record = findDecisionSideChatForThread(
    appAtomRegistry.get(decisionSideChatsAtom),
    environmentId,
    threadId,
  );
  if (record === null) return null;
  return resolveDecisionSideChatLink(
    record,
    record.item === null
      ? findLiveDecisionItemForKey(record.environmentId, record.decisionKey)
      : null,
  );
}
