import { ThreadId, type EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { arrayElementsEqual } from "../state/entities.ts";
import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import type { EnvironmentThreadShell } from "../state/models.ts";

export function resolveEffectiveHomeThreadId(
  preference: string | null | undefined,
  buildDefault: string | null | undefined,
): string | null {
  if (preference === null) return null;
  return preference?.trim() || buildDefault?.trim() || null;
}

export function homeThreadIds(id: string | null): ReadonlySet<string> | null {
  return id ? new Set([id]) : null;
}

export function matchesAnchoredThread(
  thread: { readonly id: string; readonly environmentId: EnvironmentId },
  anchoredIds: ReadonlySet<string>,
): boolean {
  return (
    anchoredIds.has(thread.id) ||
    anchoredIds.has(scopedThreadKey(scopeThreadRef(thread.environmentId, ThreadId.make(thread.id))))
  );
}

// Mobile navigation shells have already dropped children. Read the underlying
// shells only for a configured dock, keeping side chats in their own tabs.
export function homeThreadChildren(
  parent: EnvironmentThreadShell,
  shells: readonly EnvironmentThreadShell[],
) {
  return shells.filter((child) => {
    if (child.archivedAt !== null || child === parent || child.lineage.sideChat) return false;
    if (child.lineage.relationshipToParent === "subagent") {
      return (
        child.environmentId === parent.environmentId && child.lineage.parentThreadId === parent.id
      );
    }
    return (
      child.delegatedFrom?.environmentId === parent.environmentId &&
      child.delegatedFrom.threadId === parent.id
    );
  });
}

// A stream elsewhere must not wake a mobile list that has settled its rows.
export function homeChildrenAtom(
  id: string | null,
  shells: Atom.Atom<readonly EnvironmentThreadShell[]>,
) {
  return Atom.make((get): readonly EnvironmentThreadShell[] => {
    if (!id) return [];
    const all = get(shells);
    const ids = new Set([id]);
    return all
      .filter((thread) => matchesAnchoredThread(thread, ids))
      .flatMap((parent) => homeThreadChildren(parent, all));
  }).pipe(Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>));
}

export interface HomeThreadRow {
  readonly anchored?: boolean | undefined;
  readonly homeChild?: boolean | undefined;
}

export function homeThreadRows(
  parents: readonly EnvironmentThreadShell[],
  shells: readonly EnvironmentThreadShell[] = [],
) {
  const card = { pinned: false, snoozed: false, wokeAt: null, isLast: false };
  return parents.flatMap((thread) => [
    { ...card, thread, variant: "card" as const, anchored: true },
    ...homeThreadChildren(thread, shells).map((child) => ({
      ...card,
      thread: child,
      variant: "slim" as const,
      homeChild: true,
    })),
  ]);
}
