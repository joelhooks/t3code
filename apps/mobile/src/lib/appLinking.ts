import type { NavigationState, PartialState } from "@react-navigation/native";
import { requestThreadDeepLinkJump } from "@t3tools/client-runtime/thread-message-jump";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { scopedThreadKey } from "./scopedEntities";
import {
  formatDeepLinkTarget,
  normalizeUniversalLinkHost,
  parseDeepLinkTarget,
} from "@t3tools/client-runtime/deep-links";

/** Returns `https://<host>` when a valid Universal Link host is configured, else null. */
export function resolveUniversalLinkPrefix(host: string | undefined): string | null {
  const normalized = normalizeUniversalLinkHost(host);
  return normalized === null ? null : `https://${normalized}`;
}

/** Builds React Navigation linking prefixes, appending the optional configured Universal Link host. */
export function buildAppLinkingPrefixes(input: {
  readonly expoPrefix: string;
  readonly hostedAppUrl: string;
  readonly universalLinkHost?: string | undefined;
}): string[] {
  const prefixes = [
    input.expoPrefix,
    "t3code://",
    "t3code-dev://",
    "t3code-preview://",
    input.hostedAppUrl,
  ];
  const universalPrefix = resolveUniversalLinkPrefix(input.universalLinkHost);
  if (universalPrefix !== null && !prefixes.includes(universalPrefix)) {
    prefixes.push(universalPrefix);
  }
  return prefixes;
}

const SHORT_LINK_URL_PATTERN = /^[Hh][Tt][Tt][Pp][Ss]:\/\/([^/?#@:]+)\/l\/([A-Za-z0-9_-]{4,32})$/;
const DEFAULT_SHORT_LINK_TIMEOUT_MS = 4_000;

function parseShortUniversalLink(
  url: string,
  universalLinkHost: string | undefined,
): { readonly host: string; readonly code: string } | null {
  const normalizedHost = normalizeUniversalLinkHost(universalLinkHost);
  if (normalizedHost === null) return null;

  const match = SHORT_LINK_URL_PATTERN.exec(url);
  if (match === null) return null;
  const host = match[1]?.toLowerCase();
  const code = match[2];
  if (host !== normalizedHost || code === undefined) return null;

  return { host: normalizedHost, code };
}

/** Returns true when `url` is a short Universal Link (`https://<host>/l/<code>`) for the configured host. */
export function isShortUniversalLink(url: string, universalLinkHost: string | undefined): boolean {
  return parseShortUniversalLink(url, universalLinkHost) !== null;
}

/** Resolves a short Universal Link (`https://<host>/l/<code>`) into its canonical Universal Link target. */
export async function resolveShortUniversalLink(
  url: string,
  options: {
    readonly universalLinkHost?: string | undefined;
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
  },
): Promise<string> {
  const matched = parseShortUniversalLink(url, options.universalLinkHost);
  if (matched === null) return url;

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return url;

  const timeoutMs = options.timeoutMs ?? DEFAULT_SHORT_LINK_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Short universal link resolution timed out."));
    }, timeoutMs);
  });

  const resolveTask = async (): Promise<string> => {
    const response = await fetchImpl(`https://${matched.host}/l/${matched.code}?format=json`, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) return url;

    const data: unknown = await response.json();
    if (typeof data !== "object" || data === null || !("target" in data)) {
      return url;
    }
    const { target } = data as { readonly target?: unknown };
    if (typeof target !== "string" || !target.startsWith("/") || target.startsWith("//")) {
      return url;
    }

    const parsed = parseDeepLinkTarget(target, { strictQuery: true });
    if (parsed === null) return url;

    return `https://${matched.host}${formatDeepLinkTarget(parsed)}`;
  };

  try {
    return await Promise.race([resolveTask(), timeoutPromise]);
  } catch {
    return url;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The Expo dev client launches the app via
 * <scheme>://expo-development-client/?url=<packager> — that URL addresses
 * the launcher, not app navigation. Without this filter it falls through
 * to the NotFound wildcard route on every dev launch.
 */
export function shouldHandleAppLink(url: string, cloudConfigured: boolean): boolean {
  // Only the route: a thread link's ?prompt= may mention either lifecycle URL.
  const route = url.split(/[?#]/)[0] ?? "";
  return (
    !route.includes("://expo-development-client") &&
    !route.includes("://expo-sharing") &&
    !/^[a-z][\w+.-]*:\/*$/i.test(url) &&
    (cloudConfigured || !CLOUD_ONLY_LINK_PATH.test(route))
  );
}

/**
 * Reads the initial app URL and consumes a handled link natively, so an in-process JS reload
 * cannot reopen it. Android clears the launch intent; iOS keeps returning the launch URL, so
 * there an already consumed one is dropped.
 */
export async function consumeInitialAppURL(input: {
  readonly getInitialURL: () => Promise<string | null>;
  readonly clearInitialURL?: () => void;
  readonly consumeNativeLaunchIntent: (url: string) => Promise<boolean> | boolean;
  readonly cloudConfigured: boolean;
  readonly isAndroid: boolean;
}): Promise<string | null> {
  const url = await input.getInitialURL();
  if (!url) return null;
  if (shouldHandleAppLink(url, input.cloudConfigured)) {
    if (input.isAndroid) {
      try {
        input.clearInitialURL?.();
      } catch (error) {
        console.warn("[app-linking] failed to clear initial URL", error);
      }
    }
    try {
      const consumed = await input.consumeNativeLaunchIntent(url);
      if (!consumed && !input.isAndroid) return null;
    } catch (error) {
      console.warn("[app-linking] failed to consume native launch intent", error);
    }
  }
  return url;
}

/**
 * Screens that only exist with T3 Connect configured. A build without it has
 * no entry points to them, so a link must not open one empty. Anchored to the
 * app-relative path (after `exp://host/--/` in Expo Go) so a file route whose
 * path merely ends in one of these names still opens.
 */
const CLOUD_ONLY_LINK_PATH =
  /^[a-z][\w+.-]*:\/*(?:[^/]*\/--\/)?(?:connect-onboarding|settings\/(?:auth|waitlist))\/*$/i;

/** Converts the cached Android notification URL to an app-relative thread or inbox path. */
export function takeCachedAndroidNotificationPath(
  linking: { getLinkingURL(): string | null; clearInitialURL(): void },
  receivedURL?: string,
): string | undefined {
  const url = linking.getLinkingURL();
  if (!url || (receivedURL !== undefined && receivedURL !== url)) return undefined;
  if (/^https?:/i.test(url)) return undefined;
  const target = parseDeepLinkTarget(url, { strictQuery: true });
  if (target === null) return undefined;
  linking.clearInitialURL();
  return formatDeepLinkTarget(target);
}

/**
 * A file path param spanning every remaining segment. React Navigation 7 has no `:param*`
 * wildcard; it reads that as a one-segment param named `path*`.
 */
export const FILE_PATH_LINK_PARAM = ":path(.+)";

/** Keep the published draft URLs while using the root thread screen. */
export function restoreDraftLinkState(
  state: PartialState<NavigationState> | undefined,
  path: string,
) {
  const pathname = path.split("?")[0]?.replace(/^\/+|\/+$/g, "");
  if (!state || !pathname || !/^new\/draft(?:\/|$)/.test(pathname)) return state;
  const target = state.routes.at(-1);
  if (!target) return state;
  // The draft screen checks out its branch on mount; the checkout comes from the draft, not the link.
  const {
    branch: _branch,
    worktreePath: _worktreePath,
    ...draft
  } = (target.params ?? {}) as {
    readonly [param: string]: unknown;
  };
  const routes = state.routes.slice(0, -1);
  routes.push({ name: "Thread", params: { draft } });
  if (pathname !== "new/draft") routes.push(target);
  return { ...state, index: routes.length - 1, routes };
}

type LinkState = PartialState<NavigationState>;
type LinkRoute = LinkState["routes"][number];

function isLinkState(value: unknown): value is LinkState {
  return typeof value === "object" && value !== null && Array.isArray((value as LinkState).routes);
}

/** The first route named one of `names`, at any nesting depth of a parsed link. */
export function findLinkedRoute(
  state: LinkState | undefined,
  names: ReadonlyArray<string>,
): LinkRoute | undefined {
  for (const route of state?.routes ?? []) {
    if (names.includes(route.name)) return route;
    const nested = isLinkState(route.state) ? findLinkedRoute(route.state, names) : undefined;
    if (nested) return nested;
  }
  return undefined;
}

/**
 * The last route named `name` (and accepted by `accept`, when given) at any depth of a live
 * navigation state, with the key of the navigator holding it, so an action can be dispatched as
 * that screen would. `focused` says whether it is that navigator's current route.
 */
export function findStackRoute(
  state: NavigationState | undefined,
  name: string,
  accept?: (params: Readonly<Record<string, unknown>> | undefined) => boolean,
):
  | { readonly navigatorKey: string; readonly routeKey: string; readonly focused: boolean }
  | undefined {
  if (!state) return undefined;
  for (let index = state.routes.length - 1; index >= 0; index -= 1) {
    const route = state.routes[index]!;
    if (
      route.name === name &&
      (accept === undefined ||
        accept(route.params as Readonly<Record<string, unknown>> | undefined))
    ) {
      return { navigatorKey: state.key, routeKey: route.key, focused: index === state.index };
    }
    const nested = route.state;
    // Mounted navigators always have keys; a partial state from a link has not been mounted yet.
    if (typeof nested?.key === "string") {
      const found = findStackRoute(nested as NavigationState, name, accept);
      if (found) return found;
    }
  }
  return undefined;
}

/** Rewrites the first route named one of `names`, keeping every untouched branch of the state. */
export function updateLinkedRoute(
  state: LinkState | undefined,
  names: ReadonlyArray<string>,
  update: (route: LinkRoute) => LinkRoute,
): LinkState | undefined {
  if (!state) return state;
  for (const [index, route] of state.routes.entries()) {
    let next: LinkRoute | undefined;
    if (names.includes(route.name)) next = update(route);
    else if (isLinkState(route.state)) {
      const nested = updateLinkedRoute(route.state, names, update);
      if (nested !== route.state) next = { ...route, state: nested };
    }
    if (next) {
      const routes = state.routes.slice();
      routes[index] = next;
      return { ...state, routes };
    }
  }
  return state;
}

/** Consume the jump at link intake. A retained Thread route can be selected many times. */
export function takeThreadJumpLink(state: LinkState | undefined) {
  return updateLinkedRoute(state, ["Thread"], (route) => {
    const params = route.params as ReactNavigation.RootParamList["Thread"];
    if (!params || (params.message === undefined && params.preview === undefined)) return route;
    const { message, preview, ...rest } = params;
    const attachmentId = (Array.isArray(preview) ? preview[0] : preview)?.trim();
    const messageId = (Array.isArray(message) ? message[0] : message)?.trim();
    if (params.environmentId && params.threadId) {
      const key = scopedThreadKey(
        EnvironmentId.make(params.environmentId),
        ThreadId.make(params.threadId),
      );
      if (attachmentId) requestThreadDeepLinkJump(key, { kind: "preview", attachmentId });
      else if (messageId)
        requestThreadDeepLinkJump(key, { kind: "message", messageId: MessageId.make(messageId) });
    }
    const { path: _path, ...page } = route;
    return { ...page, params: rest };
  });
}
