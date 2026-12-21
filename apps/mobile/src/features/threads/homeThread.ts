import {
  homeChildrenAtom,
  homeThreadIds,
  resolveEffectiveHomeThreadId,
} from "@t3tools/client-runtime/cartridges";
import { useMemo } from "react";
import { useAtomValue } from "@effect/atom-react";
import { environmentThreadShells } from "../../state/threads";
import { resolveCloudPublicConfig } from "../cloud/publicConfig";

export function mobileHomeThreadId(preference: string | null | undefined) {
  return resolveEffectiveHomeThreadId(preference, resolveCloudPublicConfig().homeThread.threadId);
}

export function useHomeThread(preference: string | null | undefined) {
  const id = useMemo(() => mobileHomeThreadId(preference), [preference]);
  const shells = useAtomValue(
    useMemo(() => homeChildrenAtom(id, environmentThreadShells.quietThreadShellsAtom), [id]),
  );
  return useMemo(
    () => ({ anchoredThreadIds: homeThreadIds(id), homeThreadShells: shells }),
    [id, shells],
  );
}
