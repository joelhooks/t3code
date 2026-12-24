import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";

export type DeepLinkTarget =
  | {
      readonly kind: "inbox";
      readonly environmentId: EnvironmentId;
      readonly itemId?: string;
    }
  | {
      readonly kind: "thread-message";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
    }
  | {
      readonly kind: "thread-preview";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly attachmentId: string;
    }
  | {
      readonly kind: "thread";
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly view?: "inbox";
    };

export interface DeepLinkBuildOptions {
  /**
   * Optional URL prefix: a custom scheme (`"t3code"`, `"t3code://"`), a bare
   * Universal Link hostname (`"app.example.com"`), or an `https://` / `http://`
   * origin (`"https://app.example.com"`). Omit for a canonical app-relative path.
   */
  readonly base?: string | null | undefined;
}

export interface ParseDeepLinkOptions {
  /**
   * When set, `https://` (and `http://`) URLs are accepted only when their host
   * matches one of these hostnames (case-insensitive).
   */
  readonly allowedUniversalHosts?: ReadonlyArray<string>;
  /**
   * When true, rejects URLs containing unrecognized query parameters or a hash
   * fragment. Useful for strict allowlists such as push notification payloads.
   */
  readonly strictQuery?: boolean;
}

const UNIVERSAL_LINK_HOST_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const CUSTOM_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*$/i;

/**
 * Validates and lowercases a Universal Link hostname (`applinks:<host>` /
 * Android `host`). Returns null when blank or malformed.
 */
export function normalizeUniversalLinkHost(value: string | null | undefined): string | null {
  const trimmed = value?.trim().toLowerCase() ?? "";
  if (trimmed.length === 0 || trimmed.length > 253) return null;
  return UNIVERSAL_LINK_HOST_PATTERN.test(trimmed) ? trimmed : null;
}

function applyBase(relativePath: string, base: string | null | undefined): string {
  const trimmed = base?.trim() ?? "";
  if (trimmed.length === 0) return relativePath;

  if (/^https?:\/\//i.test(trimmed)) {
    const origin = trimmed.replace(/\/+$/u, "");
    return `${origin}${relativePath}`;
  }

  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\/*$/i.exec(trimmed);
  if (schemeMatch?.[1]) {
    return `${schemeMatch[1]}://${relativePath.replace(/^\/+/u, "")}`;
  }

  const host = normalizeUniversalLinkHost(trimmed);
  if (host !== null) {
    return `https://${host}${relativePath}`;
  }

  if (CUSTOM_SCHEME_PATTERN.test(trimmed)) {
    return `${trimmed}://${relativePath.replace(/^\/+/u, "")}`;
  }

  return relativePath;
}

function encodeRequiredSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`Deep link ${label} must be non-empty.`);
  }
  return encodeURIComponent(trimmed);
}

/** Builds `/inbox/:environmentId` or `/inbox/:environmentId/:itemId`. */
export function buildInboxDeepLink(
  input: {
    readonly environmentId: EnvironmentId | string;
    readonly itemId?: string | null | undefined;
  },
  options?: DeepLinkBuildOptions,
): string {
  const environment = encodeRequiredSegment(String(input.environmentId), "environmentId");
  const itemId = input.itemId?.trim();
  const path =
    itemId && itemId.length > 0
      ? `/inbox/${environment}/${encodeURIComponent(itemId)}`
      : `/inbox/${environment}`;
  return applyBase(path, options?.base);
}

/** Builds `/threads/:environmentId/:threadId?message=:messageId`. */
export function buildThreadMessageDeepLink(
  input: {
    readonly environmentId: EnvironmentId | string;
    readonly threadId: ThreadId | string;
    readonly messageId: MessageId | string;
  },
  options?: DeepLinkBuildOptions,
): string {
  const environment = encodeRequiredSegment(String(input.environmentId), "environmentId");
  const thread = encodeRequiredSegment(String(input.threadId), "threadId");
  const message = encodeRequiredSegment(String(input.messageId), "messageId");
  return applyBase(`/threads/${environment}/${thread}?message=${message}`, options?.base);
}

/** Builds `/threads/:environmentId/:threadId?preview=:attachmentId`. */
export function buildThreadPreviewDeepLink(
  input: {
    readonly environmentId: EnvironmentId | string;
    readonly threadId: ThreadId | string;
    readonly attachmentId: string;
  },
  options?: DeepLinkBuildOptions,
): string {
  const environment = encodeRequiredSegment(String(input.environmentId), "environmentId");
  const thread = encodeRequiredSegment(String(input.threadId), "threadId");
  const preview = encodeRequiredSegment(input.attachmentId, "attachmentId");
  return applyBase(`/threads/${environment}/${thread}?preview=${preview}`, options?.base);
}

/** Formats any parsed `DeepLinkTarget` back to its canonical app-relative or prefixed URL. */
export function formatDeepLinkTarget(
  target: DeepLinkTarget,
  options?: DeepLinkBuildOptions,
): string {
  switch (target.kind) {
    case "inbox":
      return buildInboxDeepLink(target, options);
    case "thread-message":
      return buildThreadMessageDeepLink(target, options);
    case "thread-preview":
      return buildThreadPreviewDeepLink(target, options);
    case "thread": {
      const environment = encodeRequiredSegment(String(target.environmentId), "environmentId");
      const thread = encodeRequiredSegment(String(target.threadId), "threadId");
      const search = target.view === "inbox" ? "?view=inbox" : "";
      return applyBase(`/threads/${environment}/${thread}${search}`, options?.base);
    }
  }
}

function decodeSegment(segment: string | undefined): string | null {
  if (!segment) return null;
  try {
    const decoded = decodeURIComponent(segment);
    return decoded.trim().length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

function extractRelativePathAndSearch(
  raw: string,
  options?: ParseDeepLinkOptions,
): { readonly pathname: string; readonly search: string; readonly hasHash: boolean } | null {
  if (raw.length === 0 || raw.trim() !== raw) return null;
  // Reject protocol-relative URLs like `//example.com/...`.
  if (raw.startsWith("//")) return null;

  if (raw.startsWith("/")) {
    const hashIndex = raw.indexOf("#");
    const withoutHash = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
    const queryIndex = withoutHash.indexOf("?");
    const pathname = queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash;
    const search = queryIndex >= 0 ? withoutHash.slice(queryIndex) : "";
    return { pathname, search, hasHash: hashIndex >= 0 };
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol === "https:" || protocol === "http:") {
    if (options?.allowedUniversalHosts !== undefined) {
      const normalizedHost = parsed.hostname.toLowerCase();
      const allowed = options.allowedUniversalHosts.some(
        (candidate) => normalizeUniversalLinkHost(candidate) === normalizedHost,
      );
      if (!allowed) return null;
    }
    return { pathname: parsed.pathname, search: parsed.search, hasHash: parsed.hash.length > 0 };
  }

  // Custom schemes: `scheme://inbox/env/item` places the first path segment in `parsed.host`,
  // while Expo Go `exp://host/--/inbox/env/item` places the app path after `/--/`.
  if (!CUSTOM_SCHEME_PATTERN.test(protocol.slice(0, -1))) return null;
  const expoMarker = "/--/";
  const expoIndex = parsed.pathname.indexOf(expoMarker);
  const pathname =
    expoIndex >= 0
      ? `/${parsed.pathname.slice(expoIndex + expoMarker.length)}`
      : parsed.host.length > 0
        ? `/${parsed.host}${parsed.pathname}`
        : parsed.pathname;
  return { pathname, search: parsed.search, hasHash: parsed.hash.length > 0 };
}

/**
 * Parses a unified deep link from an app-relative path, custom scheme URL
 * (`t3code://...` or any branded scheme), or Universal Link (`https://<host>/...`).
 */
export function parseDeepLinkTarget(
  input: string,
  options?: ParseDeepLinkOptions,
): DeepLinkTarget | null {
  const extracted = extractRelativePathAndSearch(input, options);
  if (extracted === null) return null;
  if (options?.strictQuery && extracted.hasHash) return null;

  const trimmedPath = extracted.pathname.replace(/^\/+|\/+$/gu, "");
  if (trimmedPath.length === 0) return null;
  const segments = trimmedPath.split("/");
  const searchParams = new URLSearchParams(extracted.search);

  if (segments[0] === "inbox") {
    if (segments.length !== 2 && segments.length !== 3) return null;
    if (options?.strictQuery && [...searchParams.keys()].length > 0) return null;
    const environmentId = decodeSegment(segments[1]);
    if (environmentId === null) return null;
    if (segments.length === 2) {
      return { kind: "inbox", environmentId: EnvironmentId.make(environmentId) };
    }
    const itemId = decodeSegment(segments[2]);
    if (itemId === null) return null;
    return { kind: "inbox", environmentId: EnvironmentId.make(environmentId), itemId };
  }

  if (segments[0] === "threads") {
    if (segments.length !== 3) return null;
    const environmentId = decodeSegment(segments[1]);
    const threadId = decodeSegment(segments[2]);
    if (environmentId === null || threadId === null) return null;

    const previewValues = searchParams.getAll("preview");
    const messageValues = searchParams.getAll("message");
    const viewValues = searchParams.getAll("view");
    const preview = previewValues[0]?.trim() ?? "";
    const message = messageValues[0]?.trim() ?? "";
    const view = viewValues[0]?.trim() ?? "";

    if (options?.strictQuery) {
      const allowedKeys = new Set(["preview", "message", "view"]);
      for (const key of searchParams.keys()) {
        if (!allowedKeys.has(key)) return null;
      }
      if (previewValues.length > 1 || messageValues.length > 1 || viewValues.length > 1) {
        return null;
      }
      if (previewValues.length === 1 && preview.length === 0) return null;
      if (messageValues.length === 1 && message.length === 0) return null;
      if (viewValues.length === 1 && view !== "inbox") return null;
    }

    if (preview.length > 0) {
      return {
        kind: "thread-preview",
        environmentId: EnvironmentId.make(environmentId),
        threadId: ThreadId.make(threadId),
        attachmentId: preview,
      };
    }

    if (message.length > 0) {
      return {
        kind: "thread-message",
        environmentId: EnvironmentId.make(environmentId),
        threadId: ThreadId.make(threadId),
        messageId: MessageId.make(message),
      };
    }

    if (view === "inbox") {
      return {
        kind: "thread",
        environmentId: EnvironmentId.make(environmentId),
        threadId: ThreadId.make(threadId),
        view: "inbox",
      };
    }

    return {
      kind: "thread",
      environmentId: EnvironmentId.make(environmentId),
      threadId: ThreadId.make(threadId),
    };
  }

  return null;
}
