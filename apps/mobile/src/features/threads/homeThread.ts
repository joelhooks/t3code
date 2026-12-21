import {
  homeChildrenAtom,
  homeParentAtom,
  homeThreadIds,
  matchesAnchoredThread,
  resolveEffectiveHomeThreadId,
  type HomeThreadVisualConfig,
} from "@t3tools/client-runtime/cartridges";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useAtomValue } from "@effect/atom-react";
import { useMemo } from "react";

import { environmentThreadShells } from "../../state/threads";
import { resolveCloudPublicConfig } from "../cloud/publicConfig";

export function mobileHomeThreadId(preference: string | null | undefined) {
  return resolveEffectiveHomeThreadId(preference, resolveCloudPublicConfig().homeThread.threadId);
}

export function resolveHomeDisplayLabel(
  parent: Pick<EnvironmentThreadShell, "id" | "environmentId" | "title">,
  visualConfig: HomeThreadVisualConfig,
): string {
  if (
    visualConfig.label &&
    visualConfig.threadId &&
    matchesAnchoredThread(parent, new Set([visualConfig.threadId]))
  ) {
    return visualConfig.label;
  }
  return parent.title;
}

export function useHomeThread(preference: string | null | undefined) {
  const visualConfig = useMemo(() => resolveCloudPublicConfig().homeThread, []);
  const id = useMemo(
    () => resolveEffectiveHomeThreadId(preference, visualConfig.threadId),
    [preference, visualConfig.threadId],
  );
  const homeParent = useAtomValue(
    useMemo(() => homeParentAtom(id, environmentThreadShells.quietThreadShellsAtom), [id]),
  );
  const shells = useAtomValue(
    useMemo(() => homeChildrenAtom(id, environmentThreadShells.quietThreadShellsAtom), [id]),
  );
  return useMemo(
    () => ({
      homeThreadId: id,
      anchoredThreadIds: homeThreadIds(id),
      homeParent,
      homeThreadShells: shells,
      visualConfig,
    }),
    [id, homeParent, shells, visualConfig],
  );
}
