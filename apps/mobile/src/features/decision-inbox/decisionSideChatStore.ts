import {
  decisionSideChatKeyForItem,
  findDecisionSideChatForThread,
  isDecisionSideChatShellLive,
  removeDecisionSideChatLinkFromMap,
  setDecisionSideChatLinkInMap,
  updateDecisionSideChatContextInjectedInMap,
  type DecisionSideChatLink,
} from "@t3tools/client-runtime/cartridges";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { DecisionInboxItem, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadShells } from "../../state/threads";

/** Active decision-card side chats keyed by `(environmentId, decisionItemKey)`. */
const decisionSideChatsAtom = Atom.make<Readonly<Record<string, DecisionSideChatLink>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:decision-inbox-side-chats"),
);

const NO_THREAD_SHELL_ATOM = Atom.make(null);

export function setDecisionSideChatLink(link: DecisionSideChatLink): void {
  appAtomRegistry.set(
    decisionSideChatsAtom,
    setDecisionSideChatLinkInMap(appAtomRegistry.get(decisionSideChatsAtom), link),
  );
}

export function clearDecisionSideChatLink(environmentId: EnvironmentId, decisionKey: string): void {
  const current = appAtomRegistry.get(decisionSideChatsAtom);
  const next = removeDecisionSideChatLinkFromMap(current, environmentId, decisionKey);
  if (next !== current) appAtomRegistry.set(decisionSideChatsAtom, next);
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

export function getDecisionSideChatLinkForItem(
  environmentId: EnvironmentId,
  item: Pick<DecisionInboxItem, "project" | "itemId">,
): DecisionSideChatLink | null {
  return (
    appAtomRegistry.get(decisionSideChatsAtom)[decisionSideChatKeyForItem(environmentId, item)] ??
    null
  );
}

export function getDecisionSideChatByThread(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): DecisionSideChatLink | null {
  return findDecisionSideChatForThread(
    appAtomRegistry.get(decisionSideChatsAtom),
    environmentId,
    threadId,
  );
}

export function useActiveDecisionSideChatForItem(
  environmentId: EnvironmentId,
  item: Pick<DecisionInboxItem, "project" | "itemId">,
): DecisionSideChatLink | null {
  const links = useAtomValue(decisionSideChatsAtom);
  const link = links[decisionSideChatKeyForItem(environmentId, item)] ?? null;
  const shell = useAtomValue(
    link === null
      ? NO_THREAD_SHELL_ATOM
      : environmentThreadShells.threadShellAtom(scopeThreadRef(link.environmentId, link.threadId)),
  );
  return link !== null && isDecisionSideChatShellLive(shell) ? link : null;
}

export function useDecisionSideChatForThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): DecisionSideChatLink | null {
  const links = useAtomValue(decisionSideChatsAtom);
  const link =
    environmentId !== null && threadId !== null
      ? findDecisionSideChatForThread(links, environmentId, threadId)
      : null;
  const shell = useAtomValue(
    link === null
      ? NO_THREAD_SHELL_ATOM
      : environmentThreadShells.threadShellAtom(scopeThreadRef(link.environmentId, link.threadId)),
  );
  return link !== null && isDecisionSideChatShellLive(shell) ? link : null;
}
