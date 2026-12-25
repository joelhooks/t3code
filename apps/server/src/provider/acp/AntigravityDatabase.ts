import * as NodeWorkerThreads from "node:worker_threads";

// A turn waits for its read, so a disk that never answers must not hold it for good.
const READ_LIMIT_MS = 10_000;

type Row = Readonly<Record<string, unknown>>;
type Reply = { readonly rows: ReadonlyArray<Row> } | { readonly error: string };

/** Rows of one read-only query. `limits` stops after the row that passes one of them. */
export type AntigravityQuery = (
  sql: string,
  params?: ReadonlyArray<string | number>,
  limits?: { readonly rows: number; readonly bytes: number },
) => Promise<ReadonlyArray<Row>>;

// Inline source also runs in bundles and single-executable builds, which have no module files.
const workerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
let database;
parentPort.on("message", (request) => {
  if (request === "close") {
    try { database?.close(); } catch {}
    parentPort.close();
    return;
  }
  try {
    if (database === undefined) {
      database = new DatabaseSync(workerData, { readOnly: true });
      database.exec("PRAGMA busy_timeout = 100");
    }
    const { sql, params, limits } = request;
    const rows = [];
    let bytes = 0;
    for (const row of database.prepare(sql).iterate(...params)) {
      rows.push(row);
      for (const key in row) if (ArrayBuffer.isView(row[key])) bytes += row[key].byteLength;
      if (limits !== undefined && (rows.length > limits.rows || bytes > limits.bytes)) break;
    }
    parentPort.postMessage({ rows });
  } catch (error) {
    parentPort.postMessage({ error: String(error?.message ?? error) });
  }
});
`;

/**
 * Reads an Antigravity session database on a thread of its own. Opening one can create files beside
 * it, and that waits while the disk is busy: on the main thread it held every client for 2.6 s.
 * Rejects when the file cannot be read, stays locked, or takes longer than ten seconds.
 */
export async function readAntigravityDatabase<A>(
  file: string,
  read: (query: AntigravityQuery) => Promise<A>,
  { signal, limitMs = READ_LIMIT_MS }: { signal?: AbortSignal; limitMs?: number } = {},
): Promise<A> {
  const limit = AbortSignal.timeout(limitMs);
  const stop = signal === undefined ? limit : AbortSignal.any([signal, limit]);
  stop.throwIfAborted();
  const worker = new NodeWorkerThreads.Worker(workerSource, { eval: true, workerData: file });
  worker.unref();
  const failed = new Promise<never>((_resolve, reject) => {
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error("The database reader stopped.")));
    stop.addEventListener("abort", () => reject(stop.reason), { once: true });
  });
  const query: AntigravityQuery = async (sql, params = [], limits) => {
    const reply = new Promise<Reply>((resolve) => worker.once("message", resolve));
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
    worker.postMessage({ sql, params, limits });
    const answer = await Promise.race([reply, failed]);
    if ("error" in answer) throw new Error(answer.error);
    return answer.rows;
  };
  try {
    const result = await Promise.race([read(query), failed]);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
    worker.postMessage("close");
    return result;
  } catch (cause) {
    // Not awaited: a thread stuck on the disk ends only when the disk answers.
    void worker.terminate();
    throw cause;
  }
}
