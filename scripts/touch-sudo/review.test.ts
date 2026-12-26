// oxlint-disable effecttsgo/node-builtin-import -- drives git and swiftc on temporary files
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";

import { checkBuild, PIECE, SIMULATOR } from "./check-build.ts";
import { review } from "./review.ts";

const FOLDER = "apps/mobile/modules/t3-touch-sudo";

it("flags every unread change and builds with the last version that was read", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "touch-sudo-review-"));
  try {
    const git = (...args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        { cwd: root, stdio: "pipe" },
      );
    const path = (name: string) => NodePath.join(root, FOLDER, name);
    const commit = () => {
      git("add", "-A");
      git("commit", "-qm", "change");
    };
    git("init", "-q");
    NodeFS.mkdirSync(NodePath.join(root, FOLDER), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(root, "scripts/touch-sudo"), { recursive: true });
    NodeFS.writeFileSync(path("Sign.swift"), "one");
    const page = "apps/mobile/src/features/settings/SettingsRootCommandsRouteScreen.tsx";
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, page)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, page), "one");
    commit();
    expect(review(root, []).ok).toBe(false);
    expect(review(root, ["--read-by", "Ann", "--written-by", "ann"]).ok).toBe(false);
    expect(review(root, ["--read-by", "Ann", "--written-by", "Bob"]).ok).toBe(true);
    commit();
    expect(review(root, []).ok).toBe(true);

    // The setup page is only warned about: a build keeps it.
    NodeFS.writeFileSync(NodePath.join(root, page), "two");
    commit();
    expect(review(root, [])).toMatchObject({ ok: false, say: expect.stringContaining(page) });
    expect(review(root, ["--use-read-version"])).toMatchObject({
      ok: true,
      say: expect.stringContaining(page),
    });
    expect(NodeFS.readFileSync(NodePath.join(root, page), "utf8")).toBe("two");
    expect(review(root, ["--read-by", "Ann", "--written-by", "Bob"]).ok).toBe(true);
    commit();
    expect(review(root, []).ok).toBe(true);

    NodeFS.writeFileSync(path("Sign.swift"), "two");
    expect(review(root, []).ok).toBe(false);
    expect(review(root, ["--read-by", "Ann", "--written-by", "Bob"]).ok).toBe(false);
    NodeFS.writeFileSync(path("New.swift"), "new");
    commit();
    expect(review(root, []).say).toContain("Sign.swift");

    expect(review(root, ["--use-read-version"]).ok).toBe(true);
    expect(NodeFS.readFileSync(path("Sign.swift"), "utf8")).toBe("one");
    expect(NodeFS.existsSync(path("New.swift"))).toBe(false);
  } finally {
    NodeFS.rmSync(root, { recursive: true });
  }
});

it("finds the simulator's key in a build, and says when it couldn't have", () => {
  const source = (file: string) =>
    NodeFS.readFileSync(new URL(`../../${FOLDER}/ios/${file}`, import.meta.url), "utf8");
  expect(source("SudoSheet.swift")).toContain(`"${PIECE}"`);
  expect(source("SudoSimulator.swift")).toContain(`"${SIMULATOR}"`);
  const app = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "touch-sudo-app-"));
  try {
    const program = NodePath.join(app, "T3Code");
    NodeFS.writeFileSync(program, "\0something else\0");
    expect(checkBuild(app).ok).toBe(false);
    NodeFS.writeFileSync(program, `\0${PIECE}\0`);
    expect(checkBuild(app).ok).toBe(true);
    NodeFS.writeFileSync(program, `\0${PIECE}\0${SIMULATOR}\0`);
    expect(checkBuild(app).ok).toBe(false);
  } finally {
    NodeFS.rmSync(app, { recursive: true });
  }
});
