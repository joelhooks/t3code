// oxlint-disable effecttsgo/node-builtin-import -- a reference's default is made synchronously.
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";

/**
 * Random, made once per server process and kept in memory only, so clients can tell a restart from
 * a lost connection. It must stay meaningless: no start time, process number or host name.
 */
export const ServerRunId = Context.Reference<string>("t3/serverRunId", {
  defaultValue: () => NodeCrypto.randomUUID(),
});
