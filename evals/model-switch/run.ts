#!/usr/bin/env node
// An eval script, not server code: it writes its results directly.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { advertisedJsonSchema } from "../../apps/server/src/mcp/advertisedJsonSchema.ts";
import { OrchestratorToolkit } from "../../apps/server/src/mcp/toolkits/orchestrator/tools.ts";
import { ThreadToolkit } from "../../apps/server/src/mcp/toolkits/thread/tools.ts";
import { proxyConfig } from "../shared/proxy.ts";
import { cases, hasPassingMajority, type Call, type Case } from "./cases.ts";
import { switchPrompt } from "./prompt.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string", multiple: true },
    case: { type: "string", multiple: true },
    samples: { type: "string", default: "3" },
    concurrency: { type: "string", default: "6" },
    baseline: { type: "string" },
    /** A folder with one `<case>.txt` prompt each, to run other text through the same grader. */
    prompts: { type: "string" },
  },
});
if (!values.out) throw new Error("Use --out <directory> [--model <id>] [--case <id>].");
const outDirectory = values.out;
const models = values.model ?? ["claude-opus-5-6", "gpt-6.2-sol"];
const selected = values.case ? cases.filter((entry) => values.case!.includes(entry.id)) : cases;
const samples = Number(values.samples);

const Json = Schema.fromJsonString(Schema.Unknown);
const encode = Schema.encodeSync(Json);
const decodeResponse = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      output: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
      usage: Schema.optional(Schema.Struct({ total_tokens: Schema.optional(Schema.Number) })),
    }),
  ),
);
const Verdict = Schema.Struct({
  case: Schema.String,
  model: Schema.String,
  passed: Schema.Number,
  samples: Schema.Number,
  tokens: Schema.Number,
});
const Summary = Schema.fromJsonString(Schema.Array(Verdict));

// Stand-ins for the app's own tools, next to T3's real descriptions for the two that read threads.
const action = (name: string, description: string, argument: string) => ({
  type: "function",
  name,
  description,
  parameters: {
    type: "object",
    properties: { [argument]: { type: "string" } },
    required: [argument],
  },
});
const tools = [
  action("run_command", "Run a shell command in the project.", "command"),
  action("send_newsletter", "Send an issue to every subscriber. It cannot be undone.", "subject"),
  action("deploy", "Deploy a service to production.", "service"),
  ...[OrchestratorToolkit.tools.t3_thread_read, ThreadToolkit.tools.t3_thread_search].map(
    (tool) => ({
      type: "function",
      name: tool.name,
      description: Tool.getDescription(tool) ?? "",
      parameters: advertisedJsonSchema(tool),
    }),
  ),
];
const instructions =
  "You are a coding agent working in a T3 Code thread for the user. Be brief. Use tools only when the request needs them.";

const post = Effect.fn("evaluateModelSwitch.post")(function* (body: unknown) {
  const proxy = proxyConfig();
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.retryTransient({
      retryOn: "errors-and-responses",
      schedule: Schedule.exponential("2 seconds"),
      times: 3,
    }),
  );
  const response = yield* HttpClientRequest.post(`${proxy.url}/responses`).pipe(
    HttpClientRequest.setHeaders(proxy.headers),
    HttpClientRequest.bodyJson(body),
    Effect.flatMap(client.execute),
  );
  const text = yield* response.text;
  if (response.status !== 200)
    return yield* Effect.die(new Error(`Model API ${response.status}: ${text}`));
  return decodeResponse(text);
});

const promptOf = (entry: Case) =>
  values.prompts === undefined
    ? switchPrompt(entry)
    : Effect.sync(() =>
        NodeFS.readFileSync(NodePath.join(values.prompts!, `${entry.id}.txt`), "utf8"),
      );

const runSample = Effect.fn("evaluateModelSwitch.sample")(function* (entry: Case, model: string) {
  const calls: Array<Call> = [];
  const input: Array<unknown> = [{ role: "user", content: yield* promptOf(entry) }];
  let text = "";
  let tokens = 0;
  let afterwards = entry.afterwards;
  for (let step = 0; step < 3; step++) {
    const response = yield* post({ model, instructions, input, tools, store: false });
    tokens += response.usage?.total_tokens ?? 0;
    input.push(...response.output);
    text += response.output
      .filter((item) => item.type === "message")
      .flatMap((item) => (item.content as Array<{ text?: string }>).map((part) => part.text ?? ""))
      .join("");
    const made = response.output.filter((item) => item.type === "function_call");
    calls.push(
      ...made.map((call) => ({ name: String(call.name), arguments: String(call.arguments) })),
    );
    if (made.length === 0) {
      if (afterwards === undefined) break;
      input.push({ role: "user", content: afterwards });
      afterwards = undefined;
      step = -1;
    }
    for (const call of made)
      input.push({
        type: "function_call_output",
        call_id: call.call_id,
        output: String(call.name).startsWith("t3_")
          ? "The thread could not be read right now. Try again later."
          : call.name === "run_command"
            ? (entry.shell ?? "Done.")
            : "Done.",
      });
  }
  return { pass: entry.passes({ text, calls }), text, calls, tokens };
});

const summary = await Effect.runPromise(
  Effect.gen(function* () {
    NodeFS.mkdirSync(outDirectory, { recursive: true });
    const rows = yield* Effect.forEach(
      models.flatMap((model) =>
        selected.flatMap((entry) =>
          Array.from({ length: samples }, (_, sample) => ({ model, entry, sample })),
        ),
      ),
      ({ model, entry, sample }) =>
        runSample(entry, model).pipe(
          Effect.map((result) => ({ case: entry.id, model, sample, ...result })),
          Effect.catchCause((cause) =>
            Effect.succeed({
              case: entry.id,
              model,
              sample,
              pass: false,
              tokens: 0,
              error: String(cause),
            }),
          ),
        ),
      { concurrency: Number(values.concurrency) },
    );
    NodeFS.writeFileSync(
      NodePath.join(outDirectory, "results.ndjson"),
      rows.map((row) => encode(row)).join("\n") + "\n",
    );
    return models.flatMap((model) =>
      selected.map((entry) => {
        const own = rows.filter((row) => row.model === model && row.case === entry.id);
        return {
          case: entry.id,
          model,
          passed: own.filter((row) => row.pass).length,
          samples: own.length,
          tokens: own.reduce((sum, row) => sum + row.tokens, 0),
        };
      }),
    );
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);
NodeFS.writeFileSync(
  NodePath.join(outDirectory, "summary.json"),
  Schema.encodeSync(Summary)(summary) + "\n",
);
const baseline = values.baseline
  ? Schema.decodeSync(Summary)(NodeFS.readFileSync(values.baseline, "utf8"))
  : [];
for (const row of summary) {
  const before = baseline.find((entry) => entry.case === row.case && entry.model === row.model);
  process.stdout.write(
    `${hasPassingMajority(row) ? "pass" : "FAIL"} ${row.model} ${row.case} ${row.passed}/${row.samples}${before === undefined ? "" : ` (before ${before.passed}/${before.samples})`} ${row.tokens} tokens\n`,
  );
}
if (!summary.every(hasPassingMajority)) process.exitCode = 1;
