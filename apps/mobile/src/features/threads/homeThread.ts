import {
  homeChildrenAtom,
  homeIdentityAtom,
  homeParentAtom,
  homeThreadIds,
  resolveEffectiveHomeThreadId,
  resolveHomeDisplayLabel,
} from "@t3tools/client-runtime/cartridges";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useMemo } from "react";

import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentThreadShells } from "../../state/threads";
import { resolveCloudPublicConfig } from "../cloud/publicConfig";

export function mobileHomeThreadId(preference: string | null | undefined) {
  return resolveEffectiveHomeThreadId(preference, resolveCloudPublicConfig().homeThread.threadId);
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

/** Names and opens Home; unlike `useHomeThread` it does not follow what Home is doing. */
export function useConfiguredHomeThread() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const preference = AsyncResult.isSuccess(preferences)
    ? preferences.value.homeThreadId
    : undefined;
  const visualConfig = useMemo(() => resolveCloudPublicConfig().homeThread, []);
  const id = useMemo(
    () => resolveEffectiveHomeThreadId(preference, visualConfig.threadId),
    [preference, visualConfig.threadId],
  );
  const homeParent = useAtomValue(
    useMemo(() => homeIdentityAtom(id, environmentThreadShells.quietThreadShellsAtom), [id]),
  );
  const homeLabel =
    homeParent !== null
      ? resolveHomeDisplayLabel(homeParent, visualConfig)
      : (visualConfig.label ?? null);
  return useMemo(
    () => ({
      configured: id !== null,
      homeThreadId: id,
      anchoredThreadIds: homeThreadIds(id),
      homeParent,
      homeLabel,
      visualConfig,
    }),
    [id, homeParent, homeLabel, visualConfig],
  );
}
