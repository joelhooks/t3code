import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RelayMailView from "./RelayMailView.ts";

const read = (command?: string) =>
  Effect.gen(function* () {
    const view = yield* RelayMailView.RelayMailView;
    return yield* view.read(ThreadId.make("thread-1"));
  }).pipe(
    Effect.provide(RelayMailView.layer.pipe(Layer.provide(NodeServices.layer))),
    Effect.provideService(HostProcess.Environment, { T3CODE_RELAY_MAIL_VIEW_COMMAND: command }),
  );

describe("relay mail view", () => {
  it.effect("passes the thread id to a read-only executable and isolates the response", () =>
    Effect.gen(function* () {
      const result = yield* read(
        JSON.stringify([
          "node",
          "-e",
          `
            const row = {
              threadId: process.env.T3CODE_THREAD_ID,
              mailId: "a",
              sender: process.argv[1],
              verdict: "Now",
              askState: "open",
            };
            console.log(JSON.stringify([row, { ...row, threadId: "other" }]));
          `,
          "Design team",
        ]),
      );
      expect(result).toEqual([
        {
          threadId: "thread-1",
          mailId: "a",
          sender: "Design team",
          verdict: "Now",
          askState: "open",
        },
      ]);
    }),
  );
  it.effect("falls back for missing or invalid commands and untrusted output", () =>
    Effect.gen(function* () {
      for (const command of [
        undefined,
        "[]",
        "[oops",
        JSON.stringify(["node", "-e", "console.log('[{}]')"]),
        JSON.stringify(["node", "-e", "process.exit(1)"]),
      ]) {
        expect(yield* read(command)).toEqual([]);
      }
    }),
  );
  it("treats an executable path with spaces as one name", () => {
    expect(
      RelayMailView.configuredCommand({ T3CODE_RELAY_MAIL_VIEW_COMMAND: "/opt/mail view" }),
    ).toEqual({ command: "/opt/mail view", args: [] });
  });
});
