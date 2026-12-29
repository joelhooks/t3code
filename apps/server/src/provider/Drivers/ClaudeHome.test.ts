import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import {
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  removeLeftClaudeCopies,
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";

it.layer(NodeServices.layer)("ClaudeHome", (it) => {
  describe("Claude home resolution", () => {
    it.effect("resolves configured Claude HOME and stamps continuation/cache keys with it", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homePath = "~/.claude-work";
        const resolved = path.resolve(NodeOS.homedir(), ".claude-work");

        expect(yield* resolveClaudeHomePath({ homePath })).toBe(resolved);
        expect((yield* makeClaudeEnvironment({ homePath })).CLAUDE_CONFIG_DIR).toBe(resolved);
        expect(yield* makeClaudeContinuationGroupKey({ homePath })).toBe(`claude:home:${resolved}`);
        expect(yield* makeClaudeCapabilitiesCacheKey({ binaryPath: "claude", homePath })).toBe(
          `claude\0${resolved}\0`,
        );
      }),
    );

    it.effect("uses inherited CLAUDE_CONFIG_DIR when homePath is empty", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const inherited = path.resolve("/tmp/claude-inherited");
        const environment = { CLAUDE_CONFIG_DIR: inherited };

        expect(yield* resolveClaudeHomePath({ homePath: "" }, environment)).toBe(inherited);
        expect(yield* makeClaudeContinuationGroupKey({ homePath: "" }, environment)).toBe(
          `claude:home:${inherited}`,
        );

        const explicit = path.resolve(NodeOS.homedir(), ".claude-work");
        expect(yield* resolveClaudeHomePath({ homePath: "~/.claude-work" }, environment)).toBe(
          explicit,
        );
      }),
    );
  });

  // A server killed while it copies a session cannot remove the copy's home. The original is a
  // transcript, which must survive whatever happens to the copy.
  describe("left session copies", () => {
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const transcript = (n: number) => `${id(n)}.jsonl`;
    const line = (sessionId: string, source?: string) =>
      `{"type":"user","sessionId":"${sessionId}"${source ? `,"forkedFrom":{"sessionId":"${source}","messageUuid":"m1"}` : ""}}\n`;
    const original = `${line(id(1))}{"type":"assistant","message":"the only answer"}\n`;

    const makeProject = Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2026, 0, 10));
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const claudeHome = yield* fs.makeTempDirectoryScoped({ prefix: "claude-copies-" });
      const project = path.join(claudeHome, "projects", "-work-garden");
      yield* fs.makeDirectory(path.join(project, id(1), "subagents"), { recursive: true });
      yield* fs.writeFileString(path.join(project, transcript(1)), original);
      const source = path.join(project, transcript(1));
      const makeCopy = Effect.fnUntraced(function* (
        name: string,
        fill: (sessions: string) => Effect.Effect<void, PlatformError.PlatformError>,
        ageHours = 48,
      ) {
        const home = path.join(project, name);
        const sessions = path.join(home, "projects", "c");
        yield* fs.makeDirectory(sessions, { recursive: true });
        yield* fill(sessions);
        const old = DateTime.toDateUtc(DateTime.subtract(yield* DateTime.now, { hours: ageHours }));
        for (const folder of [sessions, path.dirname(sessions), home])
          yield* fs.utimes(folder, old, old);
        return home;
      });
      return { fs, path, claudeHome, project, source, makeCopy };
    });

    it.effect.each(["symlink", "link"] as const)(
      "removes an old one and keeps the original it reaches by %s",
      (kind) =>
        Effect.gen(function* () {
          const { fs, path, claudeHome, project, source, makeCopy } = yield* makeProject;
          const linkSource = (sessions: string) =>
            fs[kind](source, path.join(sessions, transcript(1)));
          const left = [
            // Killed before the link, before the copy, while writing it, and once it was in place.
            yield* makeCopy(`t3-copy-${id(10)}`, () => Effect.void),
            yield* makeCopy(`t3-copy-${id(11)}`, linkSource),
            yield* makeCopy(`t3-copy-${id(12)}`, (sessions) =>
              linkSource(sessions).pipe(
                Effect.andThen(
                  fs.writeFileString(
                    path.join(sessions, transcript(2)),
                    `${line(id(2), id(1))}{"type":"assi`,
                  ),
                ),
              ),
            ),
            yield* makeCopy(`t3-copy-${id(13)}`, (sessions) =>
              Effect.gen(function* () {
                yield* linkSource(sessions);
                const copy = path.join(sessions, transcript(3));
                yield* fs.writeFileString(copy, line(id(3), id(1)));
                yield* fs.link(copy, path.join(project, transcript(3)));
              }),
            ),
          ];
          const running = yield* makeCopy(`t3-copy-${id(14)}`, linkSource, 1);

          yield* removeLeftClaudeCopies(claudeHome);

          for (const home of left) expect(yield* fs.exists(home)).toBe(false);
          expect(yield* fs.exists(running)).toBe(true);
          expect(yield* fs.readFileString(source)).toBe(original);
          expect((yield* fs.readDirectory(project)).toSorted()).toEqual(
            [id(1), transcript(1), transcript(3), `t3-copy-${id(14)}`].toSorted(),
          );
        }),
    );

    it.effect("keeps whatever could be the last copy, and what it does not know", () =>
      Effect.gen(function* () {
        const { fs, path, claudeHome, project, source, makeCopy } = yield* makeProject;
        const elsewhere = path.join(claudeHome, "elsewhere.jsonl");
        yield* fs.writeFileString(elsewhere, original);
        const gone = path.join(project, transcript(4));
        yield* fs.writeFileString(gone, original);
        const kept = [
          // The original was deleted since, so the hard link is its last name.
          yield* makeCopy(`t3-copy-${id(20)}`, (sessions) =>
            Effect.gen(function* () {
              yield* fs.link(gone, path.join(sessions, transcript(4)));
              yield* fs.remove(gone);
              const copy = path.join(sessions, transcript(5));
              yield* fs.writeFileString(copy, line(id(5), id(4)));
              yield* fs.link(copy, path.join(project, transcript(5)));
            }),
          ),
          yield* makeCopy(`t3-copy-${id(21)}`, (sessions) =>
            fs.writeFileString(path.join(sessions, transcript(6)), line(id(6), id(1))),
          ),
          yield* makeCopy(`t3-copy-${id(22)}`, (sessions) =>
            fs.symlink(elsewhere, path.join(sessions, transcript(7))),
          ),
          yield* makeCopy(`t3-copy-${id(23)}`, (sessions) =>
            fs
              .symlink(source, path.join(sessions, transcript(1)))
              .pipe(Effect.andThen(fs.writeFileString(path.join(sessions, "notes.md"), ""))),
          ),
          yield* makeCopy(`t3-copy-${id(24)}`, (sessions) =>
            fs.writeFileString(path.join(sessions, "..", "..", "settings.json"), "{}"),
          ),
          // Same name as a session in the project, but longer.
          yield* makeCopy(`t3-copy-${id(25)}`, (sessions) =>
            fs.writeFileString(path.join(sessions, transcript(1)), `${original}${line(id(1))}`),
          ),
          yield* makeCopy("t3-copy-by-hand", () => Effect.void),
        ];
        const contents = yield* fs.readDirectory(claudeHome, { recursive: true });

        const logged: unknown[] = [];
        yield* removeLeftClaudeCopies(claudeHome).pipe(
          Effect.provide(Logger.layer([Logger.make(({ message }) => logged.push(message))])),
        );

        expect((yield* fs.readDirectory(claudeHome, { recursive: true })).toSorted()).toEqual(
          contents.toSorted(),
        );
        expect(yield* fs.readFileString(path.join(kept[0]!, "projects", "c", transcript(4)))).toBe(
          original,
        );
        // Everything but the folder with a name of its own.
        expect(logged).toHaveLength(kept.length - 1);
      }),
    );
  });

  // regression: #63619 Claude Code declares io.modelcontextprotocol/ui to MCP servers only with this set
  it.effect("launches Claude Code as an MCP Apps host", () =>
    Effect.gen(function* () {
      const environment = yield* mergeClaudeProcessEnvironment(
        { homePath: "", enabled: false },
        undefined,
        {},
      );
      expect(environment.CLAUDE_CODE_MCP_APPS_HOST).toBe("1");
    }),
  );

  it.effect(
    "drops the launching Claude session and Electron's run-as-Node flag, and labels processes t3-code unless overridden, without reading settings while turned off",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-home-" });
        const host = {
          CLAUDE_CODE_ENTRYPOINT: "claude-desktop",
          CLAUDECODE: "1",
          CLAUDE_CODE_SESSION_ID: "host-session",
          CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/host-claude.sock",
          CLAUDE_EFFORT: "high",
          ELECTRON_RUN_AS_NODE: "1",
          KEEP: "1",
        };
        const instance = [
          { name: "CLAUDE_CODE_ENTRYPOINT", value: "instance", sensitive: false },
          { name: "CLAUDE_EFFORT", value: "low", sensitive: false },
        ];

        expect(
          yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, undefined, host),
        ).toEqual({
          CLAUDE_CODE_ENTRYPOINT: "t3-code",
          CLAUDE_CODE_MCP_APPS_HOST: "1",
          KEEP: "1",
        });
        expect(
          yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, instance, host),
        ).toEqual({
          CLAUDE_CODE_ENTRYPOINT: "instance",
          CLAUDE_CODE_MCP_APPS_HOST: "1",
          CLAUDE_EFFORT: "low",
          KEEP: "1",
        });

        yield* fileSystem.writeFileString(
          path.join(homePath, "settings.json"),
          JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: "custom" } }),
        );
        expect(
          (yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, instance, host))
            .CLAUDE_CODE_ENTRYPOINT,
        ).toBe("custom");
        expect(
          (yield* mergeClaudeProcessEnvironment({ homePath, enabled: false }, instance, host))
            .CLAUDE_CODE_ENTRYPOINT,
        ).toBe("instance");
      }),
  );
});
