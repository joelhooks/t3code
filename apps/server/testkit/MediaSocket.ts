import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as TestClock from "effect/testing/TestClock";
import type * as SqlClient from "effect/sql/SqlClient";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Inspect the TCP socket accepted by the test server.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import { vi } from "vite-plus/test";

export const sessionLifetime = Duration.minutes(1);

export const mediaServer = () => {
  const server = NodeHttp.createServer();
  const connected = Promise.withResolvers<NodeNet.Socket>();
  server.once("connection", connected.resolve);
  return {
    layer: NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: 0 }),
    socket: Effect.promise(() => connected.promise),
  };
};

export const openViewer = (url: string) =>
  Effect.gen(function* () {
    const client = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeWS.WebSocket(url)),
      (client) => Effect.sync(() => client.terminate()),
    );
    const transport = Promise.withResolvers<NodeNet.Socket>();
    client.once("upgrade", (response) => transport.resolve(response.socket));
    const first = Promise.withResolvers<Buffer>();
    client.once("message", (data: Buffer) => first.resolve(data));
    client.once("error", first.reject);
    const frame = yield* Effect.promise(() => first.promise);
    return { client, frame, peer: yield* Effect.promise(() => transport.promise) };
  });

// Make the next deadline check fail in the fixture's in-memory session store.
export const failVerification = (sql: SqlClient.SqlClient) =>
  sql`ALTER TABLE auth_sessions RENAME TO unavailable_sessions`.pipe(
    Effect.orDie,
    Effect.andThen(TestClock.adjust(sessionLifetime)),
  );

export const expectReset = <E>(
  socket: NodeNet.Socket,
  peer: NodeNet.Socket,
  sendFrame: Effect.Effect<unknown>,
  endSession: Effect.Effect<unknown, E>,
) =>
  Effect.gen(function* () {
    peer.pause();
    const written = socket.bytesWritten;
    const read = peer.bytesRead;
    const stopped = Promise.withResolvers<void>();
    socket.once("close", () => stopped.resolve());
    const closed = Promise.withResolvers<void>();
    peer.once("close", () => closed.resolve());
    let error: string | undefined;
    peer.once("error", (cause: NodeJS.ErrnoException) => {
      error = cause.code;
    });

    // Keep one real frame queued in Node, independent of the OS receive window.
    socket.cork();
    const queued = Promise.withResolvers<void>();
    const write = socket.write.bind(socket);
    using _observer = vi.spyOn(socket, "write").mockImplementation((...args) => {
      const result = write(...args);
      queued.resolve();
      return result;
    });
    yield* sendFrame;
    yield* Effect.promise(() => queued.promise);
    expect(socket.writableLength).toBeGreaterThan(0);
    yield* endSession;
    yield* Effect.promise(() => stopped.promise);
    expect(socket.bytesWritten - written).toBe(0);
    peer.resume();
    yield* Effect.promise(() => closed.promise);
    expect(error).toBe("ECONNRESET");
    expect(peer.bytesRead - read).toBe(0);
  });
