import type { NavigationAction, NavigationState, PartialState } from "@react-navigation/native";
import { formatDeepLinkTarget, parseDeepLinkTarget } from "@t3tools/client-runtime/deep-links";

import { isShortUniversalLink, resolveShortUniversalLink } from "./appLinking";

export interface ShortLinkableLinkingConfig {
  readonly prefixes?: ReadonlyArray<string> | undefined;
  readonly config?: unknown;
  readonly subscribe?: ((listener: (url: string) => void) => void | (() => void)) | undefined;
  readonly getInitialURL?:
    | (() => string | null | undefined | Promise<string | null | undefined>)
    | undefined;
}

export interface WithShortLinksOptions {
  readonly universalLinkHost?: string | undefined;
  readonly addUrlEventListener: (listener: (event: { readonly url: string }) => void) => {
    readonly remove: () => void;
  };
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

/**
 * Wraps a React Navigation linking config so `/l/<code>` short Universal Links resolve on
 * cold launch (after the base config consumes the raw launch URL) and on live URL events
 * (supplying a default URL subscription on iOS when the base config omits `subscribe`).
 */
export function withShortLinks<T extends ShortLinkableLinkingConfig>(
  config: T,
  options: WithShortLinksOptions,
): Omit<T, "subscribe" | "getInitialURL"> & {
  readonly subscribe: (listener: (url: string) => void) => () => void;
  readonly getInitialURL: () => Promise<string | null>;
} {
  const resolveOptions = {
    universalLinkHost: options.universalLinkHost,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };

  return {
    ...config,
    subscribe(listener: (url: string) => void) {
      let active = true;
      const deliver = (url: string) => {
        if (!active) return;
        if (isShortUniversalLink(url, options.universalLinkHost)) {
          void resolveShortUniversalLink(url, resolveOptions).then((resolvedUrl) => {
            if (active) listener(resolvedUrl);
          });
          return;
        }
        listener(url);
      };

      const unsubscribe =
        config.subscribe !== undefined
          ? config.subscribe(deliver)
          : (() => {
              const subscription = options.addUrlEventListener(({ url }) => {
                deliver(url);
              });
              return () => subscription.remove();
            })();

      return () => {
        active = false;
        unsubscribe?.();
      };
    },
    async getInitialURL() {
      const initialUrl = await config.getInitialURL?.();
      if (initialUrl === null || initialUrl === undefined) return null;
      return resolveShortUniversalLink(initialUrl, resolveOptions);
    },
  };
}

export interface InAppLinkHandlerOptions {
  readonly prefixes: ReadonlyArray<string>;
  readonly universalLinkHost?: string | undefined;
  readonly filter?: ((url: string) => boolean) | undefined;
  readonly isReady: () => boolean;
  readonly getStateFromPath: (path: string) => PartialState<NavigationState> | undefined;
  readonly getActionFromState: (
    state: PartialState<NavigationState>,
  ) => NavigationAction | undefined;
  readonly dispatch: (action: NavigationAction) => void;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

function extractAppPathForPrefixes(url: string, prefixes: ReadonlyArray<string>): string | null {
  const lowerUrl = url.toLowerCase();
  for (const rawPrefix of prefixes) {
    const prefix = rawPrefix.trim();
    if (prefix.length === 0) continue;

    if (/^https?:\/\//i.test(prefix)) {
      let parsedUrl: URL;
      let parsedPrefix: URL;
      try {
        parsedUrl = new URL(url);
        parsedPrefix = new URL(prefix);
      } catch {
        continue;
      }
      if (parsedUrl.origin === "null" || parsedUrl.origin !== parsedPrefix.origin) continue;
      const prefixPath = parsedPrefix.pathname.replace(/\/+$/u, "");
      if (
        prefixPath.length > 0 &&
        parsedUrl.pathname !== prefixPath &&
        !parsedUrl.pathname.startsWith(`${prefixPath}/`)
      ) {
        continue;
      }
      const relativePathname =
        prefixPath.length > 0
          ? parsedUrl.pathname.slice(prefixPath.length) || "/"
          : parsedUrl.pathname;
      return `${relativePathname}${parsedUrl.search}${parsedUrl.hash}`;
    }

    const normalizedPrefix = prefix.toLowerCase();
    if (!lowerUrl.startsWith(normalizedPrefix)) continue;
    const remainder = url.slice(prefix.length).replace(/^\/+/u, "");
    if (remainder.length === 0) continue;
    return `/${remainder}`;
  }
  return null;
}

function containsNotFoundRoute(state: PartialState<NavigationState>): boolean {
  for (const route of state.routes) {
    if (route.name === "NotFound") return true;
    if (route.state && containsNotFoundRoute(route.state as PartialState<NavigationState>)) {
      return true;
    }
  }
  return false;
}

/**
 * Creates the in-app link handler used by `openExternalUrl` so internal Universal Links,
 * short `/l/<code>` links, and configured app-scheme links navigate directly via React Navigation
 * without bouncing through the OS browser.
 */
export function createInAppLinkHandler(
  options: InAppLinkHandlerOptions,
): (url: string) => Promise<boolean> {
  const resolveOptions = {
    universalLinkHost: options.universalLinkHost,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  };

  return async (url: string): Promise<boolean> => {
    if (!options.isReady()) return false;

    let resolvedUrl = url;
    if (isShortUniversalLink(url, options.universalLinkHost)) {
      resolvedUrl = await resolveShortUniversalLink(url, resolveOptions);
      if (resolvedUrl === url || !options.isReady()) return false;
    }

    if (options.filter && !options.filter(resolvedUrl)) return false;

    const relativePath = extractAppPathForPrefixes(resolvedUrl, options.prefixes);
    if (relativePath === null) return false;

    const target = parseDeepLinkTarget(relativePath, { strictQuery: true });
    if (target === null) return false;

    const canonicalPath = formatDeepLinkTarget(target);
    const state = options.getStateFromPath(canonicalPath);
    if (!state || containsNotFoundRoute(state)) return false;

    const action = options.getActionFromState(state);
    if (!action) return false;

    options.dispatch(action);
    return true;
  };
}
