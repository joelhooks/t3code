import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as CodeMode from "./codeMode.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import { McpInvocationContext as Invocation } from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

const threadA = ThreadId.make("thread-a");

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
  toolExposure: "code",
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
  const linked: Array<string> = [];
  const renamed: Array<string> = [];
  const modes: { runtimeMode: RuntimeMode; interactionMode: ProviderInteractionMode } = {
    runtimeMode: "full-access",
    interactionMode: "default",
  };
  let onLink: () => void = () => {};
  const common = {
    failure: OrchestratorMcpFailure,
    failureMode: "return" as const,
    dependencies: [Invocation, ThreadManagementService.ThreadManagementService],
  };
  const done = Schema.Struct({ ok: Schema.Boolean });
  const toolkit = Toolkit.make(
    Tool.make("t3_thread_list", {
      description: "Lists threads.",
      success: Schema.Struct({ threads: Schema.Array(Schema.Struct({ title: Schema.String })) }),
      ...common,
    }).annotate(Tool.Readonly, true),
    Tool.make("link_issue", {
      parameters: Schema.Struct({ name: Schema.String }),
      success: done,
      ...common,
    }),
    Tool.make("t3_thread_update", {
      parameters: Schema.Struct({ action: Schema.String, title: Schema.optional(Schema.String) }),
      success: done,
      ...common,
    }),
    Tool.make("ci_logs", { success: done, ...common }),
    Tool.make("request_secret", { success: done, ...common }),
    Tool.make("list_issues", { success: done, ...common }).annotate(
      McpSchema.EnabledWhen,
      () => false,
    ),
  );
  const ok = Effect.succeed({ ok: true });
  const handlers = McpToolAccess.toLayer(toolkit, {
    t3_thread_list: McpToolAccess.reads(() =>
      Effect.succeed({ threads: [{ title: "one" }, { title: "two" }] }),
    ),
    link_issue: McpToolAccess.writes(({ name }: { readonly name: string }) =>
      Effect.suspend(() => {
        linked.push(name);
        onLink();
        return name === "broken"
          ? Effect.fail(
              new OrchestratorMcpFailure({ code: "invalid_request", message: "broken is broken" }),
            )
          : ok;
      }),
    ),
    t3_thread_update: McpToolAccess.writes(({ title }: { readonly title?: string | undefined }) =>
      Effect.sync(() => renamed.push(title ?? "")).pipe(Effect.andThen(ok)),
    ),
    ci_logs: McpToolAccess.reads(() => Effect.never),
    request_secret: McpToolAccess.reads(() => ok),
    list_issues: McpToolAccess.reads(() => ok),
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
  const call = (
    code: string,
    options: {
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
            ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
          },
        }),
      ),
      Effect.provideService(Invocation, options.scope ?? scopeOf(threadA)),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
      Effect.provideContext(services),
    );
  const execute = (...args: Parameters<typeof call>) =>
    Effect.map(call(...args), (result) => result.structuredContent as CodeMode.ProgramResult);
  return {
    linked,
    renamed,
    modes,
    call,
    execute,
    whenLinked: (listener: () => void) => {
      onLink = listener;
    },
  };
});

const linkAll = (names: ReadonlyArray<string>) =>
  `for (const name of ${JSON.stringify(names)}) await tools.link_issue({ name }); return "done";`;

it.effect("a program reaches T3's tools and nothing else on this machine", () =>
  Effect.gen(function* () {
    const { execute, renamed } = yield* world;
    const combined = yield* execute(
      `const { threads } = await tools.t3_thread_list({}); for (const { title } of threads) await tools.t3_thread_update({ action: "rename", title: title + "!" }); return threads.length;`,
    );
    expect(combined).toEqual({
      ok: true,
      result: 2,
      calls: [
        "1 t3_thread_list ok",
        "2 t3_thread_update rename ok",
        "3 t3_thread_update rename ok",
      ],
    });
    expect(renamed).toEqual(["one!", "two!"]);

    const ambient = yield* execute(
      `const root = Function("return this")(); return ["process","require","fetch","setTimeout","WebAssembly","Deno","Bun","navigator"].filter((name) => root[name] !== undefined);`,
    );
    expect(ambient.result).toEqual([]);
    expect((yield* execute(`return await import("node:fs");`)).ok).toBe(false);
  }).pipe(Effect.scoped),
);

it.effect("programs run only where no call needs its own approval", () =>
  Effect.gen(function* () {
    const { execute, linked, modes, whenLinked } = yield* world;
    for (const lower of [
      { runtimeMode: "approval-required", interactionMode: "default" },
      { runtimeMode: "auto-accept-edits", interactionMode: "default" },
      { runtimeMode: "auto", interactionMode: "default" },
      { runtimeMode: "full-access", interactionMode: "plan" },
    ] as const) {
      Object.assign(modes, lower);
      expect((yield* execute(linkAll(["no"]))).error).toContain("only in Full access");
    }
    Object.assign(modes, { runtimeMode: "full-access", interactionMode: "default" });
    const ceiling = scopeOf(threadA, { runtimeModeCeiling: "auto" });
    expect((yield* execute(linkAll(["no"]), { scope: ceiling })).ok).toBe(false);
    expect(linked).toEqual([]);

    for (const toolExposure of [undefined, "deferred-proxy"] as const) {
      const unmarked = yield* execute(linkAll(["no"]), {
        scope: scopeOf(threadA, { toolExposure }),
      }).pipe(Effect.flip);
      expect(unmarked.message).toContain("not available in this session");
    }
    const switched = scopeOf(threadA);
    const former = {
      ...switched,
      thread: { ...switched.thread!, providerInstanceId: ProviderInstanceId.make("claude") },
    };
    expect((yield* execute(`return 1;`, { scope: former })).error).toContain("no longer owns");
    expect(linked).toEqual([]);

    // The person lowers the mode after the first change.
    whenLinked(() => {
      modes.runtimeMode = "approval-required";
    });
    const lowered = yield* execute(linkAll(["first", "second"]));
    expect(linked).toEqual(["first"]);
    expect(lowered.error).toContain("only in Full access");
  }).pipe(Effect.scoped),
);

it.effect("a program cannot call what is not allowed in one, or not offered to its caller", () =>
  Effect.gen(function* () {
    const { execute, renamed } = yield* world;
    for (const code of [
      `return await tools.request_secret({});`,
      `return await tools["request_secret"]({});`,
      `return await tools.list_issues({});`,
      `return await tools.tool_call({ name: "request_secret" });`,
      `return await tools.tool_execute({ code: "" });`,
      `return await tools.t3_thread_update({ action: "regenerate" });`,
      `return await tools.t3_thread_update({ action: ["rename"] });`,
      `let n = 0; return await tools.t3_thread_update({ get action() { return n++ ? "regenerate" : "rename"; } });`,
    ]) {
      const { ok, calls } = yield* execute(code);
      expect([code, ok && !calls.join().includes("t3_thread_update rename ok")]).toEqual([
        code,
        false,
      ]);
    }
    // The getter ran once, as the program's JSON left the sandbox, so what was checked is what ran.
    expect(renamed.length).toBeLessThanOrEqual(1);
  }).pipe(Effect.scoped),
);

it.effect("a failed program reports what each call did", () =>
  Effect.gen(function* () {
    const { call, execute } = yield* world;
    const stopped = yield* execute(linkAll(["a", "broken", "c"]));
    expect(stopped.ok).toBe(false);
    expect(stopped.calls).toEqual(["1 link_issue ok", "2 link_issue failed: broken is broken"]);
    expect(stopped.next).toContain("safe to repeat");
    const failed = yield* call(
      `for (const title of ["x", "y"]) await tools.t3_thread_update({ action: "rename", title }); ${linkAll(["a", "a", "b", "broken"])}`,
    );
    expect(failed).toMatchObject({
      isError: true,
      _meta: { "t3/programTally": { linkIssue: 2, rename: 1 } },
    });
    // The model reads these two; `_meta` only reaches the timeline row.
    expect(JSON.stringify([failed.content, failed.structuredContent])).not.toContain("linkIssue");
    expect(yield* call("return 1;")).not.toHaveProperty("_meta", expect.anything());
    // Only an action on the allowlist gets into the call list, and so into what the agent reads.
    const madeUp = yield* execute(
      `await tools.t3_thread_update({ action: "MADE_UP".repeat(1000), title: "x" });`,
    );
    expect(madeUp.calls).toEqual([
      expect.stringMatching(/^1 t3_thread_update failed: In a program, .{1,120}$/),
    ]);
    const loose = yield* execute(`tools.ci_logs({}); return 1;`);
    expect(loose).toMatchObject({ ok: false, calls: ["1 ci_logs unfinished"] });
  }).pipe(Effect.scoped),
);

it.effect("a runaway or abandoned program is stopped and frees its place", () =>
  Effect.gen(function* () {
    const { execute, linked, whenLinked } = yield* world;
    const [spinning, greedy, flood, chatty] = yield* Effect.all(
      [
        execute(`for (;;) {}`, { timeoutMs: 1_000 }),
        execute(`const all = []; for (;;) all.push("x".repeat(1_000_000) + all.length);`),
        execute(
          `for (let i = 0; ; i++) { try { await tools.link_issue({ name: "n" + i }); } catch {} }`,
        ),
        execute(`for (let i = 0; i < 1e6; i++) console.log("é".repeat(1000)); return 1;`),
      ],
      { concurrency: "unbounded" },
    );
    expect(spinning.error).toContain("timed out");
    expect(greedy.error).toContain("memory");
    expect(flood.error).toContain("50 calls");
    expect(linked.length).toBe(50);
    expect(Buffer.byteLength(JSON.stringify(chatty), "utf8")).toBeLessThanOrEqual(24_000);

    for (let i = 0; i < 6; i++) {
      const started = yield* Deferred.make<void>();
      whenLinked(() => Deferred.doneUnsafe(started, Effect.void));
      const fiber = yield* execute(
        `await tools.link_issue({ name: "go" }); await tools.ci_logs({});`,
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
    }
    expect((yield* execute(`return 1;`)).ok).toBe(true);
  }).pipe(Effect.scoped),
);

it("what a program returned is cut to the size limit in bytes", () => {
  const result = { ok: true, result: "語".repeat(4_000), calls: ["1 t3_thread_list ok"] };
  const fitted = CodeMode.fitResult(result, 8_000);
  expect(Buffer.byteLength(JSON.stringify(fitted), "utf8")).toBeLessThanOrEqual(8_000);
  expect(fitted.calls).toEqual(result.calls);
});
