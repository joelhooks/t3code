import {
  groupDecisionInboxItems,
  homeThreadIds,
  matchesAnchoredThread,
  offersDecisionInbox,
} from "@t3tools/client-runtime/cartridges";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";

import { mobilePreferencesAtom } from "../../state/preferences";
import { resolveCloudPublicConfig } from "../cloud/publicConfig";
import { mobileHomeThreadId, resolveHomeDisplayLabel } from "../threads/homeThread";
import { homeThreadTabAtom, setHomeThreadTab, useDecisionInbox } from "./decisionInboxStore";

/** The inbox tab for `thread`, or null unless it is the Home thread of an environment with one. */
export function useHomeInbox(thread: EnvironmentThreadShell, enabled: boolean) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const focused = useIsFocused();
  const homeIds = AsyncResult.isSuccess(preferences)
    ? homeThreadIds(mobileHomeThreadId(preferences.value.homeThreadId))
    : null;
  const isHome = enabled && homeIds !== null && matchesAnchoredThread(thread, homeIds);
  const state = useDecisionInbox(isHome ? thread.environmentId : null, focused);
  const key = threadKey({ environmentId: thread.environmentId, threadId: thread.id });
  const tab = useAtomValue(homeThreadTabAtom(key));
  if (!isHome || !offersDecisionInbox({ response: state.value, error: state.error })) return null;
  return {
    state,
    tab,
    label: resolveHomeDisplayLabel(thread, resolveCloudPublicConfig().homeThread),
    nowCount: groupDecisionInboxItems(state.value?.items ?? []).now.length,
    selectTab: (next: typeof tab) => setHomeThreadTab(key, next),
  };
}
