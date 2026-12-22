// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- Loaded by `node --import` before the server, to replace the clock that Effect reads.
/**
 * Lets a test move a real server's clock forward, as a machine that slept would find it. Timers keep
 * running in real time, so whatever waits for a time still has to notice that it has passed.
 */
import * as NodeFS from "node:fs";

const path = process.env.T3_REAL_SERVER_CLOCK ?? "";
const RealDate = Date;
let offset = 0;

const read = () => {
  let next: number;
  try {
    next = Number(NodeFS.readFileSync(path, "utf8"));
  } catch {
    // No test has moved it yet.
    return;
  }
  if (next === offset) return;
  offset = next;
  NodeFS.writeFileSync(`${path}.seen`, String(offset));
};

globalThis.Date = new Proxy(RealDate, {
  construct: (target, args, newTarget) =>
    Reflect.construct(target, args.length === 0 ? [target.now() + offset] : args, newTarget),
  get: (target, key) => (key === "now" ? () => target.now() + offset : Reflect.get(target, key)),
});

read();
setInterval(read, 20).unref();
