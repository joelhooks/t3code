import type { createPowerSession, UiControlId } from "@t3tools/client-runtime/cartridges";
import type { DeviceType } from "../../lib/device-type";
import type { NavigationTab } from "../layout/workspace/navigation-tab-order";

// Keep UI handlers independent of the reporter's native modules and connection subscriptions.
let current: ReturnType<typeof createPowerSession> | undefined;
let screen: DeviceType | undefined;
let pending:
  | {
      key: string;
      environmentId: string | undefined;
      threadId: string | undefined;
      requestId: string | undefined;
    }
  | undefined;

export function setUiSession(session: typeof current) {
  pending = undefined;
  current = session;
  if (screen) current?.screen(screen);
}

export function setUiScreen(next: DeviceType) {
  screen = next;
  current?.screen(next);
}

export function tap(id: UiControlId) {
  current?.tap(id);
}

export function tapTab(tab: NavigationTab | "settings", origin = "user") {
  if (origin !== "user" || tab === "workflows") return;
  tap(tab === "pullRequests" ? "tabs.pulls" : `tabs.${tab}`);
}

type ChatParams = ReactNavigation.RootParamList["Thread"];

// Keep just the expected destination until the router commits. A draft can contain a prompt.
export function openingInboxChat(key: string, params: ChatParams) {
  if (!current) return;
  pending = {
    key,
    environmentId: params?.environmentId,
    threadId: params?.threadId,
    requestId: params?.draft?.requestId,
  };
}

export function checkInboxChat(route: {
  readonly name: string;
  readonly params?: object | undefined;
}) {
  if (!pending || route.name !== "Thread") return;
  const target = pending;
  pending = undefined;
  const params = route.params as ChatParams | undefined;
  const matches =
    target.requestId !== undefined
      ? target.requestId === params?.draft?.requestId
      : target.threadId !== undefined &&
        target.threadId === params?.threadId &&
        target.environmentId === params.environmentId;
  if (matches) current?.inboxChat(target.key);
}

export function inboxVisible() {
  pending = undefined;
  current?.inboxVisible();
}

export function inboxAnswered(key: string) {
  current?.inboxAnswered(key);
}
