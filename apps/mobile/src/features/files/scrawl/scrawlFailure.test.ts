import { CommandId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2DispatchCommandError } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { scrawlFailure, scrawlMessage } from "./scrawlFailure";

const codec = Schema.toCodecJson(OrchestrationV2DispatchCommandError);
const refusal = (fields: { readonly messageIdTaken?: true; readonly cause?: Error } = {}) =>
  Schema.decodeSync(codec)(
    Schema.encodeSync(codec)(
      new OrchestrationV2DispatchCommandError({
        commandId: CommandId.make("command"),
        commandType: "message.dispatch",
        message: "Refused",
        ...fields,
      }),
    ),
  );
const named = (name: string) => Object.assign(new Error("Refused"), { name });

it("page markup is sent without vouching for words nobody saw first", () => {
  const payload = { id: "markup", text: "Approved", transcript: "Approved", typedByPerson: true };
  expect(scrawlMessage(payload, [])).toEqual({
    role: "user",
    messageId: "markup",
    text: "Approved",
    attachments: [],
  });
});

it("a retry the server refuses because the first try arrived counts as sent", () => {
  // The refusal's cause must not make it read as a send that may still be on its way.
  const cause = named("OrchestratorDispatchError");
  expect(scrawlFailure(refusal({ messageIdTaken: true, cause }), false)).toBe("already-sent");
  expect(scrawlFailure(refusal({ cause }), false)).toBe("unconfirmed");
  expect(scrawlFailure(refusal(), false)).toBe("failed");
  expect(scrawlFailure(refusal(), true)).toBe("unconfirmed");
});
