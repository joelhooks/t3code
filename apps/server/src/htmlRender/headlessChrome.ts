import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { HTML_RENDER_COLUMN_WIDTH, HTML_RENDER_MAX_PHONE_WIDTH } from "@t3tools/shared/htmlRender";
import type { ThemeAppearance } from "@t3tools/shared/themePalettes";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { publicProxy } from "./publicProxy.ts";

export class HtmlRenderBrowserError extends Schema.TaggedError<HtmlRenderBrowserError>()(
  "HtmlRenderBrowserError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
    output: Schema.optional(Schema.String),
    exitCode: Schema.optional(Schema.Number),
    signal: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const exit =
      this.exitCode !== undefined
        ? ` (exit code ${this.exitCode})`
        : this.signal !== undefined
          ? ` (signal ${this.signal})`
          : "";
    return `Headless Chrome could not render the page: ${this.reason}${exit}.`;
  }
}

type BrowserFailure = HtmlRenderBrowserError;

export interface ConsoleMessage {
  readonly level: "log" | "info" | "warning" | "error";
  readonly text: string;
}

const MAX_CONSOLE_MESSAGES = 20;
const MAX_CONSOLE_TEXT_CHARS = 500;
const VIEWPORT_HEIGHT = 800;
const MAX_CAPTURE_HEIGHT = 4_000;
const CAPTURE_TIMEOUT = "20 seconds";
// Chrome blocks file access; images arrive inlined. Browser-only .localhost permits secure contexts and HTTP resources.
// publicProxy blocks local networks; pinning the main frame and forbidding popups keeps captures on the page.
const PAGE_ORIGIN = "http://t3-page.localhost";
const PAGE_URL = `${PAGE_ORIGIN}/page.html`;
const PAGE_NAME = "page.html";
const MEASURE_CONCURRENCY = 3;
const TEXT_READ_TIMEOUT_MS = 500;

const textEncoder = new TextEncoder();

// Pages reach 25 MiB; use Node's encoder.
const pageBody = (html: string) =>
  Buffer.from(Buffer.from(html, "utf8").toString("base64"), "latin1");

const CdpMessage = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optional(Schema.Number),
    method: Schema.optional(Schema.String),
    sessionId: Schema.optional(Schema.String),
    params: Schema.optional(Schema.Unknown),
    result: Schema.optional(Schema.Unknown),
    error: Schema.optional(Schema.Struct({ message: Schema.String })),
  }),
);
const decodeCdpMessage = Schema.decodeUnknownOption(CdpMessage);
const encodeCdpCommand = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const RemoteObject = Schema.Struct({
  type: Schema.String,
  value: Schema.optional(Schema.Unknown),
  description: Schema.optional(Schema.String),
});
const decodeConsoleApiCalled = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.String, args: Schema.Array(RemoteObject) }),
);
const decodeExceptionThrown = Schema.decodeUnknownOption(
  Schema.Struct({
    exceptionDetails: Schema.Struct({
      text: Schema.String,
      exception: Schema.optional(RemoteObject),
    }),
  }),
);
const decodeRequestPaused = Schema.decodeUnknownOption(
  Schema.Struct({
    requestId: Schema.String,
    request: Schema.Struct({ url: Schema.String }),
    frameId: Schema.optional(Schema.String),
    resourceType: Schema.optional(Schema.String),
  }),
);
const decodeLogEntryAdded = Schema.decodeUnknownOption(
  Schema.Struct({
    entry: Schema.Struct({
      level: Schema.String,
      text: Schema.String,
      url: Schema.optional(Schema.String),
    }),
  }),
);

const clipConsoleText = (text: string) =>
  text.length <= MAX_CONSOLE_TEXT_CHARS ? text : `${graphemePrefix(text, MAX_CONSOLE_TEXT_CHARS)}…`;

const remoteObjectText = (value: typeof RemoteObject.Type) =>
  typeof value.value === "string"
    ? value.value
    : (value.description ?? (value.value === undefined ? value.type : String(value.value)));

const formatTokens = (format: string) => format.split(/(%[%sdifoOc])/).reverse();

// Chrome sends a format string and its values apart; `%c` only styles the text.
const consoleArgsText = (args: ReadonlyArray<typeof RemoteObject.Type>) => {
  const [first, ...rest] = args;
  if (first?.type !== "string") return args.map(remoteObjectText).join(" ");
  let text = "";
  const tokens = formatTokens(remoteObjectText(first));
  for (let token = tokens.pop(); token !== undefined; token = tokens.pop()) {
    if (token === "%%") text += "%";
    else if (!/^%[sdifoOc]$/.test(token)) text += token;
    else {
      const value = rest.shift();
      if (!value) text += token;
      // Text filled in by `%s` can hold placeholders of its own.
      else if (token === "%s") {
        for (const nested of formatTokens(remoteObjectText(value))) tokens.push(nested);
      } else if (token !== "%c") text += remoteObjectText(value);
    }
  }
  return [text, ...rest.map(remoteObjectText)].join(" ");
};

const CONSOLE_LEVELS: Readonly<Record<string, ConsoleMessage["level"]>> = {
  log: "log",
  debug: "log",
  dir: "log",
  dirxml: "log",
  table: "log",
  trace: "log",
  // Chrome sends the label already formatted with its count or elapsed time.
  count: "log",
  timeEnd: "log",
  info: "info",
  warning: "warning",
  error: "error",
  assert: "error",
};

const consoleMessageFromEvent = (method: string, params: unknown): ConsoleMessage | undefined => {
  if (method === "Runtime.consoleAPICalled") {
    const event = Option.getOrUndefined(decodeConsoleApiCalled(params));
    const level = event === undefined ? undefined : CONSOLE_LEVELS[event.type];
    if (!event || !level) return undefined;
    // `console.dir` shows a value as it is, never as a format string.
    const text =
      event.type === "dir"
        ? event.args.map(remoteObjectText).join(" ")
        : consoleArgsText(event.args);
    // Chrome sends only the message; its own console adds this prefix.
    return { level, text: event.type === "assert" ? `Assertion failed: ${text}` : text };
  }
  if (method === "Runtime.exceptionThrown") {
    const details = Option.getOrUndefined(decodeExceptionThrown(params))?.exceptionDetails;
    if (!details) return undefined;
    const { exception, text } = details;
    // A thrown string, boolean, null or undefined has no description.
    const thrown = exception ? `${text} ${remoteObjectText(exception)}` : text;
    return { level: "error", text: exception?.description ?? thrown };
  }
  if (method === "Log.entryAdded") {
    const entry = Option.getOrUndefined(decodeLogEntryAdded(params))?.entry;
    return entry && (entry.level === "error" || entry.level === "warning")
      ? { level: entry.level, text: entry.url ? `${entry.text} ${entry.url}` : entry.text }
      : undefined;
  }
  return undefined;
};

// Wait for fonts and two paint frames to capture late layout.
const SETTLE_EXPRESSION =
  "document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))";
const MEASURE_EXPRESSION = (checkOverflow: boolean) => String.raw`(() => {
  const root = document.documentElement;
  let horizontal = false;
  let vertical = false;
  const result = () => ({
    height: Math.max(root.getBoundingClientRect().height,
      root.scrollHeight > root.clientHeight ? root.scrollHeight : 0),
    horizontal,
    vertical,
  });
  if (!${checkOverflow} || !document.body) return result();

  // Check the final layout of entrance animations. Infinite animations cannot finish.
  for (const anim of document.getAnimations()) {
    try {
      anim.finish();
    } catch {
      try {
        anim.cancel();
      } catch {}
    }
  }

  const scrolls = mode => mode === "auto" || mode === "scroll";
  function clipStart(limit, mode, edge, border, canScroll, distanceToStart) {
    if (mode === "visible") return limit;
    const start = edge + parseFloat(border);
    if (canScroll && edge >= limit - 1) return start - distanceToStart;
    return Math.max(limit, start);
  }
  function clipEnd(limit, mode, edge, border, canScroll) {
    if (mode === "visible") return limit;
    if (canScroll && edge <= limit + 1) return Infinity;
    return Math.min(limit, edge - parseFloat(border));
  }
  const viewport = { left: 0, right: Math.min(root.clientWidth, innerWidth), top: 0, bottom: Infinity };
  const bounds = new Map([[root, viewport]]);
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  const outsideX = (rect, box) => rect.left < box.left - 1 || rect.right > box.right + 1;
  function outsideY(rect, box, lineHeight, fontSize) {
    // A font's ink box can extend above and below a tight line box.
    const extra = lineHeight >= fontSize * 0.8 && rect.height >= fontSize * 0.8
      ? Math.max(0, (rect.height - lineHeight) / 2) : 0;
    return rect.top < box.top - 1 - extra || rect.bottom > box.bottom + 1 + extra;
  }
  for (let node = document.body; node && !horizontal; node = walk.nextNode()) {
    let parent = bounds.get(node.parentElement);
    if (!parent) continue;
    if (node.nodeType === Node.TEXT_NODE) {
      if (!node.data.trim() || node.parentElement.matches("details:not([open])")) continue;
      const style = getComputedStyle(node.parentElement);
      if (style.visibility !== "visible") continue;
      const lineHeight = parseFloat(style.lineHeight);
      const fontSize = parseFloat(style.fontSize);
      range.selectNodeContents(node);
      const outside = rect => rect.width && rect.height &&
        (outsideX(rect, parent) || outsideY(rect, parent, lineHeight, fontSize));
      if (![...range.getClientRects()].some(outside)) continue;
      // Whitespace can hang past the end of a wrapped line.
      for (const word of node.data.matchAll(/\S+/g)) {
        range.setStart(node, word.index);
        range.setEnd(node, word.index + word[0].length);
        const rect = [...range.getClientRects()].find(outside);
        if (!rect) continue;
        if (outsideX(rect, parent)) horizontal = true;
        if (outsideY(rect, parent, lineHeight, fontSize)) vertical = true;
        break;
      }
      continue;
    }
    const style = getComputedStyle(node);
    if (style.display === "contents") {
      bounds.set(node, parent);
      continue;
    }
    if (style.contentVisibility === "hidden" || !node.checkVisibility({ checkOpacity: true })) continue;
    const rect = node.getBoundingClientRect();
    // Screen reader labels deliberately clip their text into a one-pixel box.
    if (rect.width <= 1 && rect.height <= 1 && (style.clip !== "auto" || style.clipPath !== "none")) continue;
    // An out-of-flow box escapes overflow between itself and its containing block.
    if (style.position === "absolute" || style.position === "fixed") {
      if (rect.width > 0 && rect.height > 0 && (rect.right <= 0 || rect.bottom <= 0)) continue;
      parent = bounds.get(node.offsetParent) ?? viewport;
    }
    const inlineText = style.display === "inline" && !node.matches("svg,img,canvas,video,iframe,object");
    // A hidden box can still clip descendants that restore visibility.
    if (style.visibility === "visible" && !inlineText && rect.width && rect.height) {
      if (outsideX(rect, parent)) horizontal = true;
      if (outsideY(rect, parent)) vertical = true;
    }
    const { overflowX: x, overflowY: y } = style;
    // With a visible root, body overflow applies to the viewport, not the body box.
    if (inlineText || (x === "visible" && y === "visible") ||
        (node === document.body && getComputedStyle(root).overflow === "visible")) {
      bounds.set(node, parent);
      continue;
    }
    // The outer WebView can't scroll. Inner scrollers have their own indicators,
    // but headless Chrome hides them, so check the page's CSS rather than gutter size.
    const bar = (scrolls(x) || scrolls(y)) && style.scrollbarWidth !== "none" && style.pointerEvents !== "none"
      ? getComputedStyle(node, "::-webkit-scrollbar") : null;
    const showsBar = bar && bar.display !== "none";
    const touch = style.touchAction;
    const pans = axis => touch === "auto" || touch === "manipulation" || touch.includes("pan-" + axis);
    const scrollX = showsBar && scrolls(x) && pans("x") && bar.height !== "0px" &&
      node.clientWidth >= 40 && node.scrollWidth > node.clientWidth;
    const scrollY = showsBar && scrolls(y) && pans("y") && bar.width !== "0px" &&
      node.clientHeight >= 24 && node.scrollHeight > node.clientHeight;
    let distanceLeft = 0;
    let distanceTop = 0;
    if (scrollX || scrollY) {
      // RTL and reversed flex layouts can scroll past zero. Centered content can start out of reach.
      const savedLeft = node.scrollLeft;
      const savedTop = node.scrollTop;
      try {
        node.scrollTo({
          ...(scrollX ? { left: -1e7 } : {}),
          ...(scrollY ? { top: -1e7 } : {}),
          behavior: "instant",
        });
        distanceLeft = savedLeft - node.scrollLeft;
        distanceTop = savedTop - node.scrollTop;
      } finally {
        node.scrollTo({ left: savedLeft, top: savedTop, behavior: "instant" });
      }
    }
    bounds.set(node, {
      left: clipStart(parent.left, x, rect.left, style.borderLeftWidth, scrollX, distanceLeft),
      right: clipEnd(parent.right, x, rect.right, style.borderRightWidth, scrollX),
      top: clipStart(parent.top, y, rect.top, style.borderTopWidth, scrollY, distanceTop),
      bottom: clipEnd(parent.bottom, y, rect.bottom, style.borderBottomWidth, scrollY),
    });
  }
  return result();
})()`;

const Ignored = Schema.Unknown;
const Navigation = Schema.Struct({ errorText: Schema.optional(Schema.String) });
const PageMeasurement = Schema.Struct({
  height: Schema.Finite,
  horizontal: Schema.Boolean,
  vertical: Schema.Boolean,
});
export type PageMeasurement = typeof PageMeasurement.Type;
const Measured = Schema.Struct({ result: Schema.Struct({ value: PageMeasurement }) });

// Effect's spawner names the signal that ended a child only in its error message.
const EXIT_SIGNAL = /signal: '(SIG[A-Z0-9]+)'/;

interface PageEvents {
  readonly mainFrameId: string;
  body: Uint8Array | undefined;
  loaded: Deferred.Deferred<void, BrowserFailure> | undefined;
  readonly consoleMessages: Array<ConsoleMessage>;
  omittedConsoleMessages: number;
}

// CDP pipe uses fd 3 in, fd 4 out and NUL-delimited JSON.
const launchBrowser = Effect.fnUntraced(function* (input: {
  readonly executable: string;
  readonly noSandbox: boolean;
  readonly profileDirectory: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const proxy = yield* publicProxy.pipe(
    Effect.mapError(
      (cause) => new HtmlRenderBrowserError({ reason: "the preview proxy could not start", cause }),
    ),
  );
  const outgoing = yield* Queue.unbounded<Uint8Array>();
  const child = yield* spawner
    .spawn(
      ChildProcess.make(
        input.executable,
        [
          "--headless=new",
          "--remote-debugging-pipe",
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-gpu",
          "--hide-scrollbars",
          "--mute-audio",
          "--block-new-web-contents",
          `--proxy-server=socks5://127.0.0.1:${proxy.port}`,
          // Loopback would otherwise skip the proxy.
          "--proxy-bypass-list=<-loopback>",
          // WebRTC would otherwise send UDP, which no proxy carries.
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
          // The Linux headless shell dies on any WebAssembly trap unless V8 checks bounds itself.
          ...(platform === "linux" ? ["--disable-features=WebAssemblyTrapHandler"] : []),
          ...(input.noSandbox ? ["--no-sandbox"] : []),
          `--user-data-dir=${input.profileDirectory}`,
          "about:blank",
        ],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "pipe",
          forceKillAfter: "2 seconds",
          additionalFds: {
            fd3: { type: "input", stream: Stream.fromQueue(outgoing) },
            fd4: { type: "output" },
          },
        },
      ),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new HtmlRenderBrowserError({ reason: "the browser could not be started", cause }),
      ),
      // Node throws some spawn errors synchronously, such as `spawn UNKNOWN`
      // when policy blocks the executable; `mapError` cannot catch those.
      Effect.catchDefect((cause) =>
        Effect.fail(
          new HtmlRenderBrowserError({ reason: "the browser could not be started", cause }),
        ),
      ),
    );

  let stderrTail = "";
  const stderrReader = yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((text) =>
      Effect.sync(() => {
        stderrTail = (stderrTail + text).slice(-2_048);
      }),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );

  const pending = new Map<
    number,
    { readonly method: string; readonly reply: Deferred.Deferred<unknown, BrowserFailure> }
  >();
  const pages = new Map<string, PageEvents>();
  let disconnected: BrowserFailure | undefined;
  let nextId = 0;

  const post = (method: string, params: Record<string, unknown>, sessionId?: string) =>
    Queue.offer(
      outgoing,
      new TextEncoder().encode(
        `${encodeCdpCommand({ id: ++nextId, method, params, sessionId })}\0`,
      ),
    ).pipe(Effect.asVoid);

  // Queue shared body bytes between JSON halves to avoid copies across capture widths.
  const fulfillPage = (sessionId: string, requestId: string, body: Uint8Array) =>
    Queue.offerAll(outgoing, [
      textEncoder.encode(
        `{"id":${++nextId},"sessionId":${JSON.stringify(sessionId)},"method":"Fetch.fulfillRequest","params":{"requestId":${JSON.stringify(requestId)},"responseCode":200,"responseHeaders":[{"name":"Content-Type","value":"text/html; charset=utf-8"}],"body":"`,
      ),
      body,
      textEncoder.encode('"}}\0'),
    ]).pipe(Effect.asVoid);

  // Incoming messages share the session span; frame acknowledgements are frequent.
  const receive = Effect.fnUntraced(function* (raw: string) {
    const message = Option.getOrUndefined(decodeCdpMessage(raw));
    if (message?.id !== undefined) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (!waiter) return yield* Effect.void;
      return yield* message.error
        ? Deferred.fail(
            waiter.reply,
            new HtmlRenderBrowserError({
              reason: `${waiter.method} failed`,
              cause: message.error.message,
            }),
          )
        : Deferred.succeed(waiter.reply, message.result);
    }
    const sessionId = message?.sessionId;
    const page = sessionId === undefined ? undefined : pages.get(sessionId);
    if (sessionId === undefined || !page || !message?.method) return yield* Effect.void;
    if (message.method === "Page.loadEventFired") {
      return yield* page.loaded ? Deferred.succeed(page.loaded, undefined) : Effect.void;
    }
    if (message.method === "Fetch.requestPaused") {
      const paused = Option.getOrUndefined(decodeRequestPaused(message.params));
      if (!paused) return yield* Effect.void;
      const body = page.body;
      const url = paused.request.url.split("#", 1)[0]!;
      if (url === PAGE_URL && body !== undefined) {
        return yield* fulfillPage(sessionId, paused.requestId, body);
      }
      // Subframes may show other sites covered by Local Network Access; the main frame stays on T3's page.
      const otherSiteFrame =
        paused.resourceType === "Document" &&
        paused.frameId !== page.mainFrameId &&
        !url.startsWith(`${PAGE_ORIGIN}/`);
      return yield* otherSiteFrame
        ? post("Fetch.continueRequest", { requestId: paused.requestId }, sessionId)
        : post(
            "Fetch.failRequest",
            { requestId: paused.requestId, errorReason: "AccessDenied" },
            sessionId,
          );
    }
    const consoleMessage = consoleMessageFromEvent(message.method, message.params);
    if (!consoleMessage) return yield* Effect.void;
    if (page.consoleMessages.length >= MAX_CONSOLE_MESSAGES) {
      page.omittedConsoleMessages += 1;
      return yield* Effect.void;
    }
    page.consoleMessages.push({
      level: consoleMessage.level,
      text: clipConsoleText(consoleMessage.text.replaceAll(PAGE_URL, PAGE_NAME)),
    });
    return yield* Effect.void;
  });

  // Startup aborts close the pipe; let stderr drain to recover the reason.
  const disconnect = Effect.gen(function* () {
    yield* Fiber.await(stderrReader).pipe(Effect.timeout("1 second"), Effect.ignore);
    const exit = yield* child.exitCode.pipe(
      Effect.map((code): { exitCode?: number; signal?: string; cause?: unknown } => ({
        exitCode: code,
      })),
      Effect.catch((error) => {
        const signal = EXIT_SIGNAL.exec(String(error.cause))?.[1];
        return Effect.succeed(signal === undefined ? { cause: error } : { signal, cause: error });
      }),
      Effect.timeoutOption("1 second"),
    );
    const error = new HtmlRenderBrowserError({
      reason: "the browser exited unexpectedly",
      output: stderrTail,
      ...Option.getOrElse(exit, () => ({})),
    });
    disconnected = error;
    const waiters = [...pending.values()];
    pending.clear();
    yield* Effect.forEach(waiters, ({ reply }) => Deferred.fail(reply, error), { discard: true });
    yield* Effect.forEach(
      pages.values(),
      (page) => (page.loaded ? Deferred.fail(page.loaded, error) : Effect.void),
      { discard: true },
    );
  });

  // Chunks may split messages; screenshot replies span many chunks.
  let partial: Array<string> = [];
  yield* child.getOutputFd(4).pipe(
    Stream.decodeText(),
    Stream.runForEach((text) => {
      const complete: Array<string> = [];
      let start = 0;
      for (let end = text.indexOf("\0"); end !== -1; end = text.indexOf("\0", start)) {
        partial.push(text.slice(start, end));
        complete.push(partial.join(""));
        partial = [];
        start = end + 1;
      }
      if (start < text.length) partial.push(text.slice(start));
      return Effect.forEach(complete, receive, { discard: true });
    }),
    Effect.ignore,
    Effect.andThen(disconnect),
    Effect.forkScoped,
  );

  // Signals can miss a confined browser (AppArmor in LXC), so ask it to quit first.
  // Runs before the spawn's release, which still signals a browser that stays up.
  yield* Effect.addFinalizer(() =>
    disconnected
      ? Effect.void
      : post("Browser.close", {}).pipe(
          Effect.andThen(child.exitCode),
          Effect.timeout("2 seconds"),
          Effect.ignore,
        ),
  );

  const send = Effect.fn("headlessChrome.send")(function* <A>(
    method: string,
    params: Record<string, unknown>,
    result: Schema.Decoder<A>,
    sessionId?: string,
  ) {
    if (disconnected) return yield* disconnected;
    const id = ++nextId;
    const reply = yield* Deferred.make<unknown, BrowserFailure>();
    pending.set(id, { method, reply });
    const message = encodeCdpCommand({ id, method, params, ...(sessionId ? { sessionId } : {}) });
    yield* Queue.offer(outgoing, new TextEncoder().encode(`${message}\0`));
    return yield* Deferred.await(reply).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(result)),
      Effect.mapError((error) =>
        error._tag === "HtmlRenderBrowserError"
          ? error
          : new HtmlRenderBrowserError({
              reason: `${method} returned an unexpected result`,
              cause: error,
            }),
      ),
    );
  });

  // Chrome's default context can stall Fetch interception during navigation.
  const { browserContextId } = yield* send(
    "Target.createBrowserContext",
    {},
    Schema.Struct({ browserContextId: Schema.String }),
  );

  const openPage = Effect.fnUntraced(function* (width: number, appearance: ThemeAppearance) {
    const { targetId } = yield* send(
      "Target.createTarget",
      { url: "about:blank", browserContextId },
      Schema.Struct({ targetId: Schema.String }),
    );
    const { sessionId } = yield* send(
      "Target.attachToTarget",
      { targetId, flatten: true },
      Schema.Struct({ sessionId: Schema.String }),
    );
    const events: PageEvents = {
      // A page target's id is its main frame's id.
      mainFrameId: targetId,
      body: undefined,
      loaded: undefined,
      consoleMessages: [],
      omittedConsoleMessages: 0,
    };
    pages.set(sessionId, events);
    yield* send("Page.enable", {}, Ignored, sessionId);
    yield* send("Runtime.enable", {}, Ignored, sessionId);
    yield* send("Log.enable", {}, Ignored, sessionId);
    yield* send(
      "Emulation.setEmulatedMedia",
      { features: [{ name: "prefers-color-scheme", value: appearance }] },
      Ignored,
      sessionId,
    );
    // Previews have no use for WebRTC, whose ICE servers can make the browser
    // resolve names outside the proxy. Runs before page scripts in every frame.
    yield* send(
      "Page.addScriptToEvaluateOnNewDocument",
      {
        source: "delete window.RTCPeerConnection; delete window.webkitRTCPeerConnection;",
        runImmediately: true,
      },
      Ignored,
      sessionId,
    );
    // Intercept T3's page and all document navigations to keep the main frame on it.
    yield* send(
      "Fetch.enable",
      {
        patterns: [
          { urlPattern: `${PAGE_ORIGIN}/*` },
          { urlPattern: "*", resourceType: "Document" },
        ],
      },
      Ignored,
      sessionId,
    );
    const setHeight = (height: number) =>
      send(
        "Emulation.setDeviceMetricsOverride",
        { width, height, deviceScaleFactor: 1, mobile: false },
        Ignored,
        sessionId,
      );
    yield* setHeight(VIEWPORT_HEIGHT);

    const load = Effect.fnUntraced(function* (
      body: Uint8Array,
      urlFragment: string,
      checkOverflow = false,
    ) {
      const loaded = yield* Deferred.make<void, BrowserFailure>();
      events.body = body;
      events.loaded = loaded;
      const navigation = yield* send(
        "Page.navigate",
        { url: `${PAGE_URL}${urlFragment}` },
        Navigation,
        sessionId,
      );
      if (navigation.errorText) {
        return yield* new HtmlRenderBrowserError({ reason: "the page could not be opened" });
      }
      yield* Deferred.await(loaded);
      yield* send(
        "Runtime.evaluate",
        { expression: SETTLE_EXPRESSION, awaitPromise: true },
        Ignored,
        sessionId,
      );
      const measured = yield* send(
        "Runtime.evaluate",
        { expression: MEASURE_EXPRESSION(checkOverflow), returnByValue: true },
        Measured,
        sessionId,
      );
      const value = measured.result.value;
      if (value.height >= VIEWPORT_HEIGHT) return { ...value, height: Math.ceil(value.height) };

      // scrollHeight has a viewport floor that can mask absolute content. Probe below it
      // after the fit check, freezing page scripts so resize handlers can't change the page.
      const short = yield* Effect.gen(function* () {
        yield* send("Emulation.setScriptExecutionDisabled", { value: true }, Ignored, sessionId);
        yield* setHeight(1);
        return yield* send(
          "Runtime.evaluate",
          { expression: "document.documentElement.scrollHeight", returnByValue: true },
          Schema.Struct({ result: Schema.Struct({ value: Schema.Finite }) }),
          sessionId,
        );
      }).pipe(
        Effect.onExit(() => setHeight(VIEWPORT_HEIGHT).pipe(Effect.asVoid)),
        Effect.onExit(() =>
          send("Emulation.setScriptExecutionDisabled", { value: false }, Ignored, sessionId).pipe(
            Effect.asVoid,
          ),
        ),
      );
      return { ...value, height: Math.ceil(Math.max(value.height, short.result.value)) };
    });

    const readText = send(
      "Runtime.evaluate",
      {
        // A non-rendered body falls back to raw text, including script source.
        expression: String.raw`document.documentElement.checkVisibility() &&
          document.body && getComputedStyle(document.body).display !== "none"
          ? document.body.innerText.replace(/\s+/g, " ").trim().slice(0, 65536)
          : ""`,
        returnByValue: true,
        timeout: TEXT_READ_TIMEOUT_MS,
      },
      Schema.Struct({
        result: Schema.Struct({ value: Schema.String.check(Schema.isMaxLength(65_536)) }),
      }),
      sessionId,
    ).pipe(
      Effect.map(({ result }) => result.value),
      // Chrome's evaluation timeout excludes time waiting for a busy renderer to reply.
      Effect.timeout(TEXT_READ_TIMEOUT_MS),
      Effect.orElseSucceed(() => ""),
    );

    const screenshot = (height: number) =>
      send(
        "Page.captureScreenshot",
        {
          format: "png",
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width, height, scale: 1 },
        },
        Schema.Struct({ data: Schema.String }),
        sessionId,
      ).pipe(Effect.map(({ data }) => data));

    const consoleMessages = (): ReadonlyArray<ConsoleMessage> =>
      events.omittedConsoleMessages === 0
        ? [...events.consoleMessages]
        : [
            ...events.consoleMessages,
            {
              level: "warning",
              text: `${events.omittedConsoleMessages} more console messages were omitted.`,
            },
          ];

    const close = send("Target.closeTarget", { targetId }, Ignored).pipe(
      Effect.ensuring(Effect.sync(() => pages.delete(sessionId))),
      Effect.ignore,
    );

    return { load, readText, screenshot, consoleMessages, close };
  });

  // Each capture opens one page per browser, so this note belongs to that page alone.
  const fakeIpNote = (): ReadonlyArray<ConsoleMessage> =>
    [...proxy.fakeIpHosts].map(([host, address]) => ({
      level: "warning",
      text: clipConsoleText(
        `DNS returned blocked 198.18.0.0/15 addresses, which may come from Clash or Mihomo fake-IP DNS. Inline the resource, add its host to fake-ip-filter, or switch DNS to redir-host. Affected host: ${host} (${address})`,
      ),
    }));

  return { openPage, fakeIpNote };
});

const scratchDirectory = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* Effect.acquireRelease(
    fileSystem.makeTempDirectory({ prefix: "t3-html-preview-" }),
    (directory) => fileSystem.remove(directory, { recursive: true }).pipe(Effect.ignore),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new HtmlRenderBrowserError({ reason: "a temporary directory could not be created", cause }),
    ),
  );
});

export const captureHtmlScreenshot = Effect.fn("headlessChrome.captureHtmlScreenshot")(
  function* (input: {
    readonly executable: string;
    readonly noSandbox: boolean;
    readonly html: string;
    readonly width: number;
    readonly urlFragment: string;
    readonly appearance: ThemeAppearance;
  }) {
    const path = yield* Path.Path;
    const directory = yield* scratchDirectory;
    const browser = yield* launchBrowser({
      executable: input.executable,
      noSandbox: input.noSandbox,
      profileDirectory: path.join(directory, "profile"),
    });
    const page = yield* browser.openPage(input.width, input.appearance);
    const { height: contentHeight } = yield* page.load(pageBody(input.html), input.urlFragment);
    const capturedHeight = Math.max(1, Math.min(contentHeight, MAX_CAPTURE_HEIGHT));
    const png = yield* page.screenshot(capturedHeight);
    return {
      png,
      contentHeight,
      capturedHeight,
      consoleMessages: [...page.consoleMessages(), ...browser.fakeIpNote()],
    };
  },
  Effect.scoped,
  Effect.timeoutOrElse({
    duration: CAPTURE_TIMEOUT,
    orElse: () =>
      Effect.fail(
        new HtmlRenderBrowserError({
          reason: `the page did not finish loading within ${CAPTURE_TIMEOUT}`,
        }),
      ),
  }),
);

/** Fresh load per width, since pages may lay out only at load. */
export const measureHtmlRender = Effect.fn("headlessChrome.measureHtmlRender")(function* (input: {
  readonly executable: string;
  readonly noSandbox: boolean;
  readonly html: string;
  readonly widths: ReadonlyArray<number>;
  readonly checkPhoneFit: boolean;
  readonly onMeasure: (width: number, measurement: PageMeasurement) => void;
  readonly urlFragment: string;
}) {
  const path = yield* Path.Path;
  const directory = yield* scratchDirectory;
  const browser = yield* launchBrowser({
    executable: input.executable,
    noSandbox: input.noSandbox,
    profileDirectory: path.join(directory, "profile"),
  });
  const body = pageBody(input.html);
  let text = "";
  yield* Effect.forEach(
    input.widths,
    (width) =>
      browser.openPage(width, "dark").pipe(
        Effect.flatMap((page) =>
          Effect.gen(function* () {
            const measurement = yield* page.load(
              body,
              input.urlFragment,
              input.checkPhoneFit && width <= HTML_RENDER_MAX_PHONE_WIDTH,
            );
            input.onMeasure(width, measurement);
            if (width === HTML_RENDER_COLUMN_WIDTH) text = yield* page.readText;
          }).pipe(Effect.ensuring(page.close)),
        ),
      ),
    { concurrency: MEASURE_CONCURRENCY, discard: true },
  );
  return text;
}, Effect.scoped);
