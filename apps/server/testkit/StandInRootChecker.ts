// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- a small socket server that also runs by hand
// Stands in for rat-sudo in tests and test servers. It speaks PROTOCOL.md and checks signatures,
// but it runs nothing: every approved command "prints" the same made-up line.
// By hand: `node apps/server/testkit/StandInRootChecker.ts <socket> <T3 Code's phone-key.pub>`.
// It takes whatever key is in that file, as if the setup program had just been run.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { decodeFields, encodeMessage } from "../src/rootRequests/RootChecker.ts";

type Fields = ReadonlyArray<readonly [name: string, value: string | Uint8Array]>;

export interface StandInOptions {
  readonly machineId?: string;
  /** Without a key every signature counts. */
  readonly publicKey?: string | (() => string | undefined);
  /** Ends an unanswered request, as the real one does after ten minutes. Unset, `expire` does. */
  readonly expireAfterMs?: number;
  /** Answers an approved command. By default it succeeds at once. Null leaves it running. */
  readonly run?: () => Fields | null;
}

const spkiPrefix = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d030107034200", "hex");
const signatureHolds = (publicKey: string | undefined, request: Buffer, signature: Buffer) =>
  publicKey === undefined ||
  NodeCrypto.verify(
    "sha256",
    request,
    {
      key: NodeCrypto.createPublicKey({
        key: Buffer.concat([spkiPrefix, Buffer.from(publicKey, "base64")]),
        format: "der",
        type: "spki",
      }),
      dsaEncoding: "der",
    },
    signature,
  );

export const standInDone = (output: string, end: Partial<Record<string, string>> = {}): Fields => [
  ["type", "done"],
  ["exit", end.exit ?? "0"],
  ["signal", end.signal ?? ""],
  ["timed-out", end["timed-out"] ?? "no"],
  ["cut", end.cut ?? "0"],
  ["output", output],
];

/** One request at a time, as the real one. `approved` lists what it would have run. */
export const startStandInRootChecker = (socketPath: string, options: StandInOptions = {}) => {
  const machineId = options.machineId ?? "ab".repeat(32);
  const pinned = () =>
    typeof options.publicKey === "function" ? options.publicKey() : options.publicKey;
  const approved: Array<string> = [];
  const connections = new Set<NodeNet.Socket>();
  const started = Deferred.makeUnsafe<void>();
  const left = Deferred.makeUnsafe<void>();
  let holder: NodeNet.Socket | undefined;
  const expire = () =>
    holder?.end(
      encodeMessage([
        ["type", "refused"],
        ["code", "expired"],
        ["why", "Nobody approved within 10 minutes."],
      ]),
    );

  const server = NodeNet.createServer((socket) => {
    connections.add(socket);
    let pending = Buffer.alloc(0);
    let request: { readonly bytes: Buffer; readonly command: string } | undefined;
    const send = (fields: Fields) => socket.write(encodeMessage(fields));
    const refuse = (code: string, why: string) =>
      socket.end(
        encodeMessage([
          ["type", "refused"],
          ["code", code],
          ["why", why],
        ]),
      );

    const receive = (fields: ReadonlyArray<readonly [string, Buffer]>) => {
      const all = (name: string) =>
        fields.flatMap(([field, value]) => (field === name ? [value.toString()] : []));
      const [type] = all("type");
      if (type === "who") {
        const publicKey = pinned();
        return socket.end(
          encodeMessage([
            ["type", "identity"],
            ["machine-id", publicKey === undefined ? "" : machineId],
            ["machine", publicKey === undefined ? "" : "stand-in"],
            [
              "fingerprint",
              publicKey === undefined
                ? ""
                : NodeCrypto.createHash("sha256")
                    .update(Buffer.from(publicKey, "base64"))
                    .digest("hex"),
            ],
          ]),
        );
      }
      if (type === "ask") {
        if (holder !== undefined)
          return refuse("busy", "Another request is waiting. Ask again later.");
        const [program = ""] = all("program");
        if (program !== "/usr/bin/systemctl")
          return refuse("not-allowed", `${program} is not on the list.`);
        holder = socket;
        if (options.expireAfterMs !== undefined) {
          const timer = setTimeout(expire, options.expireAfterMs);
          socket.on("close", () => clearTimeout(timer));
        }
        const created = Math.floor(Date.now() / 1000);
        const bytes = encodeMessage([
          ["machine-id", machineId],
          ["machine", "stand-in"],
          ["nonce", NodeCrypto.randomBytes(32).toString("hex")],
          ["created", String(created)],
          ["expires", String(created + 600)],
          ["uid", "1000"],
          ["user", "demo"],
          ["run-as", "root"],
          ["cwd", "/"],
          ["program", program],
          ...all("arg").map((arg) => ["arg", arg] as const),
          ["env", "LANG=C.UTF-8"],
          ["env", "PATH=/usr/bin"],
          ["stdin", "empty"],
          ["thread", all("thread")[0] ?? ""],
          ["reason", all("reason")[0] ?? ""],
        ]).subarray(4);
        request = {
          bytes: Buffer.concat([Buffer.from("rat-sudo-request-v1\n"), bytes]),
          command: [program, ...all("arg")].join(" "),
        };
        return send([
          ["type", "request"],
          ["request", request.bytes],
        ]);
      }
      if (type === "declined") return refuse("declined", "The user said no.");
      if (type === "signature" && request !== undefined) {
        const signature = fields.find(([name]) => name === "signature")![1];
        if (!signatureHolds(pinned(), request.bytes, signature))
          return refuse("bad-signature", "The signature doesn't hold for this request.");
        approved.push(request.command);
        Effect.runFork(Deferred.succeed(started, undefined));
        const answer = options.run === undefined ? standInDone("made-up output\n") : options.run();
        return answer === null ? undefined : socket.end(encodeMessage(answer));
      }
      return refuse("malformed", "That message isn't in the protocol.");
    };

    socket.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32BE(0)) {
        const end = 4 + pending.readUInt32BE(0);
        receive(decodeFields(pending.subarray(4, end)) ?? []);
        pending = pending.subarray(end);
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      connections.delete(socket);
      if (holder !== socket) return;
      holder = undefined;
      Effect.runFork(Deferred.succeed(left, undefined));
    });
  });
  NodeFS.rmSync(socketPath, { force: true });
  server.listen(socketPath);
  return {
    approved,
    /** Done once the first command was approved. */
    started: Deferred.await(started),
    /** Done once the first request's connection is gone. */
    left: Deferred.await(left),
    /** Ends the waiting request, as the real one does after ten minutes. */
    expire,
    /** Cuts every open connection, as a crash of the checker would. */
    cut: () => connections.forEach((socket) => socket.destroy()),
    close: () => {
      connections.forEach((socket) => socket.destroy());
      server.close();
    },
  };
};

if (import.meta.main) {
  const [socketPath, keyFile] = process.argv.slice(2);
  if (socketPath === undefined || keyFile === undefined)
    throw new Error("Name the socket to listen on and the phone's key file.");
  startStandInRootChecker(socketPath, {
    expireAfterMs: 10 * 60 * 1000,
    publicKey: () =>
      NodeFS.existsSync(keyFile) ? NodeFS.readFileSync(keyFile, "utf8").trim() : undefined,
  });
  process.stdout.write(`Stand-in root checker on ${socketPath}. It runs nothing.\n`);
}
