import * as Schema from "effect/Schema";
import { Linking } from "react-native";

const ExternalUrlTarget = Schema.Literals([
  "file-preview",
  "markdown-link",
  "pull-request",
  "provider-auth",
  "mcp-app",
  "secret-request",
  "external-link",
]);

export type ExternalUrlTarget = typeof ExternalUrlTarget.Type;

export class ExternalUrlOpenError extends Schema.TaggedError<ExternalUrlOpenError>()(
  "ExternalUrlOpenError",
  {
    target: ExternalUrlTarget,
    scheme: Schema.String,
    host: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to open ${this.target} URL with the ${this.scheme} scheme.`;
  }
}

function externalUrlMetadata(url: string): { readonly scheme: string; readonly host?: string } {
  try {
    const parsed = new URL(url);
    return {
      scheme: parsed.protocol.replace(/:$/, "") || "unknown",
      host: parsed.hostname || undefined,
    };
  } catch {
    return {
      scheme: /^([a-z][a-z\d+.-]*):/i.exec(url)?.[1]?.toLowerCase() ?? "unknown",
    };
  }
}

export type InAppLinkHandler = (url: string) => Promise<boolean> | boolean;

let inAppLinkHandler: InAppLinkHandler | null = null;

/** Registers the app-level handler that intercepts internal Universal Links and custom-scheme deep links. */
export function registerInAppLinkHandler(handler: InAppLinkHandler | null): void {
  inAppLinkHandler = handler;
}

function shouldTryInAppLink(target: ExternalUrlTarget): boolean {
  return target !== "provider-auth" && target !== "secret-request";
}

/** Attempts to navigate `url` directly in-app via the registered handler without invoking `Linking.openURL`. */
export async function tryOpenInAppLink(url: string): Promise<boolean> {
  if (inAppLinkHandler === null) return false;
  try {
    return (await inAppLinkHandler(url)) === true;
  } catch (error) {
    console.warn("[app-linking] in-app link handler failed", error);
    return false;
  }
}

async function openUrlWithLinking(url: string, target: ExternalUrlTarget): Promise<boolean> {
  try {
    await Linking.openURL(url);
    return true;
  } catch (cause) {
    const error = new ExternalUrlOpenError({ target, ...externalUrlMetadata(url), cause });
    console.error(error.message, {
      _tag: error._tag,
      target: error.target,
      scheme: error.scheme,
      host: error.host,
      stack: error.stack,
    });
    return false;
  }
}

export async function tryOpenExternalUrl(
  url: string,
  target: ExternalUrlTarget = "external-link",
): Promise<boolean> {
  if (shouldTryInAppLink(target) && (await tryOpenInAppLink(url))) {
    return true;
  }
  return openUrlWithLinking(url, target);
}

/**
 * For a link in rendered text, such as a pull request body: handles registered in-app deep links
 * directly and otherwise opens web, mail and phone links only.
 */
export async function tryOpenWebLink(
  url: string,
  target: ExternalUrlTarget = "external-link",
): Promise<boolean> {
  if (shouldTryInAppLink(target) && (await tryOpenInAppLink(url))) {
    return true;
  }
  return /^(?:https?|mailto|tel):/i.test(url) && (await openUrlWithLinking(url, target));
}
