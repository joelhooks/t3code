// oxlint-disable effecttsgo/node-builtin-import -- a plain HTTP server and CGI child, outside what is tested
import * as Effect from "effect/Effect";
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeZlib from "node:zlib";

/** One request as github.com's Git server would see it. */
export interface FakeGitRequest {
  /** `GET /acme/web.git/info/refs?service=git-receive-pack`. */
  readonly line: string;
  readonly authorization: string | undefined;
  readonly headers: NodeHttp.IncomingHttpHeaders;
}

export interface FakeGitHubGitOptions {
  /** The directory whose `acme/web.git` it serves. */
  readonly root: string;
  /** Whether a login may be used now; anything else is answered 401. */
  readonly accepts: (token: string) => boolean;
  /** Answers a request itself, with a status and headers. */
  readonly answer?: (
    request: FakeGitRequest,
  ) => { readonly status: number; readonly headers?: Record<string, string> } | undefined;
}

/** Waits for a push to have been sent whole, rather than only asked about. */
export const isPush = ({ line }: FakeGitRequest) =>
  line.startsWith("POST ") && line.endsWith("/git-receive-pack");

const tokenOf = (authorization: string | undefined): string | null => {
  const basic = /^Basic (.+)$/.exec(authorization ?? "")?.[1];
  const [user, token] =
    basic === undefined ? [] : Buffer.from(basic, "base64").toString("utf8").split(":");
  return user === "x-access-token" && token !== undefined ? token : null;
};

/** Git over real HTTP on this machine, from Git's own server program. */
export const makeFakeGitHubGit = Effect.fn("makeFakeGitHubGit")(function* (
  options: FakeGitHubGitOptions,
) {
  const requests: Array<FakeGitRequest> = [];
  const serving = new Set<Promise<void>>();
  const server = NodeHttp.createServer((request, response) => {
    const seen: FakeGitRequest = {
      line: `${request.method} ${request.url}`,
      authorization: request.headers.authorization,
      headers: request.headers,
    };
    requests.push(seen);
    const answered = options.answer?.(seen);
    if (answered !== undefined) {
      request.resume();
      response.writeHead(answered.status, answered.headers).end();
      return;
    }
    const token = tokenOf(seen.authorization);
    if (token === null || !options.accepts(token)) {
      request.resume();
      response.writeHead(401, { "WWW-Authenticate": 'Basic realm="GitHub"' }).end();
      return;
    }
    const url = new URL(request.url!, "http://localhost");
    const child = NodeChildProcess.spawn("git", ["http-backend"], {
      env: {
        PATH: process.env["PATH"],
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_PROJECT_ROOT: options.root,
        GIT_HTTP_EXPORT_ALL: "1",
        REMOTE_USER: "x-access-token",
        REQUEST_METHOD: request.method,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
      },
      stdio: ["pipe", "pipe", "ignore"],
      detached: true,
    });
    serving.add(new Promise((resolve) => child.once("close", () => resolve())));
    child.stdin.on("error", () => {});
    (request.headers["content-encoding"] === "gzip"
      ? request.pipe(NodeZlib.createGunzip())
      : request
    ).pipe(child.stdin);
    let head: Buffer | null = Buffer.alloc(0);
    child.stdout.on("data", (chunk: Buffer) => {
      if (head === null) {
        response.write(chunk);
        return;
      }
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) return;
      const headers = head
        .subarray(0, end)
        .toString("utf8")
        .split("\r\n")
        .map((line) => line.split(/:\s*(.*)/s) as [string, string]);
      const status = headers.find(([name]) => name.toLowerCase() === "status")?.[1];
      response.writeHead(
        status === undefined ? 200 : Number.parseInt(status, 10),
        Object.fromEntries(headers.filter(([name]) => name.toLowerCase() !== "status")),
      );
      response.write(head.subarray(end + 4));
      head = null;
    });
    child.on("close", () => response.end());
    // Git's own hooks and helpers too, which would still be writing when the test tidies up.
    response.on("close", () => {
      if (child.exitCode !== null || child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Gone by itself just now.
      }
    });
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(0, "127.0.0.1", () => resume(Effect.void));
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
        server.closeAllConnections();
      }).pipe(Effect.andThen(Effect.promise(() => Promise.all(serving)))),
  );
  const { port } = server.address() as NodeNet.AddressInfo;
  return { address: `http://127.0.0.1:${port}`, requests };
});
