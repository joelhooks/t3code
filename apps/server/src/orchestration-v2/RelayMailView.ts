import { RelayMail } from "@t3tools/contracts/forkOrchestration";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ProcessRunner from "../processRunner.ts";

const decodeArgv = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NonEmptyArray(Schema.String)),
);
const decodeRows = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(RelayMail)));

export function configuredCommand(env: NodeJS.ProcessEnv) {
  const value = env.T3CODE_RELAY_MAIL_VIEW_COMMAND?.trim();
  if (!value) return undefined;
  const argv = value.startsWith("[") ? Option.getOrUndefined(decodeArgv(value)) : [value];
  if (!argv?.[0]?.trim()) return undefined;
  return { command: argv[0], args: argv.slice(1) };
}

export class RelayMailView extends Context.Service<
  RelayMailView,
  { readonly read: (threadId: ThreadId) => Effect.Effect<readonly RelayMail[]> }
>()("t3/orchestration-v2/RelayMailView") {}

const make = Effect.gen(function* () {
  const runner = yield* ProcessRunner.ProcessRunner;
  const command = configuredCommand(yield* HostProcess.Environment);
  const read = Effect.fn("RelayMailView.read")(
    function* (threadId: ThreadId) {
      if (!command) return [];
      const result = yield* runner.run({
        ...command,
        env: { T3CODE_THREAD_ID: threadId },
        timeout: "3 seconds",
        maxOutputBytes: 512 * 1024,
      });
      if (result.code !== 0 || result.stdoutInvalidUtf8) return [];
      const rows = yield* decodeRows(result.stdout);
      return rows.filter((row) => row.threadId === threadId);
    },
    Effect.orElseSucceed(() => []),
  );
  return RelayMailView.of({ read });
});

export const layer = Layer.effect(RelayMailView, make).pipe(Layer.provide(ProcessRunner.layer));
