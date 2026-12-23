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
