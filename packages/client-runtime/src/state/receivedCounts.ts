const KINDS = [
  "other",
  "heartbeat",
  "config",
  "configChanges",
  "list",
  "listChanges",
  "openChatLoad",
  "openChatText",
  "openChatEvents",
  "otherChatLoad",
  "otherChatText",
  "otherChatEvents",
  "chatReads",
  "signIns",
  "decisions",
  "server",
  "projects",
  "git",
  "links",
  "previews",
  "files",
  "tasks",
] as const;
/** Our own fixed words. A method that is not on the list counts as "other", without its name. */
type ReceivedKind = (typeof KINDS)[number] | "unseen";

const index = (kind: (typeof KINDS)[number]) => KINDS.indexOf(kind);
const OTHER = index("other");
const HEARTBEAT = index("heartbeat");
const CONFIG = index("config");
const LIST = index("list");
const OPEN_CHAT = index("openChatLoad");
const OTHER_CHAT = index("otherChatLoad");

/** By method, or by its part before the dot. */
const KIND_BY_NAME: ReadonlyMap<string, number> = new Map(
  (
    [
      ["orchestration.subscribeThread", "openChatLoad"],
      ["orchestration.subscribeShell", "list"],
      ["orchestration", "chatReads"],
      ["subscribeServerConfig", "config"],
      ["subscribeServerLifecycle", "server"],
      ["server", "server"],
      ["provider", "server"],
      ["subscribeAuthAccess", "signIns"],
      ["decisionInbox", "decisions"],
      ["projects", "projects"],
      ["workspace", "projects"],
      ["filesystem", "projects"],
      ["subscribeProjectClones", "projects"],
      ["subscribeWorktreeSetup", "projects"],
      ["vcs", "git"],
      ["git", "git"],
      ["sourceControl", "git"],
      ["pullRequests", "git"],
      ["issues", "git"],
      ["review", "git"],
      ["subscribeVcsStatus", "git"],
      ["subscribeVcsBranch", "git"],
      ["peerLinks", "links"],
      ["preview", "previews"],
      ["terminal", "previews"],
      ["device", "previews"],
      ["subscribePreviewEvents", "previews"],
      ["subscribeHtmlPreviewTheme", "previews"],
      ["subscribeTerminalMetadata", "previews"],
      ["subscribeDeviceState", "previews"],
      ["subscribeDiscoveredLocalServers", "previews"],
      ["assets", "files"],
      ["attachments", "files"],
      ["workflows", "tasks"],
      ["scheduledTasks", "tasks"],
      ["homeWidgets", "tasks"],
    ] as const
  ).map(([name, kind]) => [name, index(kind)]),
);

/** What made a new connection necessary. "return" is a return to the app, "closed" the other side. */
export type ConnectionCause = "start" | "return" | "silent" | "network" | "closed" | "other";

/** What a connection loads because it is new arrives in this time. */
const FIRST_MS = 10_000;
/** Characters and messages, in the first seconds and later. */
const CELLS = 4;

interface ServerCounts {
  readonly cells: Array<number>;
  made: Partial<Record<ConnectionCause, number>>;
}
interface Followed {
  readonly kind: number;
  readonly threadId: string | null;
  loaded: boolean;
}

const servers = new Map<string, ServerCounts>();
let openThreadId: string | null = null;

function countsOf(environmentId: string): ServerCounts {
  let counts = servers.get(environmentId);
  if (counts === undefined) {
    counts = { cells: Array.from({ length: KINDS.length * CELLS }, () => 0), made: {} };
    servers.set(environmentId, counts);
  }
  return counts;
}

/** Tells the open chat from the others. Call what it returns when the chat is no longer in front. */
export function countAsOpenChat(threadId: string): () => void {
  openThreadId = threadId;
  return () => {
    if (openThreadId === threadId) openThreadId = null;
  };
}

export function countConnection(environmentId: string, cause: ConnectionCause): void {
  const { made } = countsOf(environmentId);
  made[cause] = (made[cause] ?? 0) + 1;
}

// How the server writes a message. One that looks different counts as "other".
const CHUNK = '{"_tag":"Chunk","requestId":';
const EXIT = '{"_tag":"Exit","requestId":';
const PONG = '{"_tag":"Pong"';
const VALUES = ',"values":[{"kind":"';
/** Marks every part of a message sent in several, but the last. */
const PART = 0x1e;
const QUOTE = 0x22;

const isDigit = (code: number) => code >= 0x30 && code <= 0x39;

/** For one socket. Runs per message, so it reads only a message's first characters. */
export function countReceived(environmentId: string, now: () => number) {
  const { cells } = countsOf(environmentId);
  const requests = new Map<string, Followed>();
  let firstAt: number | null = null;
  let isNew = true;
  let partOf: number | null = null;

  const chatKind = (text: string, valuesAt: number, chat: Followed) => {
    const isOpen = openThreadId !== null && chat.threadId === openThreadId;
    const base = isOpen ? OPEN_CHAT : OTHER_CHAT;
    // A message with several goes by the first.
    if (text.startsWith("text-delta", valuesAt)) return base + 1;
    return text.startsWith("event", valuesAt) ? base + 2 : base;
  };

  const kindOf = (text: string, start: number) => {
    const isChunk = text.startsWith(CHUNK, start);
    if (!isChunk && !text.startsWith(EXIT, start)) {
      return text.startsWith(PONG, start) ? HEARTBEAT : OTHER;
    }
    let from = start + (isChunk ? CHUNK : EXIT).length;
    if (text.charCodeAt(from) === QUOTE) from += 1;
    let to = from;
    while (isDigit(text.charCodeAt(to))) to += 1;
    const id = text.slice(from, to);
    const request = requests.get(id);
    if (request === undefined) return OTHER;
    if (!isChunk) requests.delete(id);
    const { kind, loaded } = request;
    request.loaded = true;
    if (kind === CONFIG) return loaded ? kind + 1 : kind;
    if (kind !== OPEN_CHAT && kind !== LIST) return kind;
    if (text.charCodeAt(to) === QUOTE) to += 1;
    const valuesAt = to + VALUES.length;
    if (kind === OPEN_CHAT) return chatKind(text, valuesAt, request);
    return text.startsWith("snapshot", valuesAt) ? kind : kind + 1;
  };

  return {
    request(id: string, method: string, payload: unknown): void {
      const kind =
        KIND_BY_NAME.get(method) ?? KIND_BY_NAME.get(method.slice(0, method.indexOf("."))) ?? OTHER;
      const threadId =
        kind === OPEN_CHAT
          ? ((payload as { readonly threadId?: string } | null)?.threadId ?? null)
          : null;
      requests.set(id, { kind, threadId, loaded: false });
    },
    message(data: unknown): void {
      if (isNew) {
        const time = now();
        firstAt ??= time;
        isNew = time - firstAt < FIRST_MS;
      }
      let cell = OTHER;
      let ends = true;
      if (typeof data === "string") {
        const isPart = data.charCodeAt(0) === PART;
        cell = partOf ?? kindOf(data, isPart ? 1 : 0);
        partOf = isPart ? cell : null;
        ends = !isPart;
      }
      cell = cell * CELLS + (isNew ? 0 : 2);
      cells[cell]! += (data as { readonly length?: number } | null)?.length ?? 0;
      if (ends) cells[cell + 1]! += 1;
    },
  };
}

/** Characters as they come out of the socket, before anything is joined or decoded. */
interface ReceivedOfKind {
  readonly firstChars: number;
  readonly firstMessages: number;
  readonly laterChars: number;
  readonly laterMessages: number;
}

interface ReceivedFromServer {
  readonly chars: number;
  readonly made: Readonly<Partial<Record<ConnectionCause, number>>>;
}

export interface Received {
  readonly kinds: Readonly<Partial<Record<ReceivedKind, ReceivedOfKind>>>;
  readonly servers: Readonly<Record<string, ReceivedFromServer>>;
}

/**
 * Everything since the last call. `nameOf` gives a server's number: its id stays here. With
 * `allChars`, what the socket received without passing here shows as "unseen".
 */
export function takeReceived(nameOf: (environmentId: string) => string, allChars = 0): Received {
  const kinds: Partial<Record<ReceivedKind, ReceivedOfKind>> = {};
  const from: Record<string, ReceivedFromServer> = {};
  let seen = 0;
  for (const [environmentId, counts] of servers) {
    const { cells, made } = counts;
    let chars = 0;
    KINDS.forEach((kind, position) => {
      const cell = position * CELLS;
      if (cells[cell] === 0 && cells[cell + 2] === 0) return;
      const before = kinds[kind];
      kinds[kind] = {
        firstChars: (before?.firstChars ?? 0) + cells[cell]!,
        firstMessages: (before?.firstMessages ?? 0) + cells[cell + 1]!,
        laterChars: (before?.laterChars ?? 0) + cells[cell + 2]!,
        laterMessages: (before?.laterMessages ?? 0) + cells[cell + 3]!,
      };
      chars += cells[cell]! + cells[cell + 2]!;
    });
    if (chars > 0 || Object.keys(made).length > 0) from[nameOf(environmentId)] = { chars, made };
    seen += chars;
    cells.fill(0);
    counts.made = {};
  }
  if (allChars > seen) {
    kinds.unseen = {
      firstChars: 0,
      firstMessages: 0,
      laterChars: allChars - seen,
      laterMessages: 0,
    };
  }
  return { kinds, servers: from };
}
