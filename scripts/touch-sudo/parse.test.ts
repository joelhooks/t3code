// oxlint-disable effecttsgo/node-builtin-import -- drives git and swiftc on temporary files
// The phone's parser is Swift, so this compiles it on the host. CI machines without Swift skip it.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { expect, it } from "vite-plus/test";

import vectors from "./vectors.json" with { type: "json" };

const here = NodeURL.fileURLToPath(new URL(".", import.meta.url));
const parser = "../../apps/mobile/modules/t3-touch-sudo/ios/SudoRequest.swift";
const hasSwift = NodeChildProcess.spawnSync("swiftc", ["--version"]).status === 0;

interface Parsed {
  readonly refusal?: string;
  readonly fields?: Record<string, unknown>;
  readonly drawnReason?: string;
  readonly drawnArgs?: ReadonlyArray<string>;
  readonly slack?: number;
  readonly isForFirstMachine?: boolean;
}

it.runIf(hasSwift)("the phone reads the checker's requests and refuses broken ones", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "touch-sudo-"));
  try {
    const binary = NodePath.join(dir, "parse");
    NodeChildProcess.execFileSync("swiftc", [parser, "parse.swift", "-o", binary], { cwd: here });
    const lines = NodeChildProcess.execFileSync(binary, {
      encoding: "utf8",
      input: JSON.stringify(vectors.requests.map(({ bytes }) => bytes)),
    });
    const parsed = new Map(
      lines
        .trimEnd()
        .split("\n")
        .map((line, index) => [vectors.requests[index]!.name, JSON.parse(line) as Parsed]),
    );
    const got = vectors.requests.map(({ name }) => {
      const { refusal, fields } = parsed.get(name)!;
      return [name, refusal ?? fields];
    });
    expect(got).toEqual(
      vectors.requests.map(({ name, parses, fields }) => [name, parses ? fields : "malformed"]),
    );

    expect(
      vectors.requests.flatMap(({ name }) =>
        parsed.get(name)!.isForFirstMachine === false ? [name] : [],
      ),
    ).toEqual(["other-machine-id", "other-machine-name"]);

    // What the sheet draws for characters nobody would see.
    expect(parsed.get("reason-invisible-character")!.drawnReason).toContain("[<U+200B>]");
    expect(parsed.get("reason-right-to-left")!.drawnReason).toContain("[<U+202E>]");
    expect(parsed.get("reason-byte-order-mark")!.drawnReason).toContain("[<U+FEFF>]");
    expect(parsed.get("reason-line-separators")!.drawnReason).toContain("[<U+2028>]");
    expect(parsed.get("arguments-with-spaces")!.drawnArgs![1]).toBe(
      "[<U+0020>][<U+0020>]x [<U+0020>]",
    );
    expect(parsed.get("plain")!.slack).toBe(601);
  } finally {
    NodeFS.rmSync(dir, { recursive: true });
  }
});
