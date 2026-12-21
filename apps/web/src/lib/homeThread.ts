import { homeThreadIds, resolveEffectiveHomeThreadId } from "@t3tools/client-runtime/cartridges";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import {
  buildSidebarThreadMenuItems,
  type SidebarThreadMenuState,
} from "../components/threadActionMenu.logic";
import type { MessageResolver } from "../i18n/messages";
import { readLocalStorageValue, useLocalStorage } from "../hooks/useLocalStorage";
import { ratcodeConfig } from "./ratcodeConfig";

// The local-storage helper removes bare null values. A nested null disables a build default.
const preference = Schema.Struct({ homeThreadId: Schema.optional(Schema.NullOr(Schema.String)) });
const key = "t3code:sidebar:home-thread";

export function readHomeThreadId() {
  const value = readLocalStorageValue(key, {}, preference);
  return resolveEffectiveHomeThreadId(value.homeThreadId, ratcodeConfig().homeThreadId);
}

export function useHomeThread() {
  const [value, setValue] = useLocalStorage(key, {}, preference);
  const id = resolveEffectiveHomeThreadId(value.homeThreadId, ratcodeConfig().homeThreadId);
  return {
    anchoredThreadIds: homeThreadIds(id),
    setHomeThread: (homeThreadId: string | null) => setValue({ homeThreadId }),
  };
}

export function homeThreadMenu(
  state: SidebarThreadMenuState,
  resolve: MessageResolver,
  isHome: boolean,
) {
  return [
    {
      id: "home-thread" as const,
      label: resolve(isHome ? msg("Remove Home thread") : msg("Set as Home thread")),
    },
    ...buildSidebarThreadMenuItems(state, resolve),
  ];
}
