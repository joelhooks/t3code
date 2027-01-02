import { expect, it } from "@effect/vitest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Observe HTTP/1.1 socket reuse across two responses.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as Socket from "effect/socket/Socket";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { LOCAL_DEVICE_HOST_ID } from "@t3tools/contracts/device";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import {
  expectReset,
  failVerification,
  mediaServer,
  openViewer,
  sessionLifetime,
} from "../../testkit/MediaSocket.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DeviceHost from "./DeviceHost.ts";
import * as DeviceHubProxy from "./DeviceHubProxy.ts";
import * as DeviceService from "./DeviceService.ts";

const makeTestDeviceHost = (origin: string): DeviceHost.DeviceHost["Service"] => {
  const unexpected = Effect.die("Unexpected device operation");
  const ready: DeviceHost.DeviceHostReady = {
    nodePath: "node",
    hub: { origin },
    devices: {
      list: Effect.succeed({ devices: [], detail: undefined }),
      boot: () => unexpected,
      attach: () => unexpected,
      shutdown: () => unexpected,
      screenshot: () => unexpected,
    },
    run: () => unexpected,
    helpers: { serveSimAxSettings: null, serveSimCli: null },
  };
  return DeviceHost.DeviceHost.of({
    id: LOCAL_DEVICE_HOST_ID,
    label: "This machine",
    summary: Effect.succeed({
      id: LOCAL_DEVICE_HOST_ID,
      kind: "local",
      label: "This machine",
      hubInstalled: true,
      agentDeviceInstalled: true,
      platforms: [
        { platform: "ios", available: true },
        { platform: "android", available: true },
      ],
    }),
    platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
    ensureReady: () => Effect.succeed(ready),
    ensureAgentReady: () => unexpected,
    current: Effect.succeed(ready),
    stopAgent: Effect.void,
    stop: Effect.void,
  });
};

const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-device-hub-stream-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const serveProxy = (port: number) =>
  Effect.gen(function* () {
    const host = makeTestDeviceHost(`http://127.0.0.1:${port}`);
    const layerDevices = Layer.effect(
      DeviceService.DeviceService,
      DeviceService.makeWithHosts(new Map([[host.id, host]])),
    ).pipe(
      Layer.provide(ServerSettings.layerTest({ enableDeviceSupport: true })),
      Layer.provide(NodeCrypto.layer),
    );
    const server = mediaServer();
    const services = yield* Layer.build(
      HttpRouter.serve(DeviceHubProxy.layer, { disableListenLog: true }).pipe(
        Layer.provideMerge(server.layer),
        Layer.provide(FetchHttpClient.layer),
        Layer.provideMerge(layerAuth),
        Layer.provide(layerDevices),
      ),
    );

    const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
    const sessions = Context.get(services, SessionStore.SessionStore);

    const origin = HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address);
    return {
      auth,
      sessions,
      origin,
      socket: server.socket,
      sql: Context.get(services, SqlClient.SqlClient),
    };
  });

it.effect.each(["revocation", "verification failure", "client close"])(
  "preserves binary input and admission frames until %s",
  (reason) =>
    Effect.gen(function* () {
      const hub = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeWS.WebSocketServer({ port: 0 })),
        (server) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                for (const client of server.clients) client.terminate();
                server.close(() => resolve());
              }),
          ),
      );
      if (!hub.address())
        yield* Effect.promise(() => new Promise<void>((resolve) => hub.once("listening", resolve)));
      const address = hub.address();
      if (typeof address !== "object" || !address) throw new Error("Missing hub port");
      const upstreamClosed = Promise.withResolvers<void>();
      hub.on("connection", (socket) => {
        socket.once("close", upstreamClosed.resolve);
        socket.send(Uint8Array.of(0x83));
        socket.on("message", (data, binary) => socket.send(data, { binary }));
      });

      const { auth, sessions, origin, socket, sql } = yield* serveProxy(address.port);
      const session = yield* auth.issueSession({
        scopes: [AuthOrchestrationOperateScope],
        ttl: sessionLifetime,
      });
      const { ticket } = yield* auth.issueWebSocketTicket(session, { use: "media" });

      const { client, peer, frame } = yield* openViewer(
        `${origin.replace(/^http/, "ws")}/api/device-hub/vendor/serve-sim/helper/ws?device=test&wsTicket=${encodeURIComponent(Redacted.value(ticket))}`,
      );
      const frames = [Array.from(frame)];
      const received = Promise.withResolvers<void>();
      client.on("message", (data: Buffer) => {
        frames.push(Array.from(data));
        if (frames.length === 3) received.resolve();
      });
      client.send(Uint8Array.of(0x03, 1));
      client.send(Uint8Array.of(0x03, 2));
      yield* Effect.promise(() => received.promise);
      expect(frames).toEqual([[0x83], [0x03, 1], [0x03, 2]]);

      const connection = yield* socket;
      if (reason === "client close") {
        using reset = vi.spyOn(connection, "resetAndDestroy");
        const closed = new Promise<number>((resolve) => client.once("close", resolve));
        client.close(1000);
        expect(yield* Effect.promise(() => closed)).toBe(1000);
        expect(reset).not.toHaveBeenCalled();
      } else {
        yield* expectReset(
          connection,
          peer,
          Effect.sync(() => client.send(Buffer.alloc(4096))),
          reason === "revocation" ? sessions.revoke(session.sessionId) : failVerification(sql),
        );
      }
      yield* Effect.promise(() => upstreamClosed.promise);
    }),
);

const pictureStream = Effect.gen(function* () {
  const picture = Promise.withResolvers<NodeHttp.ServerResponse>();
  const next = Promise.withResolvers<NodeHttp.ServerResponse>();
  const hub = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeHttp.Server>((resolve) => {
          const server = NodeHttp.createServer((request, reply) => {
            if (request.url === "/api/devices") {
              reply.write("devices");
              next.resolve(reply);
            } else {
              reply.writeHead(200, { "content-type": "multipart/x-mixed-replace; boundary=frame" });
              reply.write("--frame\r\nContent-Length: 3\r\n\r\none\r\n");
              picture.resolve(reply);
            }
          });
          server.listen(0, "127.0.0.1", () => resolve(server));
        }),
    ),
    (server) =>
      Effect.sync(() => {
        server.close();
        server.closeAllConnections();
      }),
  );
  const { port } = hub.address() as NodeNet.AddressInfo;
  const proxy = yield* serveProxy(port);
  const agent = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeHttp.Agent({ keepAlive: true, maxSockets: 1 })),
    (agent) => Effect.sync(() => agent.destroy()),
  );
  const get = (path: string) =>
    Effect.gen(function* () {
      const session = yield* proxy.auth.issueSession({
        scopes: [AuthOrchestrationReadScope],
        ttl: sessionLifetime,
      });
      const response = yield* Effect.promise(
        () =>
          new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
            NodeHttp.get(
              `${proxy.origin}/api/device-hub${path}`,
              {
                agent,
                headers: { authorization: `Bearer ${session.token}` },
              },
              resolve,
            ).once("error", reject);
          }),
      );
      expect(response.statusCode).toBe(200);
      const peer = response.socket;
      const first = Promise.withResolvers<void>();
      const finished = Promise.withResolvers<string>();
      let body = "";
      response.on("data", (chunk) => {
        body += chunk;
        first.resolve();
      });
      response.once("end", () => finished.resolve(body));
      yield* Effect.promise(() => first.promise);
      return { peer, session, body: Effect.promise(() => finished.promise) };
    });
  const stream = yield* get("/vendor/serve-sim/helper/device/stream.mjpeg");
  return {
    ...proxy,
    ...stream,
    get,
    picture: yield* Effect.promise(() => picture.promise),
    next: Effect.promise(() => next.promise),
  };
});

it.effect.each(["revocation", "expiry", "verification failure"])(
  "resets a stalled picture stream on %s",
  (reason) =>
    Effect.gen(function* () {
      const { socket, peer, sessions, session, sql, picture } = yield* pictureStream;
      yield* expectReset(
        yield* socket,
        peer,
        Effect.sync(() => {
          picture.write("--frame\r\nContent-Length: 4096\r\n\r\n" + "x".repeat(4096) + "\r\n");
        }),
        reason === "expiry"
          ? TestClock.adjust(sessionLifetime)
          : reason === "revocation"
            ? sessions.revoke(session.sessionId)
            : failVerification(sql),
      );
    }),
);

it.effect("keeps the reused HTTP connection alive when the earlier picture session ends", () =>
  Effect.gen(function* () {
    const stream = yield* pictureStream;
    const connection = yield* stream.socket;
    using reset = vi.spyOn(connection, "resetAndDestroy");
    stream.picture.end();
    expect(yield* stream.body).toContain("one");
    const next = yield* stream.get("/api/devices");
    expect(next.peer).toBe(stream.peer);
    expect(next.peer.destroyed).toBe(false);
    yield* stream.sessions.revoke(stream.session.sessionId);
    (yield* stream.next).end(" complete");
    expect(yield* next.body).toBe("devices complete");
    expect(connection.destroyed).toBe(false);
    expect(reset).not.toHaveBeenCalled();
  }),
);

it.live("closes an upstream socket that is still connecting without an unhandled error", () =>
  Effect.gen(function* () {
    const dialed = Promise.withResolvers<NodeNet.Socket>();
    // Accepts the connection and never answers the WebSocket handshake.
    const hub = yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<NodeNet.Server>((resolve) => {
            const server = NodeNet.createServer((socket) => dialed.resolve(socket));
            server.listen(0, "127.0.0.1", () => resolve(server));
          }),
      ),
      (server) =>
        Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
    const address = hub.address();
    if (typeof address !== "object" || !address) throw new Error("Missing hub port");
    // Handshake headers, as Simlock's routes send, select the `ws` package over the global WebSocket.
    const upstream = yield* Socket.makeWebSocket(`ws://127.0.0.1:${address.port}`, {
      headers: { authorization: "Bearer test" },
    }).pipe(Effect.provide(DeviceHubProxy.upstreamWebSocketConstructor));
    const reading = yield* Effect.forkChild(
      Effect.scoped(Effect.flatMap(upstream.reader, ({ pull }) => pull)),
    );
    const connection = yield* Effect.promise(() => dialed.promise);
    const abandoned = new Promise<void>((resolve) => connection.once("close", () => resolve()));
    connection.resume();
    yield* Fiber.interrupt(reading);
    yield* Effect.promise(() => abandoned);
  }),
);
