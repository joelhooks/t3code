import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  type ProviderInteractionMode,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import { McpInvocationContext as Invocation } from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");

const scopeOf = (
  threadId: ThreadId,
  extra: Partial<McpInvocationContext.McpInvocationScope> = {},
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-code-mode"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "code-mode",
  thread: {
    threadId,
    providerSessionId: `session-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  } as McpInvocationContext.McpThreadCaller,
  client: undefined,
  ...extra,
});

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const world = Effect.gen(function* () {
  const added: Array<string> = [];
  const modes: { runtimeMode: RuntimeMode; interactionMode: ProviderInteractionMode } = {
    runtimeMode: "full-access",
    interactionMode: "default",
  };
  const broken = new Set<string>();
  let onAdd: (name: string) => void = () => {};
  const failure = { failure: OrchestratorMcpFailure, failureMode: "return" } as const;
  const named = {
    parameters: Schema.Struct({ name: Schema.String }),
    dependencies: [Invocation, ThreadManagementService.ThreadManagementService],
    ...failure,
  };
  const toolkit = Toolkit.make(
    Tool.make("list_items", {
      description: "Lists items.",
      success: Schema.Struct({ items: Schema.Array(Schema.String) }),
      ...failure,
    }).annotate(Tool.Readonly, true),
    Tool.make("add_item", { success: Schema.Struct({ name: Schema.String }), ...named }),
    Tool.make("hang", { success: Schema.Struct({ ok: Schema.Boolean }), ...named }),
    Tool.make("request_secret", { success: Schema.Struct({ ok: Schema.Boolean }), ...failure }),
    Tool.make("hidden", { success: Schema.Struct({ ok: Schema.Boolean }), ...failure }).annotate(
      McpSchema.EnabledWhen,
      () => false,
    ),
  );
  const handlers = McpToolAccess.toLayer(toolkit, {
    list_items: McpToolAccess.reads(() => Effect.succeed({ items: ["one", "two"] })),
    add_item: McpToolAccess.writes(({ name }: { readonly name: string }) =>
      Effect.suspend(() => {
        if (broken.has(name)) {
          return Effect.fail(
            new OrchestratorMcpFailure({ code: "invalid_request", message: `${name} is broken` }),
          );
        }
        added.push(name);
        onAdd(name);
        return Effect.succeed({ name });
      }),
    ),
    hang: McpToolAccess.writes(({ name }: { readonly name: string }) =>
      Effect.sync(() => {
        added.push(name);
        onAdd(name);
      }).pipe(Effect.andThen(Effect.never)),
    ),
    request_secret: McpToolAccess.reads(() => Effect.succeed({ ok: true })),
    hidden: McpToolAccess.reads(() => Effect.succeed({ ok: true })),
  });
  const layerThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
      ThreadManagementService.ThreadManagementService.of({
        ...real,
        getThreadShell: (id) => Effect.sync(() => McpToolAccessTestkit.liveThreadShell(id, modes)),
      }),
    ),
  ).pipe(Layer.provideMerge(McpToolkitSupport.makeMcpTestBaseLayer({ name: "code-mode-test" })));
  const layer = Layer.mergeAll(
    McpHttpServer.toolkitRegistration(toolkit, handlers),
    McpHttpServer.layerToolSearch,
  ).pipe(
    Layer.provide(FeatureFlags.layerTest({ codeMode: true })),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerThreads),
  );
  const services = yield* Layer.build(layer);
  const execute = (
    code: string,
    options: {
      readonly resume?: string | undefined;
      readonly timeoutMs?: number;
      readonly scope?: McpInvocationContext.McpInvocationScope;
    } = {},
  ) =>
    McpServer.McpServer.pipe(
      Effect.flatMap((server) =>
        server.callTool({
          name: "tool_execute",
          arguments: {
            code,
            ...(options.resume === undefined ? {} : { resume: options.resume }),
            ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
          },
        }),
      ),
      Effect.map(
        (result) =>
          result.structuredContent as {
            readonly ok: boolean;
            readonly result?: unknown;
            readonly error?: string;
            readonly calls: ReadonlyArray<string>;
            readonly runId?: string;
          },
      ),
      Effect.provideService(Invocation, options.scope ?? scopeOf(threadA)),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
      Effect.provideContext(services),
    );
  return {
    added,
    broken,
    modes,
    execute,
    whenAdded: (listener: (name: string) => void) => {
      onAdd = listener;
    },
  };
});

const addAll = (names: ReadonlyArray<string>) =>
  `for (const name of ${JSON.stringify(names)}) await tools.add_item({ name }); return "done";`;

it.effect("a program reaches T3's tools and nothing else on this machine", () =>
  Effect.gen(function* () {
    const { execute, added } = yield* world;
    const combined = yield* execute(
      `const { items } = await tools.list_items({}); for (const item of items) await tools.add_item({ name: item + "!" }); return items.length;`,
    );
    expect(combined).toEqual({
      ok: true,
      result: 2,
      calls: ["1 list_items ok", "2 add_item ok (change)", "3 add_item ok (change)"],
    });
    expect(added).toEqual(["one!", "two!"]);

    const ambient = yield* execute(
      `const root = Function("return this")(); return ["process","require","fetch","setTimeout","WebAssembly","Deno","Bun","navigator"].filter((name) => root[name] !== undefined);`,
    );
    expect(ambient.result).toEqual([]);
    expect((yield* execute(`return await import("node:fs");`)).ok).toBe(false);
  }).pipe(Effect.scoped),
);

it.effect("programs run only where no call needs its own approval", () =>
  Effect.gen(function* () {
    const { execute, added, modes, whenAdded } = yield* world;
    for (const lower of [
      { runtimeMode: "approval-required", interactionMode: "default" },
      { runtimeMode: "auto-accept-edits", interactionMode: "default" },
      { runtimeMode: "auto", interactionMode: "default" },
      { runtimeMode: "full-access", interactionMode: "plan" },
    ] as const) {
      Object.assign(modes, lower);
      expect((yield* execute(addAll(["no"]))).error).toContain("only in Full access");
    }
    Object.assign(modes, { runtimeMode: "full-access", interactionMode: "default" });
    const ceiling = scopeOf(threadA, { runtimeModeCeiling: "auto" });
    expect((yield* execute(addAll(["no"]), { scope: ceiling })).ok).toBe(false);
    expect(added).toEqual([]);

    // The person lowers the mode after the first change.
    whenAdded(() => {
      modes.runtimeMode = "approval-required";
    });
    const lowered = yield* execute(addAll(["first", "second"]));
    expect(added).toEqual(["first"]);
    expect(lowered.error).toContain("only in Full access");
  }).pipe(Effect.scoped),
);

it.effect(
  "tools that need the person, or are hidden from the caller, cannot run in a program",
  () =>
    Effect.gen(function* () {
      const { execute } = yield* world;
      const secret = yield* execute(`return await tools.request_secret({});`);
      expect(secret.error).toContain("Call it directly");
      expect((yield* execute(`return await tools.hidden({});`)).ok).toBe(false);
      expect((yield* execute(`return await tools.tool_call({ name: "hidden" });`)).ok).toBe(false);
      expect((yield* execute(`return await tools.tool_execute({ code: "" });`)).ok).toBe(false);
    }).pipe(Effect.scoped),
);

it.effect("a resumed program does not repeat the changes that already happened", () =>
  Effect.gen(function* () {
    const { execute, added, broken } = yield* world;
    broken.add("c");
    const program = addAll(["a", "b", "b", "c", "d"]);
    const stopped = yield* execute(program);
    expect(stopped.ok).toBe(false);
    expect(stopped.calls).toEqual([
      "1 add_item ok (change)",
      "2 add_item ok (change)",
      "3 add_item ok (change)",
      "4 add_item failed (change): c is broken",
    ]);

    // A blind retry is refused, and so is another thread's resume.
    expect((yield* execute(program)).error).toContain("already ran");
    const stolen = yield* execute(program, { resume: stopped.runId, scope: scopeOf(threadB) });
    expect(stolen.error).toContain("No unfinished run");
    expect(added).toEqual(["a", "b", "b"]);

    // It stops again before reaching everything it had done, and still forgets nothing.
    const early = yield* execute(`await tools.add_item({ name: "a" }); throw new Error("typo");`, {
      resume: stopped.runId,
    });
    expect(early.runId).toBeDefined();
    broken.clear();
    const finished = yield* execute(program, { resume: early.runId });
    expect(finished.ok).toBe(true);
    expect(added).toEqual(["a", "b", "b", "c", "d"]);
  }).pipe(Effect.scoped),
);

it.effect("a change cut off by the deadline or a disconnect is unknown, never repeated", () =>
  Effect.gen(function* () {
    const { execute, added, whenAdded } = yield* world;
    const timedOut = yield* execute(`await tools.hang({ name: "slow" });`, { timeoutMs: 1_000 });
    expect(timedOut.error).toContain("timed out");
    expect(timedOut.calls).toEqual(["1 hang unknown (change)"]);
    const resumed = yield* execute(`await tools.hang({ name: "slow" });`, {
      resume: timedOut.runId,
    });
    expect(resumed.error).toContain("may have happened");
    expect(added).toEqual(["slow"]);

    const other = scopeOf(threadB);
    const program = `await tools.hang({ name: "gone" });`;
    const started = yield* Deferred.make<void>();
    whenAdded(() => Deferred.doneUnsafe(started, Effect.void));
    const fiber = yield* execute(program, { scope: other }).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    // The client's own retry of a dropped request sends the same program.
    expect((yield* execute(program, { scope: other })).error).toContain("already r");
    expect(added).toEqual(["slow", "gone"]);
  }).pipe(Effect.scoped),
);

it.effect("a runaway program is stopped", () =>
  Effect.gen(function* () {
    const { execute, added } = yield* world;
    const spinning = yield* execute(`for (;;) {}`, { timeoutMs: 1_000 });
    expect(spinning.error).toContain("timed out");
    const greedy = yield* execute(
      `const all = []; for (;;) all.push("x".repeat(1_000_000) + all.length);`,
      { timeoutMs: 20_000 },
    );
    expect(greedy.error).toContain("memory");
    const flood = yield* execute(
      `for (let i = 0; ; i++) { try { await tools.add_item({ name: "n" + i }); } catch {} }`,
      { timeoutMs: 20_000 },
    );
    expect(flood.error).toContain("50 calls");
    expect(added.length).toBe(50);
  }).pipe(Effect.scoped),
);
