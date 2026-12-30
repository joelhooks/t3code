// oxlint-disable effecttsgo/node-builtin-import -- plain local servers stand in for LAN services.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId, ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as NodeDgram from "node:dgram";
import * as NodeHttp from "node:http";
import * as NodeURL from "node:url";

import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as HtmlRender from "./HtmlRender.ts";
import * as HeadlessChrome from "./headlessChrome.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";

const TEST_BROWSER_ENV = "T3CODE_TEST_HEADLESS_SHELL";

const layerHtmlRender = (
  executable?: string,
  installed: Effect.Effect<Option.Option<string>> = Effect.succeed(
    Option.fromUndefinedOr(executable),
  ),
) =>
  HtmlRender.layer.pipe(
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provideMerge(ThreadViewers.layer),
    Layer.provide(
      Layer.succeed(
        PreviewBrowser.PreviewBrowser,
        PreviewBrowser.PreviewBrowser.of({
          executable:
            executable === undefined
              ? Effect.die("This test has no preview browser.")
              : Effect.succeed(executable),
          installed,
        }),
      ),
    ),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-html-render-" })),
    Layer.provideMerge(NodeServices.layer),
  );
const layerTest = layerHtmlRender();

const mockMeasurement = (height: number | "empty" | "partial" | "failed" | "unavailable") =>
  vi.spyOn(HeadlessChrome, "measureHtmlRender").mockImplementation(({ widths, onMeasure }) => {
    if (height === "failed") {
      return Effect.fail(
        new HeadlessChrome.HtmlRenderBrowserError({ reason: "measurement failed" }),
      );
    }
    return Effect.sync(() => {
      for (const width of widths) {
        if (typeof height === "number" || (height === "partial" && width !== 430)) {
          onMeasure(width, {
            height: typeof height === "number" ? height : 200,
            horizontal: false,
            vertical: false,
          });
        }
      }
      return "File";
    });
  });

const UNMEASURABLE =
  "Could not measure this page for phones. Nothing was shown. Try again, or render it without actions.";
const HORIZONTAL =
  "On phones the right side of this page would be cut off. Nothing was shown. Make it fit within phone width, or render it without actions.";
const VERTICAL =
  "On phones this page would be cut off above its buttons. Nothing was shown. Shorten it to at most 2000 px at phone width and pass its full height, or render it without actions.";

const checkCard = Effect.fn("test.checkCard")(function* (
  html: string,
  height: number,
  refusal?: string,
) {
  vi.stubEnv("T3CODE_ENABLE_HTML_CARD_ACTIONS", "1");
  yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
  const render = yield* HtmlRender.HtmlRender;
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const threadId = ThreadId.make("card-fit");
  const input = { threadId, title: "File", html, height, localImages: false };
  const card = render.publish({ ...input, actions: ["Save file"] });
  if (refusal === undefined) {
    const { htmlRender: published } = yield* card;
    expect(yield* sessions.takeHtmlRender(threadId, input)).toEqual(published);
  } else {
    const error = yield* card.pipe(Effect.flip);
    expect(error).toBeInstanceOf(HtmlRender.HtmlRenderActionsError);
    expect(error.message).toBe(refusal);
    expect(yield* fs.readDirectory(attachmentsDir)).toEqual([]);
    expect(yield* sessions.takeHtmlRender(threadId, input)).toBeUndefined();
    expect(yield* sql`SELECT attachment_id FROM orchestration_v2_html_card_offers`).toEqual([]);
  }

  const { htmlRender: page } = yield* render.publish(input);
  expect(yield* sessions.takeHtmlRender(threadId, input)).toEqual(page);
  const path = resolveAttachmentPathById({ attachmentsDir, attachmentId: page.attachmentId });
  expect(yield* fs.readFileString(path!)).toContain(input.html);
  return page;
});

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("HtmlRender", () => {
  it.effect("publishes only validated, enabled offers separately from the page", () =>
    Effect.gen(function* () {
      using _measure = mockMeasurement(249);
      const html = yield* HtmlRender.HtmlRender;
      const sql = yield* SqlClient.SqlClient;
      const input = {
        threadId: ThreadId.make("offers"),
        title: "File",
        height: 200,
        html: "<p>File</p>",
        localImages: false,
        actions: ["Save file"],
      };
      vi.stubEnv("T3CODE_ENABLE_HTML_CARD_ACTIONS", "0");
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      expect(yield* html.publish(input).pipe(Effect.flip)).toMatchObject({
        message: "This card can't be answered here.",
      });
      vi.stubEnv("T3CODE_ENABLE_HTML_CARD_ACTIONS", "1");
      yield* html.publish({ ...input, actions: [""] }).pipe(Effect.flip);
      yield* html.publish({ ...input, actions: undefined });
      const { htmlRender: page } = yield* html.publish(input);
      expect(page.heights).toContainEqual([320, 249]);
      expect(page).not.toHaveProperty("actions");
      expect(page).not.toHaveProperty("cardRef");
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const record = vi
        .spyOn(sessions, "recordHtmlRender")
        .mockReturnValueOnce(Effect.die("interrupted"));
      yield* Effect.addFinalizer(() => Effect.sync(() => record.mockRestore()));
      expect((yield* html.publish(input).pipe(Effect.exit))._tag).toBe("Failure");
      expect(
        yield* sql`SELECT attachment_id,thread_id,actions_json FROM orchestration_v2_html_card_offers`,
      ).toEqual([
        {
          attachment_id: page.attachmentId,
          thread_id: input.threadId,
          actions_json: '["Save file"]',
        },
      ]);
    }).pipe(Effect.provide(layerHtmlRender("browser"))),
  );

  it.effect("distinguishes waiting, delivered and withdrawn taps on repeated cards", () =>
    Effect.gen(function* () {
      using _measure = mockMeasurement(200);
      vi.stubEnv("T3CODE_ENABLE_HTML_CARD_ACTIONS", "1");
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      const render = yield* HtmlRender.HtmlRender;
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const threadId = ThreadId.make("repeat");
      const input = {
        threadId,
        title: "Layout",
        height: 200,
        html: "<p>Choose rows</p>",
        localImages: false,
        actions: ["Use compact rows", "Use roomy rows"],
      };
      const { htmlRender: first, message: ordinary } = yield* render.publish(input);
      const answeredAt = "2026-01-05T12:30:00.000Z";
      const messageId = "tap";
      yield* sql`INSERT INTO orchestration_v2_html_card_answers
        (attachment_id, thread_id, card_ref, action_index, label, command_id, message_id, answered_at)
        SELECT attachment_id, thread_id, card_ref, 2, 'Use roomy rows', 'answer', ${messageId}, ${answeredAt}
        FROM orchestration_v2_html_card_offers WHERE attachment_id = ${first.attachmentId}`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('turn', ${threadId}, 1, 'codex', 'running', ${answeredAt}, '{"userMessageId":"active"}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
        (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
        VALUES ('attempt', ${threadId}, 'turn', 1, 'root', 'codex', 'session', 'running', '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, payload_json)
        VALUES ('native', ${threadId}, 'session', 'root', 'attempt', 1, 'running', '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, provider_turn_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('steer', ${threadId}, 'turn', 'root', 'native', 1, 'user_message', 'pending', ${answeredAt},
          ${JSON.stringify({ messageId, inputIntent: "steer" })})`;
      const repeat = Effect.fn("test.repeat")(function* (
        buttons: boolean,
        changes: Partial<typeof input> = {},
      ) {
        const { htmlRender, message } = yield* render.publish({
          ...input,
          title: "Layout again",
          ...changes,
        });
        const offers = yield* sql`SELECT attachment_id FROM orchestration_v2_html_card_offers
          WHERE attachment_id = ${htmlRender.attachmentId}`;
        expect(offers).toHaveLength(buttons ? 1 : 0);
        return message;
      });
      const pending = yield* repeat(false);
      expect(pending).toContain("Use roomy rows");
      expect(pending).toContain(answeredAt);
      expect(pending).toMatch(
        /still waiting.*hasn't been delivered.*buttons were not offered again/,
      );
      expect(yield* repeat(true, { actions: input.actions.toReversed() })).toBe(ordinary);
      expect(yield* repeat(true, { html: "<p>Change rows</p>", title: input.title })).toBe(
        ordinary,
      );
      expect(yield* repeat(true, { threadId: ThreadId.make("other") })).toBe(ordinary);

      yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = 'completed'`;
      const delivered = yield* repeat(true);
      expect(delivered).toContain("Use roomy rows");
      expect(delivered).toContain(answeredAt);
      expect(delivered).toContain("already delivered");
      expect(delivered).toContain("new live buttons");
      yield* sql`UPDATE orchestration_v2_projection_provider_turns SET payload_json = '{"promptDropped":true}'`;
      const missed = yield* repeat(true);
      expect(missed).toContain("Use roomy rows");
      expect(missed).toContain(answeredAt);
      expect(missed).toContain("did not reach you");
      expect(missed).toContain("Do not treat it as an answer");
      expect(missed).toContain("new live buttons");
      expect(missed).not.toMatch(/delivered/i);
      yield* sql`UPDATE orchestration_v2_projection_provider_turns SET payload_json = '{}'`;
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'rolled_back'`;
      expect(yield* repeat(true)).toBe(missed);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'running'`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET provider_turn_id = 'other'`;
      expect(yield* repeat(true)).toBe(missed);
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = 'pending', provider_turn_id = 'native'`;
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed'`;
      expect(yield* repeat(true)).toBe(missed);

      // The unread steer becomes its own prompt. Its failed host's turn cannot prove delivery.
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('follow-up', ${threadId}, 2, 'codex', 'queued', ${answeredAt}, ${JSON.stringify({ userMessageId: messageId })})`;
      expect(yield* repeat(false)).toBe(pending);
      yield* sql`UPDATE orchestration_v2_projection_runs SET
        payload_json = ${JSON.stringify({ userMessageId: messageId, queueHeld: true, queueHoldReason: "provider_failure" })}
        WHERE run_id = 'follow-up'`;
      expect(yield* repeat(false)).toBe(pending);
      for (const status of ["cancelled", "failed", "running", "completed"]) {
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = ${status},
          payload_json = ${JSON.stringify({ userMessageId: messageId })} WHERE run_id = 'follow-up'`;
        expect(yield* repeat(true)).toBe(missed);
      }
      yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
        (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
        VALUES ('retry', ${threadId}, 'follow-up', 1, 'next', 'codex', 'session', 'completed', '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, payload_json)
        VALUES ('new', ${threadId}, 'session', 'next', 'retry', 2, 'failed', '{"promptDropped":true}')`;
      expect(yield* repeat(true)).toBe(missed);
      yield* sql`UPDATE orchestration_v2_projection_provider_turns SET status = 'completed',
          payload_json = '{}' WHERE provider_turn_id = 'new'`;
      expect(yield* repeat(true)).toBe(delivered);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'cancelled',
        payload_json = ${JSON.stringify({ userMessageId: messageId, startedAt: answeredAt })} WHERE run_id = 'follow-up'`;
      expect(yield* repeat(true)).toBe(delivered);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'rolled_back' WHERE run_id = 'follow-up'`;
      expect(yield* repeat(true)).toBe(missed);
      yield* fs.remove(
        resolveAttachmentPathById({ attachmentsDir, attachmentId: first.attachmentId })!,
      );
      expect(yield* repeat(true)).toBe(ordinary);
    }).pipe(Effect.provide(layerHtmlRender("browser"))),
  );

  it.effect.each(["cancelled", "completed"] as const)(
    "keeps an older tap waiting when the newer tap is %s",
    (status) =>
      Effect.gen(function* () {
        using _measure = mockMeasurement(200);
        vi.stubEnv("T3CODE_ENABLE_HTML_CARD_ACTIONS", "1");
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
        const render = yield* HtmlRender.HtmlRender;
        const sql = yield* SqlClient.SqlClient;
        const input = {
          threadId: ThreadId.make("two-copies"),
          title: "Layout",
          height: 200,
          html: "<p>Choose rows</p>",
          localImages: false,
          actions: ["Use compact rows", "Use roomy rows"],
        };
        const older = yield* render.publish(input);
        const newer = yield* render.publish(input);
        const first = "2026-01-05T12:30:00.000Z";
        const last = "2026-01-05T12:31:00.000Z";
        yield* sql`INSERT INTO orchestration_v2_html_card_answers
          (attachment_id, thread_id, card_ref, action_index, label, command_id, message_id, answered_at)
          SELECT attachment_id, thread_id, card_ref, 1, 'Use compact rows', 'first', 'older', ${first}
          FROM orchestration_v2_html_card_offers WHERE attachment_id = ${older.htmlRender.attachmentId}
          UNION ALL
          SELECT attachment_id, thread_id, card_ref, 2, 'Use roomy rows', 'last', 'newer', ${last}
          FROM orchestration_v2_html_card_offers WHERE attachment_id = ${newer.htmlRender.attachmentId}`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json) VALUES
          ('old', ${input.threadId}, 1, 'codex', 'queued', ${first}, '{"userMessageId":"older"}'),
          ('new', ${input.threadId}, 2, 'codex', ${status}, ${last}, '{"userMessageId":"newer"}')`;
        if (status === "completed") {
          yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
            (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
            VALUES ('attempt', ${input.threadId}, 'new', 1, 'root', 'codex', 'session', 'completed', '{}')`;
          yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
            (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, payload_json)
            VALUES ('native', ${input.threadId}, 'session', 'root', 'attempt', 1, 'completed', '{}')`;
        }
        const { htmlRender, message } = yield* render.publish(input);
        expect(message).toContain("Use compact rows");
        expect(message).toContain(first);
        expect(message).toContain("still waiting");
        expect(
          yield* sql`SELECT attachment_id FROM orchestration_v2_html_card_offers
          WHERE attachment_id = ${htmlRender.attachmentId}`,
        ).toHaveLength(0);

        yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'cancelled' WHERE run_id = 'old'`;
        const { message: latest } = yield* render.publish(input);
        expect(latest).toContain("Use roomy rows");
        expect(latest).toContain(last);
        expect(latest).toContain(
          status === "completed" ? "already delivered" : "did not reach you",
        );
        expect(latest).toContain("new live buttons");
      }).pipe(Effect.provide(layerHtmlRender("browser"))),
  );

  it.effect.each([
    { measured: 900, height: 400 },
    { measured: 2001, height: 9000 },
    { measured: "unavailable", height: 400 },
    { measured: "empty", height: 400 },
    { measured: "partial", height: 400 },
    { measured: "failed", height: 400 },
  ] as const)(
    "refuses only the action card when measured height is $measured",
    ({ measured, height }) =>
      Effect.gen(function* () {
        using _measure = mockMeasurement(measured);
        const refusal = typeof measured === "number" ? VERTICAL : UNMEASURABLE;
        yield* checkCard("<p>File</p>", height, refusal);
      }).pipe(Effect.provide(layerHtmlRender(measured === "unavailable" ? undefined : "browser"))),
  );

  const word = "W".repeat(100);
  const table = '<table style="width:700px"><tr><td>File</td></tr></table>';
  const paragraphs = "<p>One</p><p>Two</p><p>Three</p>";
  const steps = '<div style="flex:none;width:140px;height:48px">Step</div>'.repeat(5);
  const absolute = '<div style="position:absolute;top:0;height:700px">File</div>';
  const atOrigin = (style: string, content: string) =>
    `<body style="margin:0"><div style="position:absolute;top:0;left:0;width:100%">
      <div style="position:absolute;${style}">${content}</div></div>`;
  it.live.each([
    { name: "wide table", html: table, refusal: HORIZONTAL },
    { name: "unbreakable word", html: `<p>${word}</p>`, refusal: HORIZONTAL },
    {
      name: "word clipped only at 520px",
      html: "<style>@media (width:520px){div{width:4ch;overflow:clip}}</style><div><span>Filename</span></div>",
      refusal: HORIZONTAL,
    },
    {
      name: "hidden word",
      html: `<div style="overflow:hidden">${word}</div>`,
      refusal: HORIZONTAL,
    },
    {
      name: "text cut off on the left",
      html: '<div style="overflow:hidden"><span style="margin-left:-60px">Deletes everything</span></div>',
      refusal: HORIZONTAL,
    },
    {
      name: "text cut off at the top",
      html: '<div style="overflow:hidden"><p style="margin-top:-40px">Deletes everything</p></div>',
      refusal: VERTICAL,
    },
    {
      name: "wide table fading in after a delay",
      html: `<style>@keyframes fade {from{opacity:0} to{opacity:1}}
        table{animation:fade 1s 0.1s both}</style>${table}`,
      refusal: HORIZONTAL,
    },
    ...[-20, 20].map((offset) => ({
      name: `card sliding in from ${offset}px`,
      html: `<style>@keyframes enter {from{opacity:0;transform:translateX(${offset}px)}}
        div{animation:enter 1s both}</style><div>File</div>`,
      refusal: undefined,
    })),
    {
      name: "card with an infinite spinner",
      html: `<style>@keyframes spin {to{transform:rotate(1turn)}}
        div{width:16px;height:16px;animation:spin 1s linear infinite}</style><div>↻</div>File`,
      refusal: undefined,
    },
    {
      name: "wide inline SVG",
      html: '<div style="overflow:hidden"><svg width="700" height="80"></svg></div>',
      refusal: HORIZONTAL,
    },
    {
      name: "tall inline canvas",
      html: '<div style="overflow:clip;height:40px"><canvas width="80" height="300"></canvas></div>',
      refusal: VERTICAL,
    },
    {
      name: "scrollbar hidden by the page",
      html: `<div style="overflow-x:auto;scrollbar-width:none">${word}</div>`,
      refusal: HORIZONTAL,
    },
    {
      name: "hidden second line",
      html: '<div style="height:21px;overflow:hidden">First<br><span>Second</span></div>',
      refusal: VERTICAL,
    },
    {
      name: "wide child of a zero-height wrapper at the origin",
      html: atOrigin("width:700px", "File"),
      refusal: HORIZONTAL,
    },
    {
      name: "left-cut child of a zero-height wrapper at the origin",
      html: atOrigin("left:-60px", "Deletes everything"),
      refusal: HORIZONTAL,
    },
    {
      name: "clipped second line in a zero-height wrapper at the origin",
      html: atOrigin("height:20px;overflow:hidden", "First<br>Deletes everything"),
      refusal: VERTICAL,
    },
    {
      name: "absolute content shorter than the viewport",
      html: absolute,
      refusal: VERTICAL,
      expectedHeight: 700,
    },
    {
      name: "absolute content with body overflow propagated to the viewport",
      html: `<style>body{overflow:hidden}</style>${absolute}`,
      refusal: VERTICAL,
      expectedHeight: 700,
    },
    {
      name: "content taller than a fixed root",
      html: '<style>html{height:300px}</style><div style="height:700px">File</div>',
      refusal: VERTICAL,
      expectedHeight: 708,
    },
    {
      name: "closed details in a rounded card",
      html: `<div style="overflow:hidden;border-radius:8px"><details><summary>File</summary>More<p>${"Long description ".repeat(500)}</p></details></div>`,
      refusal: undefined,
      expectedHeight: 37,
    },
    ...["fixed;inset:0", "fixed;bottom:8px", "absolute;inset:0"].map((position) => ({
      name: `viewport positioning with ${position}`,
      html: `<div style="position:${position}">Note</div>${paragraphs}`,
      refusal: undefined,
      expectedHeight: 135,
    })),
    {
      name: "viewport-dependent layout and a resize handler",
      html: `<div id="box" style="height:min(200px,100vmin);overflow:hidden">File</div><script>
        window.onresize = () => { if (innerHeight < 10) box.style.height = "2500px"; };
      </script>`,
      refusal: undefined,
      expectedHeight: 216,
    },
    {
      name: "removed body",
      html: "<body><script>document.body.remove()</script>",
      refusal: undefined,
      expectedHeight: 16,
    },
    {
      name: "screen reader label",
      html: '<span style="position:absolute;width:1px;height:1px;overflow:hidden;white-space:nowrap;clip:rect(0,0,0,0)">Save file</span>File',
      refusal: undefined,
    },
    ...[
      "absolute;left:-10000px;width:1px;height:1px;overflow:hidden",
      "absolute;left:-9999px",
      "fixed;top:-40px",
    ].map((position) => ({
      name: `off-screen link with position:${position}`,
      html: `<a href="#file" style="position:${position}">Skip to file</a><main id="file">File</main>`,
      refusal: undefined,
    })),
    {
      name: "non-rendered content",
      html: `<div style="visibility:hidden;width:700px">${word}</div><div style="content-visibility:hidden;height:1px;overflow:hidden">More</div>`,
      refusal: undefined,
    },
    {
      name: "visible table inside a hidden parent",
      html: `<style>table{visibility:visible}</style><div style="visibility:hidden">${table}</div>`,
      refusal: HORIZONTAL,
    },
    {
      name: "tight heading line height",
      html: '<h1 style="font-size:32px;line-height:1;overflow:hidden">File</h1>',
      refusal: undefined,
    },
    {
      name: "text clipped to a one-pixel line",
      html: '<div style="height:1px;line-height:1px;overflow:hidden">Deletes everything</div>',
      refusal: VERTICAL,
    },
    {
      name: "positioned content outside a static clip",
      html: '<div style="position:relative;height:100px"><div style="overflow:hidden;height:10px"><div style="position:absolute;top:40px">File</div><div style="position:fixed;top:70px">Note</div></div></div>',
      refusal: undefined,
    },
    {
      name: "floats under propagated body overflow",
      html: "<style>body{overflow-x:hidden}div{float:left;width:50%}</style><div>File</div><div>Folder</div>",
      refusal: undefined,
    },
    ...[
      "height:0",
      "height:1px",
      "height:5px",
      "pointer-events:none",
      "touch-action:none",
      "touch-action:pan-x",
    ].map((style) => ({
      name: `unusable vertical scroller with ${style}`,
      html: `<div style="overflow-y:auto;height:40px;${style}">File<br>Folder<br>Deletes everything</div>`,
      refusal: VERTICAL,
    })),
    ...["width:5px", "touch-action:pan-y"].map((style) => ({
      name: `unusable horizontal scroller with ${style}`,
      html: `<div style="overflow-x:auto;${style}">${table}</div>`,
      refusal: HORIZONTAL,
    })),
    {
      name: "hanging whitespace",
      html: '<div style="width:5ch;font-family:monospace;white-space:pre-wrap;overflow:hidden">Hello \t</div>',
      refusal: undefined,
      expectedHeight: 37,
    },
    {
      name: "centered steps beyond the horizontal scroll range",
      html: `<div style="display:flex;justify-content:center;overflow-x:auto">${steps}</div>`,
      refusal: HORIZONTAL,
    },
    {
      name: "table beyond the horizontal scroll range",
      html: `<style>table{margin-left:-60px}</style><div style="overflow-x:auto">${table}</div>`,
      refusal: HORIZONTAL,
    },
    {
      name: "centered steps beyond the vertical scroll range",
      html: `<div style="display:flex;flex-direction:column;justify-content:center;height:120px;overflow-y:auto">${steps}</div>`,
      refusal: VERTICAL,
    },
    {
      name: "first line beyond the vertical scroll range",
      html: `<div style="height:80px;overflow-y:auto"><div style="margin-top:-40px">Deletes everything</div>${"Line<br>".repeat(8)}</div>`,
      refusal: VERTICAL,
    },
    {
      name: "scrollable table and text",
      html: `<div style="overflow-x:auto">${table}</div><div style="overflow-y:scroll;height:40px"><p style="margin-top:2100px">More</p></div>`,
      refusal: undefined,
    },
    {
      name: "right-to-left table scroller",
      html: `<div dir="rtl" style="overflow-x:auto">${table}</div>`,
      refusal: undefined,
    },
    {
      name: "table scroller on a right-to-left page",
      html: `<script>document.documentElement.dir = "rtl"</script><div style="overflow-x:auto">${table}</div>`,
      refusal: undefined,
    },
    {
      name: "scrollable steps in a reversed row",
      html: `<div style="display:flex;flex-direction:row-reverse;overflow-x:auto">${steps}</div>`,
      refusal: undefined,
    },
    {
      name: "table scrolled horizontally",
      html: `<div id="box" style="overflow-x:auto">${table}</div><script>box.scrollLeft = 150</script>`,
      refusal: undefined,
    },
    {
      name: "log scrolled to the end",
      html: `<div id="box" style="height:80px;overflow-y:auto">${paragraphs}</div>
        <script>box.scrollTop = box.scrollHeight</script>`,
      refusal: undefined,
    },
    {
      name: "log in reverse order",
      html: `<div style="display:flex;flex-direction:column-reverse;height:80px;overflow-y:auto">${paragraphs}</div>`,
      refusal: undefined,
    },
  ])("checks phone fit in Chrome for $name", (card, ctx) =>
    Effect.gen(function* () {
      const executable = (yield* HostProcess.Environment)[TEST_BROWSER_ENV];
      if (!executable) return ctx.skip(`Set ${TEST_BROWSER_ENV} to run this test.`);
      const page = yield* checkCard(card.html, 400, card.refusal).pipe(
        Effect.provide(layerHtmlRender(executable)),
      );
      if ("expectedHeight" in card) expect(page.heights).toContainEqual([320, card.expectedHeight]);
    }),
  );

  it.effect("refuses to read an existing local image for a caller without local images", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-images-" });
      const png = path.join(directory, "private.png");
      yield* fileSystem.writeFile(png, PNG_BYTES);

      for (const html of [
        `<img src="${png}">`,
        `<p title="<head>">"${png}"</p>`,
        `<math><annotation-xml encoding="application/xml" title='Example encoding="text/html"'><title/></annotation-xml></math><img src="${png}">`,
        `<svg><mi><title/></mi></svg><img src="${png}">`,
      ]) {
        const error = yield* htmlRender.prepare(html, false).pipe(Effect.flip);
        expect(error._tag, html).toBe("HtmlRenderLocalImagesDeniedError");
      }
      yield* htmlRender.prepare(`<div title="Saved to '/t3-missing/a.png'"></div>`, false);
      yield* htmlRender.prepare(`<${"a".repeat(1_000_000)}<p>`, false);
      yield* htmlRender.prepare(
        `<svg><foreignObject><textarea>Example: <style></textarea><p>Saved "${png}"</p></foreignObject></svg>`,
        false,
      );
      yield* htmlRender.prepare(
        `<title>Saved "${png}"</title><textarea>Saved "${png}" and '/t3-missing/a.png'</textarea><plaintext>Saved "${png}"`,
        false,
      );
      yield* htmlRender.prepare(
        `<svg><foreignObject><textarea/>Example: <img src="${png}"></textarea></foreignObject></svg>`,
        false,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("inlines local images by absolute path and leaves URLs and relative paths alone", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-images-" });
      const png = path.join(directory, "shot.png");
      const ampersandPng = path.join(directory, "a&b.png");
      const copyPng = path.join(directory, "a&copy.png");
      const literalEntityPng = path.join(directory, "a&amp;b.png");
      const svg = path.join(directory, "logo.svg");
      const encodedPng = path.join(directory, "sh%6Ft.png");
      const literalPercent = path.join(directory, "100%25.png");
      const ampersandPngBytes = new Uint8Array([...PNG_BYTES, 0x01]);
      const commented = `<!-- 📸\r\n<img src="/t3-missing/shot.png"> -->`;
      const quotedInText = `<p>Saved as "${png}"; delete '/t3-missing/old.png' first.</p>`;
      const quotedInAttr = `<div title="Saved as '${png}' or url(/t3-missing/old.png)" alt="/t3-missing/whole.png">Done</div>`;
      const quotedInTitle = `<title>Shots "${png}" and '/t3-missing/title.png'</title>`;
      const quotedInTextareaBody = `Saved as "${png}" and '/t3-missing/body.png'`;
      yield* fileSystem.writeFile(png, PNG_BYTES);
      yield* fileSystem.writeFile(ampersandPng, ampersandPngBytes);
      yield* fileSystem.writeFile(copyPng, PNG_BYTES);
      yield* fileSystem.writeFile(literalEntityPng, PNG_BYTES);
      yield* fileSystem.writeFile(literalPercent, PNG_BYTES);
      yield* fileSystem.writeFileString(svg, "<svg/>");
      const kept = [
        "https://example.com/a.png",
        "//cdn.example.com/b.png",
        "./c.png",
        "data:image/png;base64,AAAA",
      ];

      const prepared = yield* htmlRender.prepare(
        [
          `<!doctype html><html><head>${quotedInTitle}</head><body>`,
          `${commented}<img src="${path.join(directory, "sh&#111;t.png")}"><img src="${encodedPng}"><img src="${svg}#svgView(viewBox(0,0,64,64))"><div style="background:url(${svg})"></div><div style="background:url(${svg}#mark)"></div>`,
          `<img src="${literalEntityPng}"><div style="background:url(${literalEntityPng})"></div>`,
          `<img alt="literal ampersand" src="${path.join(directory, "a&amp;copy.png")}">`,
          `<style>.shot{background:url(${literalEntityPng})}</style>`,
          `${quotedInText}${quotedInAttr}<style data-base=/assets/>.hero{background:url(${png})}</style>`,
          `<textarea title="Saved to '/t3-missing/attr.png'" style="background:url(${png})">${quotedInTextareaBody}</textarea>`,
          `<svg xmlns="http://www.w3.org/2000/svg"><title/></svg><title>Also '/t3-missing/second-title.png'</title><img alt="after svg" src="${png}">`,
          `<svg><title>Icon</svg><img alt="after unclosed svg title" src="${png}">`,
          `<svg><script/></svg><svg><style data-base=/assets/>.s{background:url(${png})}</style></svg><img alt="after svg script and style" src="${png}">`,
          `<svg><script><![CDATA[const icon = "<svg></svg>"; new Image().src = "${png}";]]></script></svg>`,
          `<!--><img src="${png}"><!-- note --!><img src="${png}">`,
          `<script>const marker = '<!--'; const shots = ['${png}', \`${svg}\`, '${literalPercent}', '${literalEntityPng}'];</script>`,
          ...kept.map((src) => `<img src="${src}">`),
          "</body></html>",
        ].join(""),
        true,
      );

      const pngUri = `data:image/png;base64,${Base64.encode(PNG_BYTES)}`;
      const ampersandPngUri = `data:image/png;base64,${Base64.encode(ampersandPngBytes)}`;
      const svgUri = `data:image/svg+xml;base64,${Base64.encode("<svg/>")}`;
      expect(prepared).toContain(`${commented}<img src="${pngUri}"><img src="${pngUri}">`);
      expect(prepared).toContain(`<img src="${ampersandPngUri}">`);
      expect(prepared).toContain(`<img alt="literal ampersand" src="${pngUri}">`);
      expect(prepared).toContain(`<img src="${svgUri}#svgView(viewBox(0,0,64,64))">`);
      expect(prepared).toContain(`<!--><img src="${pngUri}"><!-- note --!><img src="${pngUri}">`);
      expect(prepared).toContain(`url(${svgUri})`);
      expect(prepared).toContain(`url(${svgUri}#mark)`);
      expect(prepared).toContain(`<div style="background:url(${ampersandPngUri})"></div>`);
      expect(prepared).toContain(`<style>.shot{background:url(${pngUri})}</style>`);
      expect(prepared).toContain(
        `${quotedInText}${quotedInAttr}<style data-base=/assets/>.hero{background:url(${pngUri})}</style>`,
      );
      expect(prepared).toContain(`['${pngUri}', \`${svgUri}\`, '${pngUri}', '${pngUri}']`);
      expect(prepared).toContain(
        `<textarea title="Saved to '/t3-missing/attr.png'" style="background:url(${pngUri})">${quotedInTextareaBody}</textarea>`,
      );
      expect(prepared).toContain(quotedInTitle);
      expect(prepared).toContain(`<img alt="after svg" src="${pngUri}">`);
      expect(prepared).toContain(`<img alt="after unclosed svg title" src="${pngUri}">`);
      expect(prepared).toContain(
        `<svg><script/></svg><svg><style data-base=/assets/>.s{background:url(${pngUri})}</style></svg><img alt="after svg script and style" src="${pngUri}">`,
      );
      expect(prepared).toContain(`new Image().src = "${pngUri}";]]>`);
      expect(
        prepared
          .replace(quotedInText, "")
          .replace(quotedInAttr, "")
          .replace(quotedInTitle, "")
          .replace(quotedInTextareaBody, ""),
      ).not.toContain(directory);
      for (const src of kept) expect(prepared).toContain(`<img src="${src}">`);
      expect(prepared.indexOf("<head>")).toBeLessThan(prepared.indexOf('<style id="t3-theme">'));
      expect(prepared.indexOf('<style id="t3-theme">')).toBeLessThan(prepared.indexOf("<title>"));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects viewport height units, which make the fitted frame grow without end", () =>
    Effect.gen(function* () {
      const htmlRender = yield* HtmlRender.HtmlRender;
      for (const page of [
        "<style>main{min-height:100vh}</style>",
        "<style media=screen>main{height: calc(100dvh - 2rem)}",
        '<style media="(width > 400px)">main{height:100vh}</style>',
        "<div style='top:.5svh'></div>",
        "<div style=height:100vh></div>",
        "<style>main{min-height:100vmax}</style>",
        "<div style='height:calc(100dvmax - 1rem)'></div>",
        "<style>main{block-size:100vb}</style>",
        "<div style='margin-top:-50vh'></div>",
        "<style-guide style='height:100vh'><p>hi</p></style-guide>",
        "<script>box.innerHTML = \"<div style='height:100vh'></div>\";</script>",
        '<script type="text/plain" style="display:block;height:100vh">example</script>',
        `<div title=it's style="height:100vh">hi</div>`,
        '<div data-x=foo="bar style="height:100vh">hi</div>',
        "<main style='min-height:+100vh'></main>",
        "<main style='min-height:1e2vh'></main>",
        "<style>main{min-height:1e+2vh}</style>",
        '<style>p::after{content:"\\\\"}main{height:100vh}</style>',
        "<style>/* don't */main{height:100vh}/* it's */</style>",
        "<style>main{height:/* full */100vh}</style>",
        "<style>p{font:14px/3vh sans-serif}</style>",
        `<main style="height:/* full */100vh">x</main>`,
        "<style>main{background:url(https://example.com/*);height:100vh}</style>",
        "<style>.x\\'y{height:100vh;--label:'ok'}</style>",
        `<main style="--a:&quot;'&quot;;height:100vh;--b:&quot;'&quot;">x</main>`,
        `<script>document.write("<style>" + 'main{height:100vh}' + "</style>");</script>`,
      ]) {
        const error = yield* htmlRender.prepare(page, true).pipe(Effect.flip);
        expect(error).toBeInstanceOf(HtmlRender.HtmlRenderViewportHeightError);
      }
      yield* htmlRender.prepare(
        '<style>main{width:100vw;height:320px}</style><img src="data:image/png;base64,AB1vh+2vh/3vhC"><div style="background:url(&quot;data:image/png;base64,AB1vh+2vh/3vhC&quot;)"></div>',
        true,
      );
      yield* htmlRender.prepare(
        '<style>.h-100vmax,.min-h-100vb,.h\\+100vh,.h\\/100vh{height:200px}</style><main class="h-100vmax">hi</main>',
        true,
      );
      yield* htmlRender.prepare(
        "<p>Avoid 100vh here.</p><!-- <div style=\"height:100vh\"></div> --><script>const unit = '100vh';</script>",
        true,
      );
      yield* htmlRender.prepare(
        "<!doctype html><html><body><style-guide><p>Avoid 100vh here.</p></style-guide></body></html>",
        true,
      );
      yield* htmlRender.prepare(
        "<style-guide title=\"Example style='height:100vh'\">ok</style-guide>",
        true,
      );
      yield* htmlRender.prepare(
        "<script>const markup = '<!-- <div style=\"height:100vh\"></div> -->';</script>",
        true,
      );
      yield* htmlRender.prepare(`<style>${"1".repeat(200_000)}vx</style>`, true);
      yield* htmlRender.prepare(
        `<style>p::after{content:"\\"100vh\\""}</style><p>Unit: </p>`,
        true,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("lists every local image it cannot read", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-images-" });
      const folder = path.join(directory, "folder.png");
      yield* fileSystem.makeDirectory(folder);
      const missing = path.join(directory, "missing.jpg");
      const missingSvg = path.join(directory, "missing.svg");
      const secret = path.join(directory, "secret.png");
      yield* fileSystem.writeFileString(secret, "API_KEY=abc123");
      const report = path.join(directory, "report.svg");
      yield* fileSystem.writeFileString(report, "<!doctype html><body><svg></svg>API_KEY=abc123");
      const config = path.join(directory, "config.svg");
      yield* fileSystem.writeFileString(
        config,
        '<!DOCTYPE config [<!ENTITY a "a"><!ENTITY b "]><svg/>">]><config>API_KEY=abc123</config>',
      );
      const stalling = path.join(directory, "stalling.svg");
      yield* fileSystem.writeFileString(stalling, `${"<?p?>".repeat(40)}<config><svg/></config>`);
      const unclosed = path.join(directory, "unclosed.svg");
      yield* fileSystem.writeFileString(unclosed, '<!DOCTYPE svg [<!ENTITY a "x><svg/>');
      const upper = path.join(directory, "upper.svg");
      yield* fileSystem.writeFileString(upper, "<SVG/>API_KEY=abc123");
      const longer = path.join(directory, "longer.svg");
      yield* fileSystem.writeFileString(longer, "<svg\u00e9/>API_KEY=abc123");

      const error = yield* htmlRender
        .prepare(
          `<img title="<!--" src="${missing}"><img src="${missingSvg}#svgView(viewBox(0,0,64,64))"><img src='${folder}'><img src="C:\\nope\\shot.webp"><img src="${secret}"><img src="${report}"><img src="${config}"><img src="${stalling}"><img src="${unclosed}"><img src="${upper}"><img src="${longer}"><img src="/%2Fattacker/share/shot.png">`,
          true,
        )
        .pipe(Effect.flip);

      expect(error).toBeInstanceOf(HtmlRender.HtmlRenderImagesNotFoundError);
      expect(error._tag === "HtmlRenderImagesNotFoundError" && error.paths).toEqual([
        missing,
        missingSvg,
        folder,
        "C:\\nope\\shot.webp",
        secret,
        report,
        config,
        stalling,
        unclosed,
        upper,
        longer,
        "/%2Fattacker/share/shot.png",
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("publishes the prepared page as an html thread attachment", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const threadId = ThreadId.make("thread-html-render");
      const session = {
        environmentId: EnvironmentId.make("html-render-environment"),
        threadId,
        providerSessionId: "first-credential",
        ownerSessionId: ProviderSessionId.make("session"),
        providerInstanceId: ProviderInstanceId.make("claude"),
        endpoint: "http://localhost:8311/mcp",
        authorizationHeader: "Bearer first-token",
        browserToolsAvailable: false,
      };
      yield* mcpSessions.set(session);

      const { htmlRender: reference } = yield* htmlRender.publish({
        localImages: true,
        threadId,
        html: `<p>Quarterly revenue</p>${" ".repeat(8_000)}`,
        title: "  Revenue  ",
        height: 9_000,
      });

      expect(reference).toEqual({
        attachmentId: expect.any(String),
        title: "Revenue",
        height: 2_000,
      });
      const stored = resolveAttachmentPathById({
        attachmentsDir: config.attachmentsDir,
        attachmentId: reference.attachmentId,
      });
      expect(stored?.endsWith(".html")).toBe(true);
      const html = yield* fileSystem.readFileString(stored ?? "");
      expect(html).toContain('<style id="t3-theme">');
      expect(html).toContain("<p>Quarterly revenue</p>");
      // Antigravity reports the call without its result, so the thread's
      // provider session keeps the page for one call with these arguments.
      const page = {
        html: `<p>Quarterly revenue</p>${" ".repeat(8_000)}`,
        title: "  Revenue  ",
        height: 9_000,
      };
      expect(
        yield* mcpSessions.takeHtmlRender(threadId, {
          ...page,
          html: page.html.replace("revenue", "expense"),
        }),
      ).toBe(undefined);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(reference);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);
      const { htmlRender: reused } = yield* htmlRender.publish({
        localImages: true,
        threadId,
        ...page,
      });
      yield* mcpSessions.set({ ...session, browserToolsAvailable: true });
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(reused);
      const { htmlRender: first } = yield* htmlRender.publish({
        localImages: true,
        threadId,
        ...page,
      });
      const { htmlRender: second } = yield* htmlRender.publish({
        localImages: true,
        threadId,
        ...page,
      });
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(first);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(second);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);

      yield* htmlRender.publish({ localImages: true, threadId, ...page });
      yield* mcpSessions.set({
        ...session,
        providerSessionId: "replacement-credential",
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        authorizationHeader: "Bearer replacement-token",
      });
      const { htmlRender: replacement } = yield* htmlRender.publish({
        localImages: true,
        threadId,
        ...page,
      });
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(replacement);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);
      // Clearing the thread's MCP session drops the pages it kept.
      yield* htmlRender.publish({ localImages: true, threadId, ...page });
      yield* mcpSessions.clear(threadId);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("publishes a page from an .html file as a snapshot that path calls recover", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const threadId = ThreadId.make("thread-html-path");
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-page-" });
      const file = path.join(directory, "report.html");
      yield* fileSystem.writeFileString(file, "<!doctype html><p>First draft</p>");
      const page = { path: file, title: "Report", height: 300 };

      const { htmlRender: first } = yield* htmlRender.publish({
        localImages: true,
        threadId,
        ...page,
      });
      yield* fileSystem.writeFileString(file, "<!doctype html><p>Second draft</p>");
      const { htmlRender: second } = yield* htmlRender.publish({
        localImages: true,
        threadId,
        ...page,
      });
      const inline = { html: "<!doctype html><p>First draft</p>", title: "Report", height: 300 };
      const { htmlRender: inlineReference } = yield* htmlRender.publish({
        localImages: true,
        threadId,
        ...inline,
      });

      const stored = yield* fileSystem.readFileString(
        resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: first.attachmentId,
        }) ?? "",
      );
      expect(stored).toContain("<p>First draft</p>");
      expect(yield* mcpSessions.takeHtmlRender(threadId, { ...page, path: `${file}x` })).toBe(
        undefined,
      );
      for (const html of [inline.html, false]) {
        expect(yield* mcpSessions.takeHtmlRender(threadId, { ...page, html })).toBe(undefined);
      }
      expect(yield* mcpSessions.takeHtmlRender(threadId, { ...inline, path: null })).toEqual(
        inlineReference,
      );
      expect(yield* mcpSessions.takeHtmlRender(threadId, { ...page, html: null })).toEqual(first);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toEqual(second);
      expect(yield* mcpSessions.takeHtmlRender(threadId, page)).toBe(undefined);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses anything but a regular, singly linked .html file of at most 25 MiB", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const threadId = ThreadId.make("thread-html-path-guard");
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-page-" });
      const secret = path.join(directory, "id_rsa");
      yield* fileSystem.writeFileString(secret, "PRIVATE KEY");
      const page = path.join(directory, "page.html");
      yield* fileSystem.writeFileString(page, "<!doctype html><p>linked</p>");
      const hardLinked = path.join(directory, "linked.html");
      yield* fileSystem.link(page, hardLinked);
      // `mv .env renamed.html` keeps one link and an .html name; only its bytes give it away.
      const renamed = path.join(directory, "renamed.html");
      yield* fileSystem.writeFileString(renamed, "API_KEY=abc123\n");
      const folder = path.join(directory, "folder.html");
      yield* fileSystem.makeDirectory(folder);
      const internal = path.join(config.secretsDir, "page.html");
      yield* fileSystem.makeDirectory(config.secretsDir, { recursive: true });
      yield* fileSystem.writeFileString(internal, "<!doctype html><p>internal</p>");

      for (const file of [
        "page.html",
        "//attacker/share/page.html",
        secret,
        hardLinked,
        renamed,
        folder,
        internal,
      ]) {
        const error = yield* htmlRender
          .publish({ localImages: true, threadId, path: file, title: "X", height: 200 })
          .pipe(Effect.flip);
        expect(error, file).toBeInstanceOf(HtmlRender.HtmlRenderFileError);
      }
      const huge = path.join(directory, "huge.html");
      yield* fileSystem.writeFileString(huge, "");
      yield* fileSystem.truncate(huge, 25 * 1024 * 1024 + 1);
      const tooLarge = yield* htmlRender
        .publish({ localImages: true, threadId, path: huge, title: "X", height: 200 })
        .pipe(Effect.flip);
      expect(tooLarge).toBeInstanceOf(HtmlRender.HtmlRenderFileTooLargeError);
      expect(tooLarge.message).toBe(`${huge} is 25.1 MiB; a page must be at most 25.0 MiB.`);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("tells a missing page apart from a page that is not a full document", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const threadId = ThreadId.make("thread-html-path-missing");
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-page-" });
      const missing = path.join(directory, "missing.html");
      const fragment = path.join(directory, "fragment.html");
      yield* fileSystem.writeFileString(fragment, "<p>hi</p>");

      const publish = (file: string) =>
        htmlRender
          .publish({ localImages: true, threadId, path: file, title: "X", height: 200 })
          .pipe(Effect.flip);
      const missingError = yield* publish(missing);
      const fragmentError = yield* publish(fragment);

      expect(missingError.message).toMatch(/does not exist|not found/i);
      expect(fragmentError.message).not.toMatch(/does not exist|not found/i);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.skipIf(!symlinksSupported)("refuses an .html symlink to another file", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-page-" });
      const secret = path.join(directory, "id_rsa");
      yield* fileSystem.writeFileString(secret, "PRIVATE KEY");
      const symlinked = path.join(directory, "symlinked.html");
      yield* fileSystem.symlink(secret, symlinked);

      const error = yield* htmlRender
        .publish({
          localImages: true,
          threadId: ThreadId.make("thread-html-path-link"),
          path: symlinked,
          title: "X",
          height: 200,
        })
        .pipe(Effect.flip);

      expect(error).toBeInstanceOf(HtmlRender.HtmlRenderFileError);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("keeps every local file but the page itself out of the browser", (ctx) =>
    Effect.gen(function* () {
      const executable = (yield* HostProcess.Environment)[TEST_BROWSER_ENV];
      if (!executable) return ctx.skip(`Set ${TEST_BROWSER_ENV} to run this test.`);
      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const htmlRender = yield* HtmlRender.HtmlRender;
        const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-files-" });
        const secret = path.join(directory, "secret.js");
        yield* fileSystem.writeFileString(secret, 'window.secret = "abc123";');
        const secretUrl = NodeURL.pathToFileURL(secret).href;

        const preview = yield* htmlRender.preview({
          localImages: true,
          html: [
            `<script src="${secretUrl}"></script>`,
            `<iframe src="${secretUrl}" onload="console.log('frame loaded')"></iframe>`,
            '<script>addEventListener("load", () => console.log("secret:", window.secret ?? "none"));</script>',
          ].join(""),
        });

        const texts = preview.consoleMessages.map((message) => message.text);
        expect(texts).toContain("secret: none");
        expect(texts.join(" ")).not.toContain("abc123");
      }).pipe(Effect.scoped, Effect.provide(layerHtmlRender(executable)));
    }),
  );

  it.live("restores scripting before capturing a short preview", (ctx) =>
    Effect.gen(function* () {
      const executable = (yield* HostProcess.Environment)[TEST_BROWSER_ENV];
      if (!executable) return ctx.skip(`Set ${TEST_BROWSER_ENV} to run this test.`);
      yield* Effect.gen(function* () {
        const render = yield* HtmlRender.HtmlRender;
        const html = "<style>body{margin:0;height:64px;background:green}</style><body>";
        const expected = yield* render.preview({ html, localImages: false });
        const preview = yield* render.preview({
          html: `${html}<style>@media (scripting:none){body{background:red}}</style>`,
          localImages: false,
        });
        expect(preview.png).toBe(expected.png);
      }).pipe(Effect.provide(layerHtmlRender(executable)));
    }),
  );

  it.live("words console messages as Chrome's console does", (ctx) =>
    Effect.gen(function* () {
      const executable = (yield* HostProcess.Environment)[TEST_BROWSER_ENV];
      if (!executable) return ctx.skip(`Set ${TEST_BROWSER_ENV} to run this test.`);
      yield* Effect.gen(function* () {
        const htmlRender = yield* HtmlRender.HtmlRender;
        const preview = yield* htmlRender.preview({
          localImages: true,
          html: `<script>
            console.log("%c Loaded", "color: green; font-weight: bold");
            console.error("Invalid DOM property '%s'. Did you mean '%s'?%s", "class", "className", " at ul");
            console.log("%d of %i rows, %f%%", 3, 7.9, 42.5, "extra");
            console.log("100% done %s");
            console.log("%s: %d", "%s", "item", 42);
            console.dir("literal %c", { depth: null });
            console.assert(false, "total is %d", 3);
          </script>`,
        });

        expect(preview.consoleMessages.map(({ text }) => text)).toEqual([
          " Loaded",
          "Invalid DOM property 'class'. Did you mean 'className'? at ul",
          "3 of 7 rows, 42.5% extra",
          "100% done %s",
          "item: 42",
          "literal %c Object",
          "Assertion failed: total is 3",
        ]);
      }).pipe(Effect.provide(layerHtmlRender(executable)));
    }),
  );

  it.live("keeps the page off this machine's local network", (ctx) =>
    Effect.gen(function* () {
      const executable = (yield* HostProcess.Environment)[TEST_BROWSER_ENV];
      if (!executable) return ctx.skip(`Set ${TEST_BROWSER_ENV} to run this test.`);
      const requests: Array<string> = [];
      const server = yield* Effect.acquireRelease(
        Effect.callback<NodeHttp.Server>((resume) => {
          const listening = NodeHttp.createServer((request, response) => {
            requests.push(`${request.url} ${request.headers["sec-purpose"] ?? ""}`);
            response.end("<p>LOCAL</p>");
          });
          listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
        }),
        (listening) =>
          Effect.callback<void>((resume) => {
            listening.close(() => resume(Effect.void));
          }),
      );
      const datagrams: Array<string> = [];
      const udp = yield* Effect.acquireRelease(
        Effect.callback<NodeDgram.Socket>((resume) => {
          const socket = NodeDgram.createSocket("udp4");
          socket.on("message", (message) => datagrams.push(message.toString("hex")));
          socket.bind(0, "127.0.0.1", () => resume(Effect.succeed(socket)));
        }),
        (socket) =>
          Effect.callback<void>((resume) => {
            socket.close(() => resume(Effect.void));
          }),
      );
      const address = server.address();
      const origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
      const stun = `stun:127.0.0.1:${udp.address().port}`;
      yield* Effect.gen(function* () {
        const htmlRender = yield* HtmlRender.HtmlRender;
        yield* htmlRender.preview({
          localImages: true,
          html: [
            `<img src="${origin}/x.png"><iframe src="${origin}/"></iframe>`,
            `<script type="speculationrules">{"prefetch":[{"source":"list","urls":["${origin}/prefetch"]}]}</script>`,
            `<script>fetch("${origin}/").catch(() => {}); new WebSocket("ws${origin.slice(4)}/socket");`,
            `try { const peer = new RTCPeerConnection({ iceServers: [{ urls: "${stun}" }] });`,
            `peer.createDataChannel("x"); peer.createOffer().then((offer) => peer.setLocalDescription(offer));`,
            `} catch {}`,
            `window.open("${origin}/popup"); location.href = "${origin}/navigate";</script>`,
          ].join(""),
        });
      }).pipe(Effect.provide(layerHtmlRender(executable)));
      expect(requests).toEqual([]);
      expect(datagrams).toEqual([]);
    }),
  );

  it.effect("reads HTML files and inlines images from paths with spaces and file:/// URIs", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const threadId = ThreadId.make("thread-html-spaces");
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-spaces-" });
      const spacedDir = path.join(root, "John Doe");
      yield* fileSystem.makeDirectory(spacedDir, { recursive: true });
      const png = path.join(spacedDir, "my chart.png");
      const page = path.join(spacedDir, "my report.html");
      yield* fileSystem.writeFile(png, PNG_BYTES);
      const pngFileUrl = NodeURL.pathToFileURL(png).href;
      const pageFileUrl = NodeURL.pathToFileURL(page).href;
      const html = `<!doctype html><html><head><style>.a{background:url(${png})}</style></head><body><img src="${pngFileUrl}"></body></html>`;
      yield* fileSystem.writeFileString(page, html);

      const expectedDataUri = `data:image/png;base64,${Base64.encode(PNG_BYTES)}`;
      const longUnicodePage = path.join(spacedDir, `${"中".repeat(40)}.html`);
      yield* fileSystem.writeFileString(longUnicodePage, html);
      for (const pageRef of [page, pageFileUrl, NodeURL.pathToFileURL(longUnicodePage).href]) {
        const { htmlRender: published } = yield* htmlRender.publish({
          localImages: true,
          threadId,
          path: pageRef,
          title: "Spaced Report",
          height: 300,
        });
        const storedPath = resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: published.attachmentId,
        });
        expect(storedPath).not.toBeNull();
        const storedHtml = yield* fileSystem.readFileString(storedPath!);
        expect(storedHtml).toContain(`background:url(${expectedDataUri})`);
        expect(storedHtml).toContain(`<img src="${expectedDataUri}">`);
      }

      const uncHtml = `<img src="file:///\\server/share/a.png">`;
      expect(yield* htmlRender.prepare(uncHtml, true)).toContain(uncHtml);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("decodes a file:/// image URL before trying its literal path", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-html-images-" });
      const spaced = path.join(directory, "a b.png");
      const GIF_BYTES = new TextEncoder().encode("GIF89a");
      yield* fileSystem.writeFile(spaced, PNG_BYTES);
      yield* fileSystem.writeFile(path.join(directory, "a%20b.png"), GIF_BYTES);

      const prepared = yield* htmlRender.prepare(
        `<img src="${NodeURL.pathToFileURL(spaced).href}">`,
        true,
      );
      expect(prepared).toContain(`<img src="data:image/png;base64,${Base64.encode(PNG_BYTES)}">`);
    }).pipe(Effect.provide(layerTest)),
  );
});
